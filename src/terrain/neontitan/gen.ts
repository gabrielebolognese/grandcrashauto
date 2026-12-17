import { CONFIG } from '../../config';
import { BIOMES } from '../biomes/registry';
import { fetchCorridors } from '../gen/carve';
import { biomeFieldForRect, newBiomeMix, sampleBiome, weightOf } from '../gen/field';
import { newInfo, sampleTerrain } from '../gen/height';
import { hash2, sstep } from '../gen/noise';
import { neonDistrictAt, newNeonDistrict } from '../neon/districts';
import { len2 } from '../../core/math';

/**
 * B26 · Neon titan forest: the titan SITES (a pure jittered lattice + the W02 biome test + the terrain / water /
 * highway acceptance) and per-titan LAYOUTS (tiers, roots, vines, pod branches, mushrooms). Main thread only (it reads
 * the biome field: never import it from a biome def). ABSOLUTE metres. The live module src/features/neonforest
 * streams, draws, collides and fells them.
 *
 * Lattice: 700 m cells, one candidate per cell with p = 0.55 (salts 4700+, the W04/W05 range), jitter ±0.36 cell,
 * min spacing 420 m (of two candidates closer than that, the higher priority hash wins: symmetric, pure). One Heart
 * Tree per 20 km cell (3 km tall) where the forest holds its site; ordinary titans keep 1.2 km away from it.
 * Grove colour = B23's district field at the site (the five neon colours run on across every neon biome).
 */

export const NT = {
  key: 'neontitan',
  cell: 700,
  chance: 0.55,
  jitter: 0.72,
  spacing: 420,
  hMin: 1000,
  hMax: 2000,
  /** Trunk base radius = rK · H, tapering linearly to taper × at the top. */
  rK: 0.055,
  taper: 0.35,
  heartCell: 20000,
  heartH: 3000,
  heartClear: 1200,
  /** Heart core sphere radius and its height (× H). */
  coreR: 120,
  coreY: 0.6,
  salt: 4700,
};

/** Trunk radius (m) of a titan of height H and base radius R0 at height y above its base. */
export function trunkRadius(R0: number, H: number, y: number): number {
  const t = y <= 0 ? 0 : y >= H ? 1 : y / H;
  return R0 * (1 - (1 - NT.taper) * t);
}

export interface NTSite {
  /** Unique cell key (heart trees: their 20 km cell key, negative). */
  key: number;
  i: number;
  j: number;
  /** ABSOLUTE base (ground under the trunk, sunk to the lowest footprint sample). */
  ax: number;
  ay: number;
  az: number;
  H: number;
  R0: number;
  yaw: number;
  /** Grove = neon district 0..4 (pink, green, cyan, orange, uv). */
  col: number;
  /** uint32 layout seed. */
  seed: number;
  heart: boolean;
  /** Biome weight at the site. */
  w: number;
  /** Short display id (base 36). */
  id: string;
}

let IDX = -2;
/** B26's biome index (lazy). */
export function neonTitanIdx(): number {
  if (IDX === -2) {
    IDX = -1;
    for (let k = 0; k < BIOMES.length; k++) if (BIOMES[k].key === NT.key) IDX = k;
  }
  return IDX;
}

const MIX = newBiomeMix();
const INFO = newInfo();
const DIS = newNeonDistrict();
const memo = new Map<number, NTSite | null>();
const heartMemo = new Map<number, NTSite | null>();
const blocks = new Map<number, number>();
let memoSeed = NaN;
let memoForce = '';
let memoGen = 0;
const forceKey = (): string => CONFIG.terrain.rings.force ?? '';

/** Bumps whenever the memo is cleared (seed / forced biome change): the live module rescans. */
export function ntMemoGen(): number {
  checkMemo(CONFIG.game.seed);
  return memoGen;
}

function checkMemo(seed: number): void {
  const fk = forceKey();
  if (seed !== memoSeed || fk !== memoForce || memo.size > 80000 || heartMemo.size > 4000 || blocks.size > 40000) {
    memo.clear();
    heartMemo.clear();
    blocks.clear();
    memoSeed = seed;
    memoForce = fk;
    memoGen++;
  }
}

