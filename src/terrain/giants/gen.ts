import { BIOMES } from '../biomes/registry';
import type { GiantRule } from '../biomes/types';
import { fetchCorridors, type CorridorQuery } from '../gen/carve';
import { biomeFieldForRect, newBiomeMix, sampleBiome, weightOf } from '../gen/field';
import { genFromInfo, newGen, newInfo, NO_PADS, sampleTerrain } from '../gen/height';
import { hash2 } from '../gen/noise';
import { GIANT_MODELS } from './models';

/**
 * W04 · Giant placement (PURE: the terrain workers run it, job 'giants'; the main thread only for one-off queries).
 * Every biome def's `giants` rules form ONE global rule table (order = biome index, then rule order: part of the
 * seed; W04-b moved the old per-key defaults into the defs B04 / B08 / B12 / B13 / B17 / B19 / B26). Per rule: one candidate per `cell` (jitter 0.7, salt 4000 + rule index), kept
 * with `chance`, where the site biome is the rule's (weight-dithered at borders), on dry land / the sea, off the
 * highways, ≥ 1.5 km from the city and airport, not too steep. Records are ABSOLUTE:
 *   [siteId, ruleIndex, ax, ay, az, yaw, scale, height] (GREC doubles each).
 * Per-cell results are memoized (a worker answers the same cells every 1.5 km of travel), 4 km blocks remember when
 * they are uniformly another biome (most of the world for any one rule: skipped without a single sample).
 */

export const GREC = 8;
/** Site ids: rule · 2^36 + (i + 2^17) · 2^18 + (j + 2^17)  (exact in a double, cells to ±78,000 km at 600 m). */
const ID_I = 2 ** 18;
const ID_R = 2 ** 36;
const ID_OFF = 2 ** 17;
export const siteIdOf = (rule: number, i: number, j: number): number => rule * ID_R + (i + ID_OFF) * ID_I + (j + ID_OFF);
export const ruleOfSite = (id: number): number => Math.floor(id / ID_R);
/** W05: the cell of a site id (rule index = ruleOfSite). */
export function cellOfSite(id: number, out: { i: number; j: number }): { i: number; j: number } {
  const rest = id - Math.floor(id / ID_R) * ID_R;
  out.i = Math.floor(rest / ID_I) - ID_OFF;
  out.j = (rest % ID_I) - ID_OFF;
  return out;
}

export interface GiantRuleRef {
  /** Global rule index (salt 4000 + idx). */
  idx: number;
  biome: number;
  biomeKey: string;
  rule: GiantRule;
  model: string;
  height: number;
  radius: number;
  cell: number;
  chance: number;
  scale: [number, number];
  on: 'land' | 'sea' | 'any';
  slope: number;
  /** Max distance worth drawing it (m): tall things to the horizon, small ones closer. */
  reach: number;
  /** W05: a rule stand-in of an extra site source (landmarks): placed by that source's own lattice, not per cell. */
  extra?: boolean;
}

/**
 * W05 · An extra site source (the landmark lattice, src/terrain/sites/lattice.ts): its sites ride the giants runtime
 * (bands, colliders, D01 / D03, broken state) with rule stand-ins appended after every biome rule. Registered at
 * import by the source (both threads import it before the first job), so giants/gen.ts never imports it (no cycle).
 */
export interface ExtraSiteSource {
  /** Rule stand-ins (local index k → global rule base + k). */
  rules(): { model: string; rule: GiantRule; height: number; radius: number; reach: number }[];
  /** Records (GREC doubles) of the sites within `radius` of (cx, cz), appended to `out`. */
  around(cx: number, cz: number, radius: number, seed: number, base: number, out: Float64Array[]): void;
  /** One site by local rule index + cell (commands, bookmarks), or null. */
  site(k: number, i: number, j: number, seed: number, base: number): Float64Array | null;
  /** Forget every memo (forced biome / config change). */
  reset(): void;
}
let EXTRA: ExtraSiteSource | null = null;
let EXTRA_BASE = 0;

