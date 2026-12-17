import { CONFIG } from '../../config';
import { BIOMES } from '../../terrain/biomes/registry';
import { ringAt, sampleBiome } from '../../terrain/gen/field';
import { baseHeight, coastDistance, lakeLevelAt } from '../../terrain/gen/height';
import { hash2 } from '../../terrain/gen/noise';
import { airportCellsGate, airportSitesInRect, padDistance, type AirportSite } from '../airports/gen';
import { PAD_STATE } from '../airports/padHook';
import type { StructureProbe, StructureSite, StructureType } from './types';
import { len2 } from '../../core/math';
import { warmAirportsJob } from './warmAirports';

/**
 * S01 · Minimal `sitesInRect` (W05 replaces it with its tiered lattice in src/terrain/sites/lattice.ts, keeping the
 * name and the StructureSite shape). PURE + deterministic: one jittered lattice per type in ABSOLUTE metres, a seeded
 * chance, the W02 ring range, the type's `accept` (dry, flat enough → base height), then overlaps resolved by
 * priority (airports > guaranteed sites > higher type priority). Every candidate is memoized per (type, cell), so
 * the 0.5 s streamer scans and the `wonders` list are cheap after the first pass.
 */

const TYPES: StructureType[] = [];
const BY_ID = new Map<string, StructureType>();

/** Pure registration (wonders/gen.ts calls it at import). Duplicate ids keep the first. */
export function registerStructureType(t: StructureType): void {
  if (BY_ID.has(t.id)) return;
  TYPES.push(t);
  BY_ID.set(t.id, t);
  TYPES.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || (a.id < b.id ? -1 : 1));
  memo.clear();
  guaranteed = null;
}

export function structureTypes(): readonly StructureType[] {
  return TYPES;
}

export function structureType(id: string): StructureType | undefined {
  return BY_ID.get(id);
}

// ─────────────────────────────── probe ───────────────────────────────
let probeSeed = CONFIG.game.seed;
export const PROBE: StructureProbe = {
  height: (ax, az) => baseHeight(ax, az, probeSeed),
  coast: (ax, az) => coastDistance(ax, az, probeSeed),
  lake: (ax, az) => lakeLevelAt(ax, az, probeSeed),
  ring: (ax, az) => ringAt(ax, az, probeSeed),
  dry: (ax, az, margin = 250) => {
    if (coastDistance(ax, az, probeSeed) < margin) return false;
    const l = lakeLevelAt(ax, az, probeSeed);
    return !(l === l);
  },
};

// ─────────────────────────────── names ───────────────────────────────
const SYL_A = ['Ka', 'Vel', 'Or', 'Tha', 'Mor', 'Ish', 'Ar', 'Zen', 'Ul', 'Sa', 'Dra', 'Ny', 'Ost', 'Quel', 'Ber', 'Lio', 'Hal', 'Ery'];
const SYL_B = ['dor', 'mar', 'eth', 'ion', 'aris', 'oth', 'una', 'ek', 'ara', 'iel', 'osk', 'en', 'ith', 'ume', 'avar', 'is'];
/** A made-up proper name from a seed ("Velmar", "Ishara"). */
export function nameOf(seed: number, salt = 0): string {
  const a = SYL_A[Math.floor(hash2(seed, 11, salt, 901) * SYL_A.length)];
  const b = SYL_B[Math.floor(hash2(seed, 13, salt, 902) * SYL_B.length)];
  return a + b;
}

// ─────────────────────────────── lattice ───────────────────────────────
/** Candidate of (type, cell) after its own checks (null = none), memoized. */
const memo = new Map<string, StructureSite | null>();
/** Final verdict after overlaps (true = kept). */
const kept = new Map<string, boolean>();
let memoSeed = NaN;
let guaranteed: StructureSite[] | null = null;
/** Memo misses so far (each = one candidate's terrain probes or one overlap verdict): sliced jobs yield on change. */
let work = 0;
/** Bumped whenever the memo is cleared: a sliced job that sees it change mid-way gives up (its partial is stale). */
let memoGen = 0;

function checkSeed(seed: number): void {
  if (seed !== memoSeed || memo.size > 30000) {
    memo.clear();
    kept.clear();
    if (seed !== memoSeed) guaranteed = null; // seed-only: a size-cap clear keeps them (no 24-probe recompute mid-game)
    memoSeed = seed;
    memoGen++;
  }
  probeSeed = seed;
}

/** Memo misses so far (debug / slicing). */
export function latticeWork(): number {
  return work;
}

/** Changes whenever the memo was cleared (seed change, size cap): settled areas must be settled again. */
export function latticeGeneration(): number {
  return memoGen;
}