const cellKey = (i: number, j: number): number => (i + 2000000) * 4000000 + (j + 2000000);

/** Can any neon titan stand within this ABSOLUTE rectangle? (ring 3 only, unless the biome is forced) */
export function ntPossibleInRect(minX: number, minZ: number, maxX: number, maxZ: number): boolean {
  const R = CONFIG.terrain.rings;
  const f = (R.force ?? '').toLowerCase();
  if (f) return f === NT.key || f === 'b26';
  const nx = Math.max(minX, Math.min(0, maxX));
  const nz = Math.max(minZ, Math.min(0, maxZ));
  const near = len2(nx, nz);
  const far = len2(Math.max(Math.abs(minX), Math.abs(maxX)), Math.max(Math.abs(minZ), Math.abs(maxZ)));
  return far > R.radii[2] - R.warpMax - R.widths[2] && near < R.radii[3] + R.warpMax + R.widths[3];
}

const BLOCK = 4000;
/** A 4 km block: −1 = mixed (or B26 in it), else uniformly another biome (skipped without a sample). */
function blockOther(x: number, z: number, seed: number): boolean {
  const bi = Math.floor(x / BLOCK);
  const bj = Math.floor(z / BLOCK);
  const k = (bi + 100000) * 200000 + (bj + 100000);
  let v = blocks.get(k);
  if (v === undefined) {
    const R = biomeFieldForRect(bi * BLOCK, bj * BLOCK, (bi + 1) * BLOCK, (bj + 1) * BLOCK, seed);
    v = R.uniform ? R.a : -1;
    blocks.set(k, v);
  }
  return v >= 0 && v !== neonTitanIdx();
}

interface Cand {
  x: number;
  z: number;
  p: number;
}
const CA: Cand = { x: 0, z: 0, p: 0 };
const CB: Cand = { x: 0, z: 0, p: 0 };
const CC: Cand = { x: 0, z: 0, p: 0 };

/** Pure lattice candidate of cell (i, j) (no terrain): false = empty cell. */
function cand(i: number, j: number, seed: number, out: Cand): boolean {
  const S = NT.salt;
  if (hash2(seed, i, j, S) >= NT.chance) return false;
  out.x = (i + 0.5 + NT.jitter * (hash2(seed, i, j, S + 1) - 0.5)) * NT.cell;
  out.z = (j + 0.5 + NT.jitter * (hash2(seed, i, j, S + 2) - 0.5)) * NT.cell;
  out.p = hash2(seed, i, j, S + 3);
  return true;
}

/** Spacing rule: a neighbour candidate closer than NT.spacing with a higher priority wins. */
function spaced(i: number, j: number, seed: number, c: Cand): boolean {
  const s2 = NT.spacing * NT.spacing;
  for (let dj = -1; dj <= 1; dj++)
    for (let di = -1; di <= 1; di++) {
      if (!di && !dj) continue;
      if (!cand(i + di, j + dj, seed, CB)) continue;
      const dx = CB.x - c.x;
      const dz = CB.z - c.z;
      if (dx * dx + dz * dz < s2 && CB.p > c.p) return false;
    }
  return true;
}

/** Ground acceptance at a site (dry, not steep, off the highways): the base height or NaN. */
function groundAt(x: number, z: number, R0: number, seed: number): number {
  const lo = groundPre(x, z, R0, seed);
  return lo === lo ? groundClear(x, z, R0, lo) : NaN;
}

/**
 * ASK-T1-mxr2b6m4: a sliced region warm-up (src/features/structures/warmRegion.ts, passed in by the main-thread
 * scans: this file stays import-free of features) run before `fetchCorridors`, whose first call in a region routes
 * every highway around it in one go (B26's 2 s frame after an air arrival at the forest border).
 */
export type NTWarm = ((minX: number, minZ: number, maxX: number, maxZ: number) => Generator<void, void, void>) & {
  /**
   * ASK-T1-mxrd92xi: optional sliced warm of the 9 km airport cells under the site's terrain probes (`sampleTerrain`
   * places a cold cell inside the probe: ~0.1 s in ONE step of the scan), run before them.
   */
  airports?: (minX: number, minZ: number, maxX: number, maxZ: number) => Generator<void, void, void>;
};