export function registerExtraSites(src: ExtraSiteSource): void {
  EXTRA = src;
  RULES = null;
}

/** Global rule index of the first extra rule (W05 landmark type 0). */
export function extraRuleBase(): number {
  giantRules();
  return EXTRA_BASE;
}

let RULES: GiantRuleRef[] | null = null;

/** The global rule table (same on every thread: built from the biome registry). */
export function giantRules(): GiantRuleRef[] {
  if (RULES) return RULES;
  const out: GiantRuleRef[] = [];
  // B14: `late` rules go after every other one, so a newly added rule never shifts the salts / ids of the existing ones
  const order: [number, GiantRule][] = [];
  for (let b = 0; b < BIOMES.length; b++) for (const rule of BIOMES[b].giants ?? []) if (!rule.late && !rule.latest) order.push([b, rule]);
  for (let b = 0; b < BIOMES.length; b++) for (const rule of BIOMES[b].giants ?? []) if (rule.late && !rule.latest) order.push([b, rule]);
  // T2 hook (B12): `latest` rules after the late ones (B12's bells / Elder must not shift B14 / B19 / B22 late rules)
  for (let b = 0; b < BIOMES.length; b++) for (const rule of BIOMES[b].giants ?? []) if (rule.latest) order.push([b, rule]);
  {
    for (const [b, rule] of order) {
      const d = BIOMES[b];
      const m = GIANT_MODELS[rule.model];
      const height = rule.height ?? m?.height ?? 500;
      const scale: [number, number] = rule.scale ?? [1, 1];
      out.push({
        idx: out.length,
        biome: b,
        biomeKey: d.key,
        rule,
        model: rule.model,
        height,
        radius: rule.radius ?? m?.radius ?? height * 0.05,
        cell: Math.max(200, rule.cell ?? 3000),
        chance: rule.chance ?? 0.5,
        scale,
        on: rule.on ?? 'land',
        slope: rule.slope ?? 0.5,
        reach: typeof rule.reach === 'number' && rule.reach > 0 ? rule.reach : Math.max(8000, height * scale[1] * 90),
      });
    }
  }
  // W05: the extra source's stand-ins go last (a new one never shifts a biome rule's salt / ids)
  EXTRA_BASE = out.length;
  if (EXTRA) {
    for (const x of EXTRA.rules()) {
      out.push({ idx: out.length, biome: -1, biomeKey: 'landmark', rule: x.rule, model: x.model, height: x.height, radius: x.radius, cell: 3000, chance: 1, scale: [1, 1], on: 'any', slope: 1, reach: x.reach, extra: true });
    }
  }
  RULES = out;
  return out;
}

// ─────────────────────────────── memo ───────────────────────────────

/** Per-cell result: the record (GREC doubles) or null (no giant there). */
const CELLS = new Map<number, Float64Array | null>();
/**
 * ASK-T1-mxr8yytm: PROVISIONAL per-cell results (highway clearance tested against cached routes only, at least one
 * route was cold). Read only by peek queries (the main-thread fill after a teleport); an exact query
 * ignores them and memoizes its own answer in CELLS.
 */
const PROV = new Map<number, Float64Array | null>();
/**
 * ASK-T1-mxr8yytm: FAR per-cell results: the terrain test only (no highway / pad clearance: corridorsInRect's road
 * plan, routes and pad generators cost 7–45 s cold over a 60–70 km ring). Deterministic, so memoized like CELLS;
 * an exact answer in CELLS wins over it.
 */
const FARC = new Map<number, Float64Array | null>();
/** Set while a far cell is computed (computeSite skips the corridor test). */
let FAR = false;
/** 4 km blocks: −1 = mixed, else the uniform biome index. */
const BLOCKS = new Map<number, number>();
const BLOCK = 4000;
const blockKey = (bi: number, bj: number) => (bi + 50000) * 100000 + (bj + 50000);