const short = (t: StructureType) => t.id.slice(t.id.indexOf('.') + 1);
const saltOf = (t: StructureType) => {
  let h = 4100;
  for (let k = 0; k < t.id.length; k++) h = (h * 31 + t.id.charCodeAt(k)) | 0;
  return 4000 + (Math.abs(h) % 900);
};

function biomeKey(ax: number, az: number, seed: number): string {
  const m = sampleBiome(ax, az, seed);
  return BIOMES[m.a]?.key ?? '';
}

/** Gate (viewpoint) on dry land at `dist` m, preferring the facing direction (yaw), then the opposite, then around. */
function gateOf(t: StructureType, ax: number, az: number, yaw: number): StructureSite['gate'] {
  const dist = t.gate?.dist ?? t.radius * 1.6;
  for (let k = 0; k < 8; k++) {
    const a = yaw + [0, Math.PI, Math.PI / 2, -Math.PI / 2, Math.PI / 4, -Math.PI / 4, (3 * Math.PI) / 4, (-3 * Math.PI) / 4][k];
    const gx = ax + Math.sin(a) * dist;
    const gz = az + Math.cos(a) * dist;
    if (k < 7 && !PROBE.dry(gx, gz, 120)) continue;
    const dx = ax - gx;
    const dz = az - gz;
    const heading = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
    return { ax: gx, az: gz, heading };
  }
  return undefined;
}

function settle(t: StructureType, ax: number, az: number, yaw: number, seed: number, ring: number, key: string, i: number, j: number): StructureSite | null {
  // ASK-T1-mxr3fqxe: a wonder's accept probes only inside its own radius, and a site whose radius (+400) meets an
  // airport pad + blend is rejected just below: natural heights give the same verdicts without placing the cold 9 km
  // airport cells around every rejected candidate (1.2 s of airportPadBlend in T1's far-teleport profile)
  // T5 hook (ASK-T1-mxr3fr1o): sliced far scans (AIRPORT_GATE on) never place airport cells here: unplaced cells of
  // the rect below throw AirportCellsPending before any probe (nothing memoized) and go to the placement worker
  airportCellsGate(ax - t.radius - 3400, az - t.radius - 3400, ax + t.radius + 3400, az + t.radius + 3400);
  const natural = t.family === 'wonder';
  if (natural) PAD_STATE.off++;
  let ay: number;
  try {
    ay = t.accept ? t.accept(ax, az, yaw, PROBE) : PROBE.height(ax, az);
  } finally {
    if (natural) PAD_STATE.off--;
  }
  if (!(ay === ay)) return null;
  // airports win (S02 pads): no overlap with a runway pad + its blend
  const r = t.radius + 400;
  AIRPORTS.length = 0; // airportSitesInRect only appends: a shared scratch must be emptied first
  const ap = airportSitesInRect(ax - r - 3000, az - r - 3000, ax + r + 3000, az + r + 3000, AIRPORTS);
  for (let k = 0; k < ap.length; k++) if (padDistance(ap[k], ax, az) < r + (ap[k].blend ?? 300)) return null;
  const sSeed = Math.floor(hash2(seed, i * 7 + 3, j * 13 + 5, saltOf(t) + 77) * 2147483647);
  return {
    key, type: t.id, ax, ay, az, yaw, seed: sSeed, ring, biome: biomeKey(ax, az, seed),
    name: t.name ? t.name(sSeed) : `${short(t)} ${nameOf(sSeed)}`, gate: gateOf(t, ax, az, yaw), i, j,
  };
}
const AIRPORTS: AirportSite[] = [];

/** The raw candidate of a lattice cell (own checks only). */
function candidate(t: StructureType, i: number, j: number, seed: number): StructureSite | null {
  const mk = `${t.id}|${i}|${j}`;
  const got = memo.get(mk);
  if (got !== undefined) return got;
  let out: StructureSite | null = null;
  const salt = saltOf(t);
  if (hash2(seed, i, j, salt) < t.weight) {
    const S = t.spacing;
    const ax = (i + 0.18 + 0.64 * hash2(seed, i, j, salt + 1)) * S;
    const az = (j + 0.18 + 0.64 * hash2(seed, i, j, salt + 2)) * S;
    const ring = ringAt(ax, az, seed);
    if (ring >= t.rings[0] && ring <= t.rings[1]) {
      const yaw = hash2(seed, i, j, salt + 3) * Math.PI * 2;
      if (!t.biomes || t.biomes.includes(biomeKey(ax, az, seed))) out = settle(t, ax, az, yaw, seed, ring, `${short(t)}-${i}_${j}`, i, j);
    }
  }
  memo.set(mk, out);
  work++;
  return out;
}

/**
 * ASK-T1-mxr2b6m4: `candidate` as a sliced job. A cold candidate that reaches `settle` lists the airport sites within
 * radius + 3.4 km (and non-wonder accepts read the airport pads): the cold 9 km airport cells there are placed first,
 * one per step, so the settle itself is only its own probes.
 */