/** `groundAt` with the corridor region warmed first (yields only inside `warm`). */
function* groundAtJob(x: number, z: number, R0: number, seed: number, warm: NTWarm): Generator<void, number, void> {
  if (warm.airports) yield* warm.airports(x - R0, z - R0, x + R0, z + R0);
  const lo = groundPre(x, z, R0, seed);
  if (!(lo === lo)) return NaN;
  const pad = R0 + 60;
  yield* warm(x - pad, z - pad, x + pad, z + pad);
  return groundClear(x, z, R0, lo);
}

/** The terrain part of the acceptance (no corridors): the lowest probe or NaN. */
function groundPre(x: number, z: number, R0: number, seed: number): number {
  const h = sampleTerrain(x, z, INFO, seed);
  if (INFO.flat < 1500 + R0) return NaN;
  if (INFO.coast < R0 + 80 || h < 0.5) return NaN;
  if (INFO.lake === INFO.lake && h < INFO.lake + 3) return NaN;
  if (INFO.river < R0 + 50) return NaN;
  const rr = R0 * 0.85;
  let lo = h;
  let hi = h;
  for (let k = 0; k < 4; k++) {
    const a = k * 1.5708 + 0.4;
    const hk = sampleTerrain(x + Math.cos(a) * rr, z + Math.sin(a) * rr, INFO, seed);
    if (hk < lo) lo = hk;
    if (hk > hi) hi = hk;
  }
  if ((hi - lo) / (2 * rr) > 0.6) return NaN;
  return lo;
}

/** Highways keep clear of the trunk (roots may arch over them): the site's base height or NaN. */
function groundClear(x: number, z: number, R0: number, lo: number): number {
  const pad = R0 + 60;
  const segs = fetchCorridors(x - pad, z - pad, x + pad, z + pad);
  for (const g of segs) {
    const dx = g.bx - g.ax;
    const dz = g.bz - g.az;
    const l2 = dx * dx + dz * dz;
    let t = l2 > 1e-9 ? ((x - g.ax) * dx + (z - g.az) * dz) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = g.ax + dx * t - x;
    const qz = g.az + dz * t - z;
    if (Math.sqrt(qx * qx + qz * qz) - g.halfWidth < R0 + 40) return NaN;
  }
  return lo - Math.min(10, R0 * 0.06);
}

function siteId(key: number): string {
  return Math.abs(Math.round(key) % 2176782336).toString(36);
}

/** Heart Tree of 20 km cell (hi, hj): pure position (no terrain). */
function heartPos(hi: number, hj: number, seed: number, out: Cand): void {
  const S = NT.salt + 40;
  out.x = (hi + 0.2 + 0.6 * hash2(seed, hi, hj, S)) * NT.heartCell;
  out.z = (hj + 0.2 + 0.6 * hash2(seed, hi, hj, S + 1)) * NT.heartCell;
  out.p = 2;
}

/** Run a job to completion now (the synchronous API). */
function drainNT<T>(g: Generator<void, T, void>): T {
  let r = g.next();
  while (!r.done) r = g.next();
  return r.value;
}

/** The Heart Tree of a 20 km cell, or null (memoized). */
export function heartCell(hi: number, hj: number, seed = CONFIG.game.seed): NTSite | null {
  checkMemo(seed);
  const got = heartMemo.get(cellKey(hi, hj));
  return got !== undefined ? got : drainNT(heartCellCore(hi, hj, seed, null));
}

/** `heartCell` as a sliced job: a cold cell warms its corridor region (`warm`) in slices first. */
export function* heartCellJob(hi: number, hj: number, warm: NTWarm, seed = CONFIG.game.seed): Generator<void, NTSite | null, void> {
  checkMemo(seed);
  const got = heartMemo.get(cellKey(hi, hj));
  return got !== undefined ? got : yield* heartCellCore(hi, hj, seed, warm);
}