/** Forget every memo (a forced biome / config change). */
export function resetGiantCaches(): void {
  CELLS.clear();
  PROV.clear();
  FARC.clear();
  BLOCKS.clear();
  EXTRA?.reset();
}

function blockBiome(bi: number, bj: number, seed: number): number {
  const k = blockKey(bi, bj);
  const hit = BLOCKS.get(k);
  if (hit !== undefined) return hit;
  const R = biomeFieldForRect(bi * BLOCK, bj * BLOCK, (bi + 1) * BLOCK, (bj + 1) * BLOCK, seed);
  const v = R.uniform ? R.a : -1;
  if (BLOCKS.size > 60000) BLOCKS.clear();
  BLOCKS.set(k, v);
  return v;
}

const INFO = newInfo();
const MIX = newBiomeMix();
const GEN = newGen();
const CITY_CLEAR = 1500;

/** One cell of one rule: the record or null (memoized). */
function cellSite(R: GiantRuleRef, i: number, j: number, seed: number): Float64Array | null {
  const salt = 4000 + R.idx;
  if (hash2(seed, i, j, salt) >= R.chance) return null; // cheap, not memoized
  const id = siteIdOf(R.idx, i, j);
  const hit = CELLS.get(id);
  if (hit !== undefined) return hit;
  if (FAR) {
    const far = FARC.get(id);
    if (far !== undefined) return far;
    const res = computeSite(R, i, j, seed, salt, id);
    if (FARC.size > 120000) FARC.clear();
    FARC.set(id, res);
    return res;
  }
  if (PEEK) {
    const prov = PROV.get(id);
    if (prov !== undefined) return prov;
    PEEK.misses = 0; // T4 hook (ASK-T5-mxr4ft9z): cachedOnly query, misses are per call
  }
  const res = computeSite(R, i, j, seed, salt, id);
  // ASK-T1-mxr3fqsy: a site tested against cached routes only is provisional (never in CELLS: the next exact query
  // recomputes it; the worker block replaces the sync one). ASK-T1-mxr8yytm: remembered in PROV for peek queries.
  if (PEEK && PEEK.misses! > 0) {
    if (PROV.size > 120000) PROV.clear();
    PROV.set(id, res);
    return res;
  }
  if (CELLS.size > 250000) CELLS.clear();
  CELLS.set(id, res);
  return res;
}

/** ASK-T1-mxr3fqsy: set while a main-thread `giantsAround(…, peek)` runs: highway corridors from cached routes only. */
let PEEK: CorridorQuery | null = null;