function* candidateJob(t: StructureType, i: number, j: number, seed: number): Generator<void, StructureSite | null, void> {
  const got = memo.get(`${t.id}|${i}|${j}`);
  if (got !== undefined) return got;
  const salt = saltOf(t);
  if (hash2(seed, i, j, salt) < t.weight) {
    const S = t.spacing;
    const ax = (i + 0.18 + 0.64 * hash2(seed, i, j, salt + 1)) * S;
    const az = (j + 0.18 + 0.64 * hash2(seed, i, j, salt + 2)) * S;
    const ring = ringAt(ax, az, seed);
    if (ring >= t.rings[0] && ring <= t.rings[1]) {
      const gen = memoGen;
      const r = t.radius + 3400;
      yield* warmAirportsJob(ax - r, az - r, ax + r, az + r);
      if (gen !== memoGen) return null;
    }
  }
  return candidate(t, i, j, seed);
}

/** The guaranteed sites (one per type with `guarantee`), in priority order, spread apart. */
function guaranteedSites(seed: number): StructureSite[] {
  if (guaranteed) return guaranteed;
  const out: StructureSite[] = [];
  for (const t of TYPES) {
    const g = t.guarantee;
    if (!g) continue;
    const salt = saltOf(t) + 50;
    const b0 = hash2(seed, 0, 0, salt) * Math.PI * 2;
    let got: StructureSite | null = null;
    // T5 hook (S12): a type may pick its guaranteed spot itself (the flattest legal pad in the annulus: W05 slot override)
    const gp = t.guaranteePlace?.(seed, out);
    if (gp) got = settle(t, gp.ax, gp.az, gp.yaw, seed, ringAt(gp.ax, gp.az, seed), `${short(t)}-g`, -1, -1);
    for (let k = 0; k < 24 && !got; k++) {
      const th = b0 + k * 0.65;
      const rr = g.minR + (g.maxR - g.minR) * hash2(seed, k, 1, salt + 1);
      const ax = Math.sin(th) * rr;
      const az = -Math.cos(th) * rr;
      // keep clear of the other guaranteed sites
      let clash = false;
      for (const o of out) {
        const ot = BY_ID.get(o.type);
        if (len2(o.ax - ax, o.az - az) < t.radius + (ot?.radius ?? 0) + 2500) clash = true;
      }
      if (clash) continue;
      const yaw = hash2(seed, k, 2, salt + 2) * Math.PI * 2;
      got = settle(t, ax, az, yaw, seed, ringAt(ax, az, seed), `${short(t)}-g`, -1, -1);
    }
    if (got) out.push(got);
  }
  guaranteed = out;
  work++;
  return out;
}

const cellKey = (t: StructureType, i: number, j: number) => `${t.id}|${i}|${j}`;

/** Run a sliced job to completion now (the synchronous callers). */
function drain<T>(g: Generator<void, T, void>): T {
  let r = g.next();
  while (!r.done) r = g.next();
  return r.value;
}

/** Is this lattice candidate kept after overlaps with guaranteed sites and higher-priority types? */
function survives(s: StructureSite, t: StructureType, seed: number): boolean {
  const got = kept.get(cellKey(t, s.i, s.j));
  return got !== undefined ? got : drain(survivesJob(s, t, seed));
}

/**
 * The overlap verdict as a sliced job: yields after every memo miss (a neighbour candidate's terrain probes), so a
 * cold area never costs more than one candidate per slice. Gives up (false, nothing memoized) if the memo was
 * cleared while it waited.
 */
function* survivesJob(s: StructureSite, t: StructureType, seed: number): Generator<void, boolean, void> {
  const mk = cellKey(t, s.i, s.j);
  const got = kept.get(mk);
  if (got !== undefined) return got;
  const gen = memoGen;
  let w = work;
  const gs = guaranteedSites(seed);
  if (work !== w) {
    yield;
    if (gen !== memoGen) return false;
  }
  let ok = true;
  for (const g of gs) {
    const gt = BY_ID.get(g.type);
    if (len2(g.ax - s.ax, g.az - s.az) < t.radius + (gt?.radius ?? 0) + 1500) ok = false;
  }
  const pr = t.priority ?? 0;
  for (const u of TYPES) {
    if (!ok) break;
    if (u === t) continue;
    const pu = u.priority ?? 0;
    if (pu < pr || (pu === pr && u.id > t.id)) continue; // only higher (or equal + earlier id) types win
    const reach = t.radius + u.radius + 1500;
    const i0 = Math.floor((s.ax - reach) / u.spacing), i1 = Math.floor((s.ax + reach) / u.spacing);
    const j0 = Math.floor((s.az - reach) / u.spacing), j1 = Math.floor((s.az + reach) / u.spacing);
    for (let i = i0; i <= i1 && ok; i++) {
      for (let j = j0; j <= j1 && ok; j++) {
        w = work;
        const o = yield* candidateJob(u, i, j, seed);
        if (gen !== memoGen) return false;
        if (work !== w) {
          yield;
          if (gen !== memoGen) return false;
        }
        if (!o || len2(o.ax - s.ax, o.az - s.az) >= reach) continue;
        const ov = kept.get(cellKey(u, o.i, o.j));
        const oKept = ov !== undefined ? ov : yield* survivesJob(o, u, seed);
        if (gen !== memoGen) return false;
        if (oKept) ok = false;
      }
    }
  }
  if (!kept.has(mk)) {
    kept.set(mk, ok);
    work++;
  }
  return ok;
}