function* heartCellCore(hi: number, hj: number, seed: number, warm: NTWarm | null): Generator<void, NTSite | null, void> {
  const k = cellKey(hi, hj);
  const gen = memoGen;
  let out: NTSite | null = null;
  const idx = neonTitanIdx();
  heartPos(hi, hj, seed, CA);
  const x = CA.x;
  const z = CA.z;
  if (idx >= 0 && ntPossibleInRect(x - 10, z - 10, x + 10, z + 10) && !blockOther(x, z, seed)) {
    const w = weightOf(sampleBiome(x, z, seed, MIX), idx);
    if (w > 0.75) {
      const H = NT.heartH;
      const R0 = NT.rK * H;
      const ay = warm ? yield* groundAtJob(x, z, R0, seed, warm) : groundAt(x, z, R0, seed);
      if (gen !== memoGen) return null; // the memo was rebuilt while it waited (seed / force change)
      if (ay === ay) {
        const key = -(k + 1);
        out = {
          key, i: hi, j: hj, ax: x, ay, az: z, H, R0,
          yaw: hash2(seed, hi, hj, NT.salt + 42) * Math.PI * 2,
          col: neonDistrictAt(x, z, DIS, seed).index,
          seed: Math.floor(hash2(seed, hi, hj, NT.salt + 43) * 4294967295) >>> 0,
          heart: true, w, id: 'heart' + siteId(k),
        };
      }
    }
  }
  heartMemo.set(k, out);
  return out;
}

/** Is a Heart Tree within NT.heartClear of this ABSOLUTE point? */
function* nearHeart(x: number, z: number, seed: number, warm: NTWarm | null): Generator<void, boolean, void> {
  const C = NT.heartCell;
  const hi0 = Math.floor(x / C);
  const hj0 = Math.floor(z / C);
  const r2 = NT.heartClear * NT.heartClear;
  for (let dj = -1; dj <= 1; dj++)
    for (let di = -1; di <= 1; di++) {
      heartPos(hi0 + di, hj0 + dj, seed, CB);
      const dx = CB.x - x;
      const dz = CB.z - z;
      if (dx * dx + dz * dz > r2) continue;
      const got = heartMemo.get(cellKey(hi0 + di, hj0 + dj));
      const h = got !== undefined ? got : yield* heartCellCore(hi0 + di, hj0 + dj, seed, warm);
      if (h) return true;
    }
  return false;
}

/** The titan of lattice cell (i, j), or null (memoized). */
export function ntCell(i: number, j: number, seed = CONFIG.game.seed): NTSite | null {
  checkMemo(seed);
  const got = memo.get(cellKey(i, j));
  return got !== undefined ? got : drainNT(ntCellCore(i, j, seed, null));
}

/**
 * `ntCell` as a sliced job (main-thread scans): a cold cell that reaches the highway test warms its corridor region
 * (`warm`, e.g. warmRegionJob) in slices first, so `fetchCorridors` finds every route cached. Memo hits: no yield.
 */
export function* ntCellJob(i: number, j: number, warm: NTWarm, seed = CONFIG.game.seed): Generator<void, NTSite | null, void> {
  checkMemo(seed);
  const got = memo.get(cellKey(i, j));
  return got !== undefined ? got : yield* ntCellCore(i, j, seed, warm);
}

function* ntCellCore(i: number, j: number, seed: number, warm: NTWarm | null): Generator<void, NTSite | null, void> {
  const k = cellKey(i, j);
  const gen = memoGen;
  let out: NTSite | null = null;
  const idx = neonTitanIdx();
  if (idx >= 0 && cand(i, j, seed, CA)) {
    const x = (CC.x = CA.x);
    const z = (CC.z = CA.z);
    CC.p = CA.p;
    if (!blockOther(x, z, seed) && spaced(i, j, seed, CC)) {
      const w = weightOf(sampleBiome(x, z, seed, MIX), idx);
      // ragged forest edge: the giants thin out through the border band
      if (w > 0.45 && hash2(seed, i, j, NT.salt + 4) < sstep(0.45, 0.85, w) && !(yield* nearHeart(x, z, seed, warm))) {
        const S = NT.salt;
        const H = NT.hMin + (NT.hMax - NT.hMin) * hash2(seed, i, j, S + 5);
        const R0 = NT.rK * H;
        const ay = warm ? yield* groundAtJob(x, z, R0, seed, warm) : groundAt(x, z, R0, seed);
        if (gen !== memoGen) return null;
        if (ay === ay) {
          out = {
            key: k, i, j, ax: x, ay, az: z, H, R0,
            yaw: hash2(seed, i, j, S + 6) * Math.PI * 2,
            col: neonDistrictAt(x, z, DIS, seed).index,
            seed: Math.floor(hash2(seed, i, j, S + 7) * 4294967295) >>> 0,
            heart: false, w, id: siteId(k),
          };
        }
      }
    }
  }
  if (gen !== memoGen) return null;
  memo.set(k, out);
  return out;
}