function computeSite(R: GiantRuleRef, i: number, j: number, seed: number, salt: number, id: number): Float64Array | null {
  const cell = R.cell;
  const px = (i + 0.5 + 0.7 * (hash2(seed, i, j, salt + 101) - 0.5)) * cell;
  const pz = (j + 0.5 + 0.7 * (hash2(seed, i, j, salt + 102) - 0.5)) * cell;
  // a uniform block of another biome: nothing to do
  const bb = blockBiome(Math.floor(px / BLOCK), Math.floor(pz / BLOCK), seed);
  if (bb >= 0 && bb !== R.biome) return null;
  const m = sampleBiome(px, pz, seed, MIX);
  const w = weightOf(m, R.biome);
  if (w <= 0 || hash2(seed, i, j, salt + 103) >= w) return null;
  const sc = R.scale[0] + (R.scale[1] - R.scale[0]) * hash2(seed, i, j, salt + 104);
  const rad = R.radius * sc;
  const h = sampleTerrain(px, pz, INFO, seed);
  if (INFO.flat < CITY_CLEAR + rad) return null;
  let ay = h;
  if (R.on === 'sea') {
    if (INFO.coast > -(rad + 150) || h > -12) return null;
    ay = 0;
  } else {
    const sea = INFO.coast < rad + 60 || h < 0.5;
    const lake = INFO.lake === INFO.lake && h < INFO.lake + 2;
    const river = INFO.river < rad + 40;
    if (R.on === 'land' && (sea || lake || river)) return null;
    if (sea) ay = Math.max(0, h);
    else {
      // footprint slope: 4 samples around the base; sink the base to the lowest so nothing floats
      const rr = Math.max(30, rad * 0.8);
      let lo = h;
      let hi = h;
      for (let k = 0; k < 4; k++) {
        const a = k * 1.5708 + 0.4;
        const hk = sampleTerrain(px + Math.cos(a) * rr, pz + Math.sin(a) * rr, INFO, seed);
        if (hk < lo) lo = hk;
        if (hk > hi) hi = hk;
      }
      if ((hi - lo) / (2 * rr) > R.slope) return null;
      ay = lo - Math.min(12, rad * 0.08);
      sampleTerrain(px, pz, INFO, seed); // INFO back at the site for accept()
    }
  }
  if (R.rule.accept) {
    const ny = 1;
    if (!R.rule.accept(genFromInfo(GEN, px, pz, INFO, seed), h, ny)) return null;
  }
  // keep the highways clear (not in the far ring: ASK-T1-mxr8yytm)
  if (FAR) return siteRecord(R, i, j, seed, salt, id, px, ay, pz, sc);
  const pad = rad + 60;
  const segs = fetchCorridors(px - pad, pz - pad, px + pad, pz + pad, PEEK ?? undefined);
  for (const g of segs) {
    const dx = g.bx - g.ax;
    const dz = g.bz - g.az;
    const len2 = dx * dx + dz * dz;
    let t = len2 > 1e-9 ? ((px - g.ax) * dx + (pz - g.az) * dz) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = g.ax + dx * t - px;
    const qz = g.az + dz * t - pz;
    if (Math.sqrt(qx * qx + qz * qz) - g.halfWidth < rad + 40) return null;
  }
  return siteRecord(R, i, j, seed, salt, id, px, ay, pz, sc);
}

function siteRecord(R: GiantRuleRef, i: number, j: number, seed: number, salt: number, id: number, px: number, ay: number, pz: number, sc: number): Float64Array {
  const f = R.rule.float;
  if (f) ay += f[0] + (f[1] - f[0]) * hash2(seed, i, j, salt + 105);
  const rec = new Float64Array(GREC);
  rec[0] = id;
  rec[1] = R.idx;
  rec[2] = px;
  rec[3] = ay;
  rec[4] = pz;
  rec[5] = hash2(seed, i, j, salt + 106) * Math.PI * 2;
  rec[6] = sc;
  rec[7] = R.height * sc;
  return rec;
}

export interface GiantsBlock {
  cx: number;
  cz: number;
  radius: number;
  /** n records × GREC doubles (ABSOLUTE). */
  recs: Float64Array;
  n: number;
  ms: number;
}

/**
 * ASK-T1-mxr8yytm: cells farther than this from the query centre skip the highway / pad clearance (FARC): a cold
 * route costs 0.1–1 s and the horizon ring (60–70 km) touched hundreds of them plus every pad generator (13–45 s per
 * cold job). The exact zone moves with the player (1.5 km job steps), so a site is exact long before it is close; a
 * far one that a road rejects leaves when it crosses this line (hazy, in the far band).
 */
export const GIANT_EXACT_R = 12000;

/**
 * Every giant within `radius` m of (cx, cz) (each rule also limited to its own reach). The worker job 'giants'.
 * `exact` = the radius (m) of exact highway / pad clearance (beyond: the terrain test only, FARC); `peek` = none exact at all.
 */