/**
 * Every structure site whose centre lies in the ABSOLUTE rect (expanded by nothing: callers pad by the radius they
 * care about). Same seed → same list, same order (guaranteed first, then by type priority and cell).
 * `cachedOnly`: never evaluates a cell (no terrain probes): lists only what earlier calls / the streamer's sliced
 * scan already settled (menus and place lists use it so opening them never stalls a frame).
 */
export function sitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: StructureSite[] = [], types?: readonly string[], cachedOnly = false): StructureSite[] {
  checkSeed(seed);
  out.length = 0;
  for (const g of cachedOnly ? (guaranteed ?? []) : guaranteedSites(seed)) {
    if (types && !types.includes(g.type)) continue;
    if (g.ax >= minX && g.ax <= maxX && g.az >= minZ && g.az <= maxZ) out.push(g);
  }
  for (const t of TYPES) {
    if (types && !types.includes(t.id)) continue;
    const S = t.spacing;
    const i0 = Math.floor(minX / S), i1 = Math.floor(maxX / S);
    const j0 = Math.floor(minZ / S), j1 = Math.floor(maxZ / S);
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        if (cachedOnly) {
          const c = cellSiteCached(t, i, j, seed);
          if (c && c.ax >= minX && c.ax <= maxX && c.az >= minZ && c.az <= maxZ) out.push(c);
          continue;
        }
        const s = candidate(t, i, j, seed);
        if (!s || s.ax < minX || s.ax > maxX || s.az < minZ || s.az > maxZ) continue;
        if (survives(s, t, seed)) out.push(s);
      }
    }
  }
  return out;
}

/** The guaranteed sites (computed once per seed: the first call probes the terrain ~ a few candidates' worth). */
export function guaranteedStructureSites(seed = CONFIG.game.seed): readonly StructureSite[] {
  checkSeed(seed);
  return guaranteedSites(seed);
}

/**
 * One lattice cell from the memo only: its kept site, null (no site / dropped by an overlap) or undefined (not
 * settled yet: run `cellSiteJob`). Two map lookups, no terrain probes.
 */
export function cellSiteCached(t: StructureType, i: number, j: number, seed = CONFIG.game.seed): StructureSite | null | undefined {
  checkSeed(seed);
  const mk = cellKey(t, i, j);
  const c = memo.get(mk);
  if (c === undefined) return undefined;
  if (c === null) return null;
  const k = kept.get(mk);
  if (k === undefined) return undefined;
  return k ? c : null;
}

/**
 * Settle one lattice cell as a sliced job (S01 streamer, inside its ctx.tasks slice): yields after every memo miss
 * (≈ one candidate's terrain probes, ~1–3 ms), returns the kept site or null. Same answer as `sitesInRect`.
 */
export function* cellSiteJob(t: StructureType, i: number, j: number, seed = CONFIG.game.seed): Generator<void, StructureSite | null, void> {
  checkSeed(seed);
  const gen = memoGen;
  const w = work;
  const s = yield* candidateJob(t, i, j, seed);
  if (gen !== memoGen) return null;
  if (work !== w) {
    yield;
    if (gen !== memoGen) return null;
  }
  if (!s) return null;
  return (yield* survivesJob(s, t, seed)) && gen === memoGen ? s : null;
}

/** A site by key (searches the lattice cell named in the key; guaranteed sites by '<short>-g'). */
export function siteByKey(key: string, seed = CONFIG.game.seed): StructureSite | null {
  checkSeed(seed);
  const g = guaranteedSites(seed).find((s) => s.key === key);
  if (g) return g;
  const m = /^(.+)-(-?\d+)_(-?\d+)$/.exec(key);
  if (!m) return null;
  const t = TYPES.find((x) => short(x) === m[1]);
  if (!t) return null;
  const s = candidate(t, parseInt(m[2], 10), parseInt(m[3], 10), seed);
  return s && survives(s, t, seed) ? s : null;
}