/** The memoized result of cell (i, j) WITHOUT testing it (undefined = not tested yet). */
export function ntCellKnown(i: number, j: number, seed = CONFIG.game.seed): NTSite | null | undefined {
  if (seed !== memoSeed || forceKey() !== memoForce) return undefined;
  return memo.get(cellKey(i, j));
}

/** The memoized Heart Tree of 20 km cell (hi, hj) WITHOUT testing it (undefined = not tested yet). */
export function heartCellKnown(hi: number, hj: number, seed = CONFIG.game.seed): NTSite | null | undefined {
  if (seed !== memoSeed || forceKey() !== memoForce) return undefined;
  return heartMemo.get(cellKey(hi, hj));
}

/** Pure candidate test (no terrain): could cell (i, j) hold a titan? Cheap pre-filter for scans. */
export function ntCandidate(i: number, j: number, seed = CONFIG.game.seed): boolean {
  return cand(i, j, seed, CA);
}

// ─────────────────────────────── layout ───────────────────────────────

/** One canopy tier (a parasol of petals): y = hub height above the base, r = outer radius, rIn = trunk radius there. */
export interface NTTier {
  y: number;
  r: number;
  rIn: number;
  /** Petal count (24–40). */
  n: number;
  /** Droop (tan of the petal's fall per metre outward). */
  droop: number;
  /** Petal fan rotation (rad). */
  rot: number;
}
/** Root arch in the tree frame: leaves the trunk at height y0 toward azimuth a, peaks `apex` m up, lands d m out. */
export interface NTRoot {
  a: number;
  y0: number;
  apex: number;
  d: number;
  w: number;
}
/** Light-vine hanging from tier t at azimuth a, radial distance rr. */
export interface NTVine {
  t: number;
  a: number;
  rr: number;
  len: number;
  ph: number;
}
/** Seed pod hanging under tier t (cluster = one "branch": pods chain-pop along it). */
export interface NTPod {
  t: number;
  a: number;
  rr: number;
  s: number;
  hang: number;
  cl: number;
}
export interface NTShroom {
  a: number;
  d: number;
  s: number;
  tilt: number;
  ta: number;
}
export interface NTLayout {
  tiers: NTTier[];
  roots: NTRoot[];
  vines: NTVine[];
  pods: NTPod[];
  shrooms: NTShroom[];
  /** Pod clusters: tier, azimuth (rad) of each branch. */
  clusters: { t: number; a: number }[];
}

/** mulberry32 */
function prng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Petal surface height below the hub at radial distance rr (the shaders use the same profile). */
export function petalDrop(t: NTTier, rr: number): number {
  const span = Math.max(1, t.r - t.rIn);
  const u = Math.max(0, Math.min(1, (rr - t.rIn) / span));
  return t.droop * (rr - t.rIn) * (0.5 + 0.5 * u);
}

/** Tier count / heights / radii only (LOD1 + impostors need no more). */
export function ntTiers(s: NTSite): NTTier[] {
  const rnd = prng(s.seed ^ 0x5eed);
  const H = s.H;
  const n = s.heart ? 6 : 3 + Math.floor(rnd() * 4);
  const tiers: NTTier[] = [];
  for (let k = 0; k < n; k++) {
    const f = n > 1 ? k / (n - 1) : 1;
    let y = H * (0.55 + 0.44 * f) + (k > 0 && k < n - 1 ? (rnd() - 0.5) * 0.04 * H : 0);
    if (k === n - 1) y = H * 0.985;
    const base = s.heart ? H * (0.25 - 0.12 * f) : H * (0.3 - 0.14 * f);
    const r = s.heart ? Math.min(760, Math.max(300, base * (0.92 + 0.16 * rnd()))) : Math.min(600, Math.max(250, base * (0.9 + 0.2 * rnd())));
    tiers.push({
      y, r, rIn: trunkRadius(s.R0, H, y) * 0.92,
      n: 24 + Math.floor(rnd() * 17),
      droop: 0.06 + 0.12 * rnd(),
      rot: rnd() * Math.PI * 2,
    });
  }
  return tiers;
}