export function giantsAround(cx: number, cz: number, radius: number, seed: number, extras = true, peek = false, exact = GIANT_EXACT_R): GiantsBlock {
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
  const rules = giantRules();
  const found: Float64Array[] = [];
  // ASK-T1-mxr3fqsy: main-thread fill after a teleport: the road-clearance test uses cached highway routes only (a
  // cold route cost 0.1–1 s each; the worker block that follows is exact and replaces these records). Not for the
  // landmark extras below (their lattice memoizes what it decides from the giants).
  const prevPeek = PEEK;
  if (peek) PEEK = PEEK_OBJ;
  try {
    giantRulesAround(rules, cx, cz, radius, seed, found, peek ? -1 : exact);
  } finally {
    PEEK = prevPeek;
  }
  // W05: the landmarks (one per 3 km cell, the source's own lattice and reach)
  if (EXTRA && extras) EXTRA.around(cx, cz, radius, seed, EXTRA_BASE, found);
  const recs = new Float64Array(found.length * GREC);
  for (let k = 0; k < found.length; k++) recs.set(found[k], k * GREC);
  const ms = typeof performance !== 'undefined' ? performance.now() - t0 : 0;
  return { cx, cz, radius, recs, n: found.length, ms };
}
// T4 hook (ASK-T5-mxr4ft9z): cachedOnly = no cold routes AND no airport-cell placement / S01 settles here
const PEEK_OBJ: CorridorQuery = { cachedOnly: true, misses: 0 };

function giantRulesAround(rules: readonly GiantRuleRef[], cx: number, cz: number, radius: number, seed: number, found: Float64Array[], exact: number): void {
  // cell centres within exact (+ half a diagonal: any part of the cell) get the exact test, the rest the far test
  // (a peek query: exact < 0, PEEK for every cell)
  for (const R of rules) {
    if (R.extra) continue;
    const reach = Math.min(radius, R.reach);
    const c = R.cell;
    const i0 = Math.floor((cx - reach) / c);
    const i1 = Math.floor((cx + reach) / c);
    const j0 = Math.floor((cz - reach) / c);
    const j1 = Math.floor((cz + reach) / c);
    const r2 = (reach + c) * (reach + c);
    for (let i = i0; i <= i1; i++) {
      const dxc = (i + 0.5) * c - cx;
      for (let j = j0; j <= j1; j++) {
        const dzc = (j + 0.5) * c - cz;
        const d2 = dxc * dxc + dzc * dzc;
        if (d2 > r2) continue;
        let rec: Float64Array | null;
        if (exact < 0 || d2 <= (exact + c * 0.71) * (exact + c * 0.71)) rec = cellSite(R, i, j, seed);
        else {
          FAR = true;
          NO_PADS.n++;
          try {
            rec = cellSite(R, i, j, seed);
          } finally {
            FAR = false;
            NO_PADS.n--;
          }
        }
        if (!rec) continue;
        const dx = rec[2] - cx;
        const dz = rec[4] - cz;
        if (dx * dx + dz * dz <= reach * reach) found.push(rec);
      }
    }
  }
}

// T4 hook (ASK-T1-mxr54ybz): giantsAround(peek) for SOME rules, sliced (yields after every computed cell): B17's
// place search needed the bones.* sites around a far bone wastes and ran ensureAround (every rule, 9 km) in one
// 842 ms frame. Same records as giantsAround(…, false, true) restricted to `want` (cached routes only, not memoized
// when a route was missing).
export function* giantRuleSitesJob(want: (R: GiantRuleRef) => boolean, cx: number, cz: number, radius: number, seed: number, found: Float64Array[]): Generator<void, void, void> {
  for (const R of giantRules()) {
    if (R.extra || !want(R)) continue;
    const reach = Math.min(radius, R.reach);
    const c = R.cell;
    const r2 = (reach + c) * (reach + c);
    for (let i = Math.floor((cx - reach) / c); i <= Math.floor((cx + reach) / c); i++) {
      for (let j = Math.floor((cz - reach) / c); j <= Math.floor((cz + reach) / c); j++) {
        const dxc = (i + 0.5) * c - cx;
        const dzc = (j + 0.5) * c - cz;
        if (dxc * dxc + dzc * dzc > r2 || hash2(seed, i, j, 4000 + R.idx) >= R.chance) continue;
        const prev = PEEK;
        PEEK = PEEK_OBJ;
        let rec: Float64Array | null;
        try {
          rec = cellSite(R, i, j, seed);
        } finally {
          PEEK = prev;
        }
        if (rec && (rec[2] - cx) ** 2 + (rec[4] - cz) ** 2 <= reach * reach) found.push(rec);
        yield;
      }
    }
  }
}

/** One site by id (ABSOLUTE record, or null): commands / bookmarks resolve ids that are not loaded. */
export function giantSite(id: number, seed: number): Float64Array | null {
  const rule = ruleOfSite(id);
  const R = giantRules()[rule];
  if (!R) return null;
  const rest = id - rule * ID_R;
  const i = Math.floor(rest / ID_I) - ID_OFF;
  const j = (rest % ID_I) - ID_OFF;
  if (R.extra) return EXTRA ? EXTRA.site(rule - EXTRA_BASE, i, j, seed, EXTRA_BASE) : null;
  return cellSite(R, i, j, seed);
}

/**
 * Spec name: every giant record whose base lies in the ABSOLUTE rectangle, appended to `out` (GREC doubles each);
 * returns the count. Uses sampleTerrain (slope / sea / highway acceptance): main thread or workers, NEVER from a
 * def's height() (use `giantCandidates` there).
 */
export function giantsInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed: number, out: number[]): number {
  let n = 0;
  for (const R of giantRules()) {
    if (R.extra) continue; // W05: landmarks are not giants (their lattice reads this to keep clear of the giants)
    const c = R.cell;
    for (let i = Math.floor(minX / c); i <= Math.floor(maxX / c); i++) {
      for (let j = Math.floor(minZ / c); j <= Math.floor(maxZ / c); j++) {
        const rec = cellSite(R, i, j, seed);
        if (!rec || rec[2] < minX || rec[2] > maxX || rec[4] < minZ || rec[4] > maxZ) continue;
        for (let k = 0; k < GREC; k++) out.push(rec[k]);
        n++;
      }
    }
  }
  return n;
}

/**
 * Terrain-free candidates of one biome's giant rules in an ABSOLUTE rectangle: cell jitter + chance + the biome
 * weight dither only (no height, slope, sea or highway test), so a def's height() may call it (B16's root ridges
 * around each titan). A candidate the full test rejects later simply has no giant on it. Appends
 * [x, z, scale, ruleIndex] per candidate to `out`; returns the count. Same ids / positions as the records.
 */
export function giantCandidates(biomeKey: string, minX: number, minZ: number, maxX: number, maxZ: number, seed: number, out: number[]): number {
  let n = 0;
  for (const R of giantRules()) {
    if (R.biomeKey !== biomeKey || R.extra) continue;
    const c = R.cell;
    const salt = 4000 + R.idx;
    for (let i = Math.floor(minX / c); i <= Math.floor(maxX / c); i++) {
      for (let j = Math.floor(minZ / c); j <= Math.floor(maxZ / c); j++) {
        if (hash2(seed, i, j, salt) >= R.chance) continue;
        const px = (i + 0.5 + 0.7 * (hash2(seed, i, j, salt + 101) - 0.5)) * c;
        const pz = (j + 0.5 + 0.7 * (hash2(seed, i, j, salt + 102) - 0.5)) * c;
        if (px < minX || px > maxX || pz < minZ || pz > maxZ) continue;
        const m = sampleBiome(px, pz, seed, MIX2);
        const w = weightOf(m, R.biome);
        if (w <= 0 || hash2(seed, i, j, salt + 103) >= w) continue;
        out.push(px, pz, R.scale[0] + (R.scale[1] - R.scale[0]) * hash2(seed, i, j, salt + 104), R.idx);
        n++;
      }
    }
  }
  return n;
}
const MIX2 = newBiomeMix();