/** The whole layout of a titan (pure from its site; vines × vineMul on phones). */
export function ntLayout(s: NTSite, vineMul = 1): NTLayout {
  const tiers = ntTiers(s);
  const rnd = prng(s.seed ^ 0x9e3779b9);
  const H = s.H;
  const R0 = s.R0;
  // roots: 6–10 arches around the base
  const roots: NTRoot[] = [];
  const nr = s.heart ? 10 : 6 + Math.floor(rnd() * 5);
  for (let k = 0; k < nr; k++) {
    const apex = s.heart ? 160 + rnd() * 80 : 100 + rnd() * 100;
    roots.push({
      a: (k / nr) * Math.PI * 2 + (rnd() - 0.5) * 0.45,
      y0: apex * (0.55 + 0.3 * rnd()),
      apex,
      d: R0 + (s.heart ? 260 : 150) + rnd() * 180,
      w: R0 * (0.2 + 0.1 * rnd()),
    });
  }
  // vines: 40–80, by tier circumference, from the outer half of the petals
  const vines: NTVine[] = [];
  const nv = Math.round((s.heart ? 80 : 40 + Math.floor(rnd() * 41)) * vineMul);
  let circ = 0;
  for (const t of tiers) circ += t.r;
  for (let k = 0; k < nv; k++) {
    let pick = rnd() * circ;
    let ti = 0;
    for (; ti < tiers.length - 1; ti++) {
      pick -= tiers[ti].r;
      if (pick <= 0) break;
    }
    const t = tiers[ti];
    vines.push({ t: ti, a: rnd() * Math.PI * 2, rr: t.rIn + (t.r - t.rIn) * (0.5 + 0.47 * rnd()), len: 100 + 300 * rnd() * rnd() + (ti === 0 ? 0 : 60 * rnd()), ph: rnd() * 6.283 });
  }
  // pods: 3–6 per branch along a radial line under a tier, 2–5 branches (12–30 pods)
  const pods: NTPod[] = [];
  const clusters: { t: number; a: number }[] = [];
  const target = 12 + Math.floor(rnd() * 15);
  let guard = 0;
  while (pods.length < target && guard++ < 12) {
    const ti = Math.floor(rnd() * Math.max(1, tiers.length - 1));
    const t = tiers[ti];
    const a = rnd() * Math.PI * 2;
    const cl = clusters.length;
    clusters.push({ t: ti, a });
    // 4–6 pods per branch: shooting one sets off a chain of ≥ 4
    const m = Math.max(Math.min(target - pods.length, 4 + Math.floor(rnd() * 3)), 4);
    let rr = t.rIn + (t.r - t.rIn) * (0.22 + 0.2 * rnd());
    for (let q = 0; q < m && pods.length < 30; q++) {
      const sz = 10 + rnd() * 20;
      pods.push({ t: ti, a: a + (rnd() - 0.5) * 0.04, rr, s: sz, hang: 8 + rnd() * 14 + sz, cl });
      rr += 22 + sz * 0.6 + rnd() * 8; // ≤ 40 m apart: the whole branch goes off in a chain
      if (rr > t.r * 0.92) break;
    }
  }
  // mushrooms at the foot (between the roots)
  const shrooms: NTShroom[] = [];
  const ns = s.heart ? 12 : 5 + Math.floor(rnd() * 8);
  for (let k = 0; k < ns; k++) {
    shrooms.push({ a: rnd() * Math.PI * 2, d: R0 + 30 + rnd() * 190, s: 30 + rnd() * 30, tilt: (rnd() - 0.5) * 0.3, ta: rnd() * Math.PI * 2 });
  }
  return { tiers, roots, vines, pods, shrooms, clusters };
}
