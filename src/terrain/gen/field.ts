import { CONFIG } from '../../config';
import { BIOMES, biomeIndexOf, ringBiomes } from '../biomes/registry';
import { homeSeaD, newSeaInfo, seaSigned, setSeasHook } from './geo';
import { hash2, noiseFor, sstep } from './noise';
import { setSaltHook } from './saltflats';
import { len2 } from '../../core/math';

/**
 * W02 · Weirdness rings: which biome is where. PURE + worker-safe, ABSOLUTE coordinates, allocation-free.
 *
 *  - Rings by warped distance from the world centre (0,0) = Coastline:
 *      rw = r + clamp(warp·r, warpMin, warpMax) · fbm(x/warpScale + 5.1, z/warpScale − 2.7, 2)
 *    radii [40, 120, 300, 700] km (×10 since 2026-12-16) → ring 0 realistic · 1 dramatic · 2 uncanny · 3 fantasy · 4 absurd (endless), blended
 *    over a band of `widths[k]` around each radius.
 *  - Inside a ring: a jittered square grid of Voronoi sites (cell C per ring). Each site picks a biome of its ring
 *    with probability ∝ weight · exp(κ·cos(bearing − home)) (homes rotated per ring by a seeded ±15°); 3 % of the
 *    sites of rings 0–3 draw from the NEXT ring's table instead ("weirdness bleed": a lone titan tree beyond the
 *    farmland). Ring 0's centre: B01 (the city disc) inside rw < 12 km, blending into the Voronoi by 16 km.
 *  - Borders: the sample point is warped (0.18·C) before the lookup (organic edges); every biome X near the nearest
 *    one A gets the weight g = f/(2 − f), f = 1 − sstep(0, Bw, dX − dA), Bw = clamp(max(siteBlend, 0.6·(reliefA +
 *    reliefX)), ≤ 0.5·C) — two biomes give exactly t = 0.5·f (wide-relief neighbours blend over kilometres). Ring
 *    bands combine both rings' weights. The top two are kept, minus the third's weight, so the mix stays continuous
 *    where a third biome takes over.
 *  - `margin` = metres around the point guaranteed to be pure `a` (Lipschitz bounds of the distance field and the
 *    warped radius): `biomeFieldForRect` uses it so tile/chunk/scatter builders skip per-sample work.
 */

export interface BiomeMix {
  /** Dominant biome (index into BIOMES), weight 1 − t − u. */
  a: number;
  /** Second biome (= a when none), weight t (0..0.5). */
  b: number;
  /** Weight of b. */
  t: number;
  /** Third biome (= b when none), weight u (≤ t): three biomes meet near Voronoi corners and in ring bands. */
  c: number;
  /** Weight of c. */
  u: number;
  /** Dominant ring 0–4 (by the warped radius). */
  ring: number;
  /** Inside a ring border band: weight of the outer ring (0 elsewhere). */
  ringT: number;
  /** Metres of guaranteed uniformity around the point (≤ 0: blended here). */
  margin: number;
}

export function newBiomeMix(): BiomeMix {
  return { a: 0, b: 0, t: 0, c: 0, u: 0, ring: 0, ringT: 0, margin: 0 };
}

/** Weight of biome `idx` in a mix (0 when absent). */
export function weightOf(m: BiomeMix, idx: number): number {
  let w = 0;
  if (m.a === idx) w += 1 - m.t - m.u;
  if (m.b === idx && m.t > 0) w += m.t;
  if (m.c === idx && m.u > 0) w += m.u;
  return w;
}

/** Counters of this thread (workers keep their own). */
export const FIELD_STATS = { samples: 0, rects: 0, uniform: 0, uniformRate: 1, siteMisses: 0 };

// ── Lipschitz bounds (fast path). G_FBM = max |∇ fbm(·, 2 octaves)| per noise unit: 8.54 measured on this Noise2
// over 2M points (fieldbench `lip`), + a margin. A uniform claim must be exact: W03 renders such tiles as one biome.
const G_FBM = 8.8;
/** Max |Hessian| of the same fbm per noise unit² (92.6 measured): bounds the gradient near a point by the local one. */
const H_FBM = 110;
/** Radii above this are not needed (tiles ≤ 4 km) and would leave the amplitude bound below. */
const RHO_MAX = 5000;

// Per-sample state of the ring-warp bound (set by sampleBiome before the rings are added).
let sGR = 0; // |∇fbm| of the ring warp at the point (per noise unit)
let sAmpU = 0; // warp amplitude bound within RHO_MAX of the point
let sR = 0; // plain radius of the point
let sGT = 0; // Halcyon discount: tangential |∂rwBase/∂θ| bound around the point's bearing (m/rad)
let sKR = 1; // Halcyon premium: radial |∂rwBase/∂r| bound around the point's bearing (1 without a premium)
// the same two bounds over ALL bearings (a disc of radius ρ > r/2 spans more than the ±30° window)
let gtAll = 0;
let krAll = 1;
/** Largest Halcyon premium (m, ≥ 0): rwBase ≤ r + premAll everywhere (bounds the warp amplitude near a point). */
let premAll = 0;

/**
 * Guaranteed radius (m) inside which the warped radius moves less than `edge` (rw units): the best of three
 * rigorous routes — global Lipschitz, local gradient + Hessian (tight for small tiles), and the plain displacement
 * bound |amp·fbm| ≤ amp (tight for big ones). ≤ 0 when edge ≤ 0.
 */
function ringRho(edge: number): number {
  if (!(edge > 0)) return edge;
  const R = CONFIG.terrain.rings;
  const S = R.warpScale;
  const w = R.warp;
  // Δ(ρ) = max change of rw within ρ: the min of three valid bounds, increasing in ρ → bisection for Δ(ρ) < edge
  let lo = 0;
  let hi = RHO_MAX;
  if (rwMove(hi, S, w) < edge) return RHO_MAX;
  for (let i = 0; i < 16; i++) {
    const mid = 0.5 * (lo + hi);
    if (rwMove(mid, S, w) < edge) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Upper bound of |rw(p') − rw(p)| for |p' − p| ≤ ρ (see ringRho). */
function rwMove(rho: number, S: number, w: number): number {
  // base slope: radial ≤ kR (1, or 1 + premium / crossing over a Halcyon crossing), tangential ≤ gT / r' (r' ≥ r − ρ)
  const rMin = sR - rho > 800 ? sR - rho : 800;
  const wide = rho > 0.5 * sR;
  const lb = (wide ? krAll : sKR) + (wide ? gtAll : sGT) / rMin;
  const lip = lb * (1 + w);
  const d1 = rho * (lip + (sAmpU * G_FBM) / S);
  const d2 = rho * (lip + (sAmpU * (sGR + (H_FBM * rho) / S)) / S);
  const d3 = rho * lb + 2 * sAmpU;
  return d1 < d2 ? (d1 < d3 ? d1 : d3) : d2 < d3 ? d2 : d3;
}

/**
 * Guaranteed radius (m) inside which no other biome reaches the blend zone, from the Voronoi slack `sv` (warped
 * metres: min over the other biomes of dX − dA − Bw), the site warp amplitude A, wavelength lam and the local
 * |∇fbm| gc of the warp. d(X) − d(A) is 2-Lipschitz in the warped space; |q(p') − q(p)| ≤ ρ + Δwarp(ρ).
 */
function vorRho(sv: number, A: number, lam: number, gc: number): number {
  if (!(sv > 0)) return sv;
  let best = sv / (2 * (1 + (Math.SQRT2 * A * G_FBM) / lam));
  const al = (Math.SQRT2 * A * gc) / lam;
  const be = (Math.SQRT2 * A * H_FBM) / (lam * lam);
  const rl = (-(1 + al) + Math.sqrt((1 + al) * (1 + al) + 2 * be * sv)) / (2 * be);
  if (rl > best) best = rl;
  const rd = sv / 2 - 2 * Math.SQRT2 * A;
  if (rd > best) best = rd;
  return best < RHO_MAX ? best : RHO_MAX;
}

// ─────────────────────────────── ring tables ───────────────────────────────

interface RingTable {
  /** Biome indices that sites of this ring can pick (centre biomes excluded). */
  bi: Int16Array;
  cos: Float64Array;
  sin: Float64Array;
  w: Float64Array;
  kappa: number;
}

let tables: RingTable[] = [];
let tableSeed = NaN;
let tableSig = '';
let centreIdx = -1;
const span = new Float64Array(256); // relief span per biome

function buildTables(seed: number): void {
  const R = CONFIG.terrain.rings;
  tables = [];
  centreIdx = -1;
  for (let i = 0; i < BIOMES.length; i++) {
    const d = BIOMES[i];
    span[i] = Math.max(0, d.relief.max - d.relief.min);
    if (d.centre && centreIdx < 0) centreIdx = i;
  }
  const raw: { list: number[] }[] = [];
  for (let k = 0; k <= 4; k++) {
    const list: number[] = [];
    for (const d of ringBiomes(k)) {
      if (d.centre || !(d.weight > 0)) continue;
      list.push(BIOMES.indexOf(d));
    }
    raw.push({ list });
  }
  for (let k = 0; k <= 4; k++) {
    // an empty ring borrows the nearest non-empty one (registry warned)
    let src = k;
    for (let s = 1; !raw[src].list.length && s <= 4; s++) src = raw[k - s]?.list.length ? k - s : raw[k + s]?.list.length ? k + s : k;
    const list = raw[src].list;
    const rot = ((R.rotateDeg * (2 * hash2(seed, k, 0, 1999) - 1)) * Math.PI) / 180;
    const n = list.length;
    const T: RingTable = { bi: new Int16Array(n), cos: new Float64Array(n), sin: new Float64Array(n), w: new Float64Array(n), kappa: R.kappa[k] ?? 2.5 };
    for (let j = 0; j < n; j++) {
      const d = BIOMES[list[j]];
      const th = (d.homeBearingDeg * Math.PI) / 180 + rot;
      T.bi[j] = list[j];
      T.cos[j] = Math.cos(th);
      T.sin[j] = Math.sin(th);
      T.w[j] = d.weight;
    }
    tables.push(T);
  }
  tableSeed = seed;
}

/** Config signature: a live-tuned ring/cell/weight value invalidates the tables + the site cache. */
function sig(): string {
  const R = CONFIG.terrain.rings;
  return `${R.cell.join()}|${R.kappa.join()}|${R.rotateDeg}|${R.outliers}`;
}

function ensure(seed: number): void {
  if (!(seed === tableSeed && tables.length)) {
    const s = sig();
    buildTables(seed);
    clearSites();
    tableSig = s;
    homesSeed = NaN;
  }
  // W02-b: every pickable biome gets a site (built once per seed / config, never while a biome is forced)
  if (homesSeed !== seed && forced() < 0) buildHomes(seed);
}

/** Drop every cache (seed change, live config edits). */
export function resetField(): void {
  tableSeed = NaN;
  hSeed = NaN;
  tableSig = '';
  forcedKey = '\u0000';
  homesSeed = NaN;
  homeForce.clear();
  clearSites();
}

// ─────────────────────────────── W02-b · every biome has a home ───────────────────────────────
// The ring lattices pick each site's biome at random (bearing-weighted): ring 1 has ~18 sites for 7 biomes since the
// ×10 rings, so a seed can leave a biome out entirely (seed 1337: B06 jungle had no site, `biome go jungle` failed and
// the whole biome was unreachable). A pickable biome that lands nowhere (findBiome's own test: its own lattice + the
// inner ring's outliers, dominant at / near a site, on land) gets a HOME SITE: the site of the ring-k cell under its
// home bearing at the ring's middle warped radius (the next cells out / in when that one doesn't land). Only missing
// biomes move; everything else stays byte-identical. Deterministic per seed + config (every worker builds the same).

let homesSeed = NaN;
const homeForce = new Map<number, number>();
const HOME_MIX: BiomeMix = { a: 0, b: 0, t: 0, c: 0, u: 0, ring: 0, ringT: 0, margin: 0 };

function siteKey(k: number, i: number, j: number): number {
  return (k * 1048576 + (i + 524288)) * 1048576 + (j + 524288);
}

/** findBiome's landing test for a site slot of biome idx (lattice k): dominant near its centre and on land. */
function siteLands(slot: number, idx: number, k: number, seed: number): boolean {
  const x0 = cX[slot];
  const z0 = cZ[slot];
  const r = Math.sqrt(x0 * x0 + z0 * z0) || 1;
  const C = CONFIG.terrain.rings.cell[k];
  for (let v = 0; v < 3; v++) {
    const f = v === 0 ? 0 : v === 1 ? 0.18 : -0.18;
    const x = x0 - (x0 / r) * C * f;
    const z = z0 - (z0 / r) * C * f;
    const m = sampleBiome(x, z, seed, HOME_MIX);
    if (m.a !== idx || m.t > 0.35) continue;
    if (seaSigned(x, z, seed, HOME_SEA).c < 200) continue;
    return true;
  }
  return false;
}
const HOME_SEA = newSeaInfo();

/** Does biome idx (ring k) land on any site of lattice k or the inner ring's outliers within the search reach? */
function landsSomewhere(idx: number, k: number, seed: number): boolean {
  const R = CONFIG.terrain.rings;
  const maxD = biomeSearchKm() * 1000;
  const lattices = k > 0 ? [k, k - 1] : [0];
  for (const L of lattices) {
    const C = R.cell[L];
    const rOut = L === 4 ? maxD : Math.min(maxD, R.radii[L] + R.widths[L] / 2 + R.warpMax + maxDiscount(seed));
    const n = Math.ceil(rOut / C) + 1;
    for (let i = -n; i <= n; i++) {
      for (let j = -n; j <= n; j++) {
        const s = site(L, i, j, seed);
        if (cB[s] !== idx) continue;
        if (cX[s] * cX[s] + cZ[s] * cZ[s] > rOut * rOut) continue;
        if (siteLands(site(L, i, j, seed), idx, L, seed)) return true;
      }
    }
  }
  return false;
}

/** Force biome idx onto the site under its home bearing (ring k); the first candidate cell that lands wins. */
function placeHome(idx: number, k: number, seed: number): void {
  const R = CONFIG.terrain.rings;
  const d = BIOMES[idx];
  const rot = ((R.rotateDeg * (2 * hash2(seed, k, 0, 1999) - 1)) * Math.PI) / 180;
  const th = (d.homeBearingDeg * Math.PI) / 180 + rot;
  const lo = k === 0 ? 0 : R.radii[k - 1];
  const hi = k === 4 ? R.radii[3] + 2 * R.cell[4] : R.radii[k];
  const C = R.cell[k];
  let first = -1;
  for (const f of [0, 0.35, -0.35, 0.7, -0.7, 1.05]) {
    const target = 0.5 * (lo + hi) + f * C;
    if (target <= lo * 0.5) continue;
    const rho = radiusAlong(th, target, seed);
    const i = Math.floor((Math.sin(th) * rho) / C);
    const j = Math.floor((-Math.cos(th) * rho) / C);
    const key = siteKey(k, i, j);
    if (homeForce.has(key)) continue;
    // the biome this cell shows today: it must still land somewhere else once the home takes its site
    const nb = cB[site(k, i, j, seed)];
    homeForce.set(key, idx);
    clearSites();
    if (siteLands(site(k, i, j, seed), idx, k, seed) && (nb === idx || landsSomewhere(nb, BIOMES[nb].ring, seed))) return;
    homeForce.delete(key);
    clearSites();
    if (first < 0) first = key;
  }
  // nothing lands cleanly: a site anyway (better than none)
  if (first >= 0) homeForce.set(first, idx);
  clearSites();
}

function buildHomes(seed: number): void {
  homesSeed = seed; // re-entrant ensure() calls (sampleBiome below) skip
  homeForce.clear();
  clearSites();
  // one pass over every lattice: which biomes land somewhere today (own lattice + the inner ring's outliers)
  const R = CONFIG.terrain.rings;
  const maxD = biomeSearchKm() * 1000;
  const landed = new Uint8Array(BIOMES.length);
  for (let L = 0; L <= 4; L++) {
    const C = R.cell[L];
    const rOut = L === 4 ? maxD : Math.min(maxD, R.radii[L] + R.widths[L] / 2 + R.warpMax + maxDiscount(seed));
    const n = Math.ceil(rOut / C) + 1;
    for (let i = -n; i <= n; i++) {
      for (let j = -n; j <= n; j++) {
        const s = site(L, i, j, seed);
        const b = cB[s];
        if (landed[b]) continue;
        const rb = BIOMES[b]?.ring ?? -1;
        if (rb !== L && rb !== L + 1) continue;
        if (cX[s] * cX[s] + cZ[s] * cZ[s] > rOut * rOut) continue;
        if (siteLands(s, b, L, seed)) landed[b] = 1;
      }
    }
  }
  for (let k = 0; k <= 4; k++) {
    const T = tables[k];
    if (!T) continue;
    for (let b = 0; b < T.bi.length; b++) {
      const idx = T.bi[b];
      if (BIOMES[idx].ring !== k || landed[idx]) continue; // a borrowed table (an empty ring), or present
      placeHome(idx, k, seed);
      landed[idx] = 1;
    }
  }
  clearSites();
}

/** W02-b: the forced home sites (debug / commands): [biome key, ring, cell i, cell j]. */
export function homeSites(): { key: string; ring: number; i: number; j: number }[] {
  const out: { key: string; ring: number; i: number; j: number }[] = [];
  for (const [key, idx] of homeForce) {
    const k = Math.floor(key / (1048576 * 1048576));
    const rest = key - k * 1048576 * 1048576;
    const i = Math.floor(rest / 1048576) - 524288;
    const j = (rest % 1048576) - 524288;
    out.push({ key: BIOMES[idx].key, ring: k, i, j });
  }
  return out;
}

// ─────────────────────────────── site cache (direct-mapped, allocation-free) ───────────────────────────────

const SLOT_BITS = 14;
const SLOTS = 1 << SLOT_BITS;
const cKey = new Float64Array(SLOTS).fill(-1);
const cX = new Float64Array(SLOTS);
const cZ = new Float64Array(SLOTS);
const cB = new Int16Array(SLOTS);

function clearSites(): void {
  cKey.fill(-1);
}

/** Fills the cache slot of ring k's site (i, j) and returns the slot. */
function site(k: number, i: number, j: number, seed: number): number {
  const key = (k * 1048576 + (i + 524288)) * 1048576 + (j + 524288);
  const slot = (Math.imul(i, 0x9e3779b1) ^ Math.imul(j, 0x85ebca6b) ^ Math.imul(k + 7, 0xc2b2ae35)) >>> (32 - SLOT_BITS);
  if (cKey[slot] === key) return slot;
  FIELD_STATS.siteMisses++;
  const R = CONFIG.terrain.rings;
  const C = R.cell[k];
  const salt = 1000 + 10 * k;
  const x = (i + 0.15 + 0.7 * hash2(seed, i, j, salt)) * C;
  const z = (j + 0.15 + 0.7 * hash2(seed, i, j, salt + 1)) * C;
  // weirdness bleed: rings 0–3 borrow a biome from the next ring
  const tk = k < 4 && hash2(seed, i, j, salt + 3) < R.outliers ? k + 1 : k;
  const T = tables[tk];
  const r = Math.sqrt(x * x + z * z);
  // bearing θ: 0 = north (−Z), 90° = east (+X) → sinθ = x/r, cosθ = −z/r
  const sn = r > 1 ? x / r : 0;
  const cs = r > 1 ? -z / r : 1;
  let sum = 0;
  const n = T.bi.length;
  for (let b = 0; b < n; b++) sum += T.w[b] * Math.exp(T.kappa * (cs * T.cos[b] + sn * T.sin[b]));
  let u = hash2(seed, i, j, salt + 2) * sum;
  let pick = n ? T.bi[n - 1] : 0;
  for (let b = 0; b < n; b++) {
    u -= T.w[b] * Math.exp(T.kappa * (cs * T.cos[b] + sn * T.sin[b]));
    if (u < 0) {
      pick = T.bi[b];
      break;
    }
  }
  // W02-b: a missing biome's home site
  if (homeForce.size) {
    const h = homeForce.get(key);
    if (h !== undefined) pick = h;
  }
  cKey[slot] = key;
  cX[slot] = x;
  cZ[slot] = z;
  cB[slot] = pick;
  return slot;
}

/** Ring k's site (i, j): ABSOLUTE centre + biome (allocation-free: fills `out`). */
export function siteOf(k: number, i: number, j: number, seed = CONFIG.game.seed, out: { x: number; z: number; biome: number } = SITE): { x: number; z: number; biome: number } {
  ensure(seed);
  const s = site(k, i, j, seed);
  out.x = cX[s];
  out.z = cZ[s];
  out.biome = cB[s];
  return out;
}
const SITE = { x: 0, z: 0, biome: 0 };

// ─────────────────────────────── rings ───────────────────────────────

// ─────────────────────────────── the Halcyon discount / premium ───────────────────────────────
// W01's home sea fills the south and west of ring 0. The dramatic ring begins on its far shores (B06: "south of the
// Halcyon Sea a green ocean begins"; B09: "west, beyond the Halcyon Sea, the ground turns black"). Per 2° bearing bin
// b: S1 = far-shore distance (last sea→land exit of the Halcyon basin along the ray), D = S1 − T (T = just inside
// ring 1), smoothed; rwBase(bin, r) = r − D·clamp((r − S0)/(S1 − S0), 0, 1), linearly interpolated between the two
// bin rays (so the tangential slope is exactly bounded per bin pair). D > 0 (rings smaller than the sea): a discount,
// crossing barely counts. D < 0 (since the ×10 rings: ring 1 at 40 km, the far shore at ~20 km): a PREMIUM, crossing
// counts extra (radial slope 1 − D/(S1 − S0) ≤ 1 + PREMIUM_MAX, bounded per bin for the uniform fast path).
const HB = 180;
const HS0 = 400;
/** Premium cap: ≤ this × (S1 − S0), i.e. the warped radius grows at most 3.5× as fast as the plain one over the sea. */
const PREMIUM_MAX = 2.5;
const hD = new Float64Array(HB);
const hS1 = new Float64Array(HB).fill(1e9);
const hG = new Float64Array(HB);
const hK = new Float64Array(HB).fill(1);
let hSeed = NaN;

function smoothCirc(a: Float64Array, half: number, passes: number): void {
  const n = a.length;
  const tmp = new Float64Array(n);
  for (let p = 0; p < passes; p++) {
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let k = -half; k <= half; k++) sum += a[(i + k + n) % n];
      tmp[i] = sum / (2 * half + 1);
    }
    a.set(tmp);
  }
}

function binBase(b: number, r: number): number {
  const D = hD[b];
  if (D === 0) return r;
  let u = (r - HS0) / (hS1[b] - HS0);
  u = u < 0 ? 0 : u > 1 ? 1 : u;
  return r - D * u;
}

function buildHalcyon(seed: number): void {
  hSeed = seed;
  const R = CONFIG.terrain.rings;
  hD.fill(0);
  hS1.fill(1e9);
  hG.fill(0);
  hK.fill(1);
  gtAll = 0;
  krAll = 1;
  premAll = 0;
  if (!R.halcyon) return;
  const T = R.radii[0] + R.widths[0] / 2 + R.farShore;
  const raw = new Float64Array(HB);
  const s1 = new Float64Array(HB).fill(NaN);
  for (let b = 0; b < HB; b++) {
    const th = (b / HB) * Math.PI * 2;
    const sx = Math.sin(th);
    const sz = -Math.cos(th);
    let prev = false;
    let end = NaN;
    for (let d = 200; d <= 46000; d += 400) {
      const sea = homeSeaD(sx * d, sz * d, seed) < 0;
      if (!sea && prev) end = d;
      prev = sea;
    }
    if (end === end) {
      s1[b] = end;
      // > 0: discount (the far shore lies beyond ring 1's start), < 0: premium (ring 1 starts farther out)
      raw[b] = end - T;
    }
  }
  // bearings without a crossing borrow the nearest crossing's shape (their discount smooths to 0)
  for (let b = 0; b < HB; b++) {
    if (s1[b] === s1[b]) continue;
    let v = 20000;
    for (let k = 1; k < HB / 2; k++) {
      const x = s1[(b + k) % HB];
      const y = s1[(b - k + HB) % HB];
      if (x === x) {
        v = x;
        break;
      }
      if (y === y) {
        v = y;
        break;
      }
    }
    s1[b] = v;
  }
  smoothCirc(raw, R.halcyonSmooth, 3);
  smoothCirc(s1, R.halcyonSmooth, 3);
  for (let b = 0; b < HB; b++) {
    const S1 = Math.max(s1[b], HS0 + 1000);
    hS1[b] = S1;
    hD[b] = Math.max(-PREMIUM_MAX * (S1 - HS0), Math.min(raw[b], 0.85 * (S1 - HS0)));
  }
  // radial slope bound of rwBase between two bin rays (linear in θ → the larger of the two), window ±30° like hG
  const kr = new Float64Array(HB);
  for (let b = 0; b < HB; b++) {
    const c = (b + 1) % HB;
    kr[b] = Math.max(1 - hD[b] / (hS1[b] - HS0), 1 - hD[c] / (hS1[c] - HS0), 1);
  }
  for (let b = 0; b < HB; b++) {
    let m = 1;
    for (let j = -15; j <= 15; j++) m = Math.max(m, kr[(b + j + HB) % HB]);
    hK[b] = m * 1.02;
  }
  // tangential slope bound: rwBase is linear in θ between two bin rays and piecewise linear in r (kinks at S0, S1)
  const g = new Float64Array(HB);
  const dth = (Math.PI * 2) / HB;
  for (let b = 0; b < HB; b++) {
    const c = (b + 1) % HB;
    let m = 0;
    for (const r of [HS0, hS1[b], hS1[c], 1e7]) {
      const v = Math.abs(binBase(c, r) - binBase(b, r)) / dth;
      if (v > m) m = v;
    }
    g[b] = m;
  }
  // window ±30° (a ≤ 5 km disc at ≥ 10 km spans less)
  for (let b = 0; b < HB; b++) {
    let m = 0;
    for (let k = -15; k <= 15; k++) m = Math.max(m, g[(b + k + HB) % HB]);
    hG[b] = m * 1.02;
  }
  gtAll = 0;
  krAll = 1;
  premAll = 0;
  for (let b = 0; b < HB; b++) {
    if (hG[b] > gtAll) gtAll = hG[b];
    if (hK[b] > krAll) krAll = hK[b];
    if (-hD[b] > premAll) premAll = -hD[b];
  }
}

/** Ring radius before the noise warp at an ABSOLUTE point: plain distance minus the Halcyon discount. Sets sGT. */
function rwBase(ax: number, az: number, r: number, seed: number): number {
  if (seed !== hSeed) buildHalcyon(seed);
  let th = Math.atan2(ax, -az);
  if (th < 0) th += Math.PI * 2;
  const f = (th / (Math.PI * 2)) * HB;
  let i0 = Math.floor(f);
  const t = f - i0;
  i0 = i0 >= HB ? i0 - HB : i0;
  const i1 = i0 + 1 >= HB ? 0 : i0 + 1;
  sGT = hG[i0] > hG[i1] ? hG[i0] : hG[i1];
  sKR = hK[i0] > hK[i1] ? hK[i0] : hK[i1];
  const a = binBase(i0, r);
  return a + (binBase(i1, r) - a) * t;
}

/** Largest Halcyon discount of any bearing (m, ≥ 0). */
function maxDiscount(seed: number): number {
  if (seed !== hSeed) buildHalcyon(seed);
  let m = 0;
  for (let b = 0; b < HB; b++) if (hD[b] > m) m = hD[b];
  return m;
}

/** Largest Halcyon premium of any bearing (m, ≥ 0): ring k can start this much closer behind the home sea. */
function maxPremium(seed: number): number {
  if (seed !== hSeed) buildHalcyon(seed);
  let m = 0;
  for (let b = 0; b < HB; b++) if (-hD[b] > m) m = -hD[b];
  return m;
}

/**
 * Search reach (km) of `findBiome` that covers every ring from anywhere inside the absurd ring's first band (the
 * rings are huge since the ×10: ring 4 starts ~700 km out). Use it instead of a fixed number of km.
 */
export function biomeSearchKm(): number {
  const R = CONFIG.terrain.rings;
  return Math.round((2 * (R.radii[3] + R.widths[3]) + R.warpMax + 2 * R.cell[4]) / 1000);
}

/** Debug: the merged candidates of the last sampleBiome (biome index, weight). */
export function lastCandidates(): { b: number; w: number }[] {
  const out: { b: number; w: number }[] = [];
  for (let i = 0; i < nCand; i++) out.push({ b: candB[i], w: candW[i] });
  return out;
}

/** Halcyon discount along a bearing (m; < 0 = a premium) — 0 where the ring distance is the plain distance. */
export function halcyonDiscount(bearingDeg: number, seed = CONFIG.game.seed): number {
  if (seed !== hSeed) buildHalcyon(seed);
  const b = Math.round((((bearingDeg % 360) + 360) % 360) / 2) % HB;
  return hD[b];
}

/** Warped ring radius (m) at an ABSOLUTE point. */
export function warpedRadius(ax: number, az: number, seed = CONFIG.game.seed): number {
  const R = CONFIG.terrain.rings;
  const r = Math.sqrt(ax * ax + az * az);
  const rb = rwBase(ax, az, r, seed);
  let amp = R.warp * rb;
  amp = amp < R.warpMin ? R.warpMin : amp > R.warpMax ? R.warpMax : amp;
  return rb + amp * noiseFor(seed).fbm(ax / R.warpScale + 5.1, az / R.warpScale - 2.7, 2);
}

/** Ring of a warped radius (0–4): the dominant one (band midpoints = the radii). */
export function ringOfRadius(rw: number): number {
  const radii = CONFIG.terrain.rings.radii;
  let k = 0;
  while (k < 4 && rw >= radii[k]) k++;
  return k;
}

/** Dominant ring 0–4 at an ABSOLUTE point (O01, O02, S01). */
export function ringAt(ax: number, az: number, seed = CONFIG.game.seed): number {
  return ringOfRadius(warpedRadius(ax, az, seed));
}

/**
 * Plain radius (m) along the bearing θ (rad, 0 = north = −Z, π/2 = east = +X) where the warped radius equals
 * `target` (bisection: |amp·fbm| ≤ warpMax brackets the root). Point = (sin θ·ρ, −cos θ·ρ).
 */
export function radiusAlong(theta: number, target: number, seed = CONFIG.game.seed): number {
  const R = CONFIG.terrain.rings;
  const sx = Math.sin(theta);
  const sz = -Math.cos(theta);
  let lo = 0;
  // rwBase ≥ r − max(D(θ), 0): beyond target + D + warp the warped radius is past the target (a premium only helps)
  let hi = target + R.warpMax + 1 + Math.max(0, halcyonDiscount((theta * 180) / Math.PI, seed)) + 2000;
  for (let i = 0; i < 20; i++) {
    const mid = 0.5 * (lo + hi);
    if (warpedRadius(sx * mid, sz * mid, seed) < target) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/** Nearest point of ring border k (warped radius = radii[k]) to an ABSOLUTE point: { x, z, dist, bearingDeg }. */
export function nearestBorderPoint(k: number, ax: number, az: number, seed = CONFIG.game.seed): { x: number; z: number; dist: number; bearingDeg: number } {
  const target = CONFIG.terrain.rings.radii[k];
  let best = { x: 0, z: 0, dist: Infinity, th: 0 };
  const probe = (th: number) => {
    const r = radiusAlong(th, target, seed);
    const x = Math.sin(th) * r;
    const z = -Math.cos(th) * r;
    const d = len2(x - ax, z - az);
    if (d < best.dist) best = { x, z, dist: d, th };
  };
  for (let s = 0; s < 180; s++) probe((s / 180) * 2 * Math.PI);
  const t0 = best.th;
  for (let s = -8; s <= 8; s++) probe(t0 + (s / 8) * ((2 * Math.PI) / 180));
  const dx = best.x - ax;
  const dz = best.z - az;
  return { x: best.x, z: best.z, dist: best.dist, bearingDeg: ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360 };
}

// ─────────────────────────────── sampling ───────────────────────────────

// candidates (biome, weight) merged across rings
const candB = new Int16Array(32);
const candW = new Float64Array(32);
let nCand = 0;

function addCand(b: number, w: number): void {
  if (!(w > 0)) return;
  for (let i = 0; i < nCand; i++) {
    if (candB[i] === b) {
      candW[i] += w;
      return;
    }
  }
  if (nCand < 32) {
    candB[nCand] = b;
    candW[nCand++] = w;
  }
}

/** Pure biome of the last ring added (its nearest site / the city disc). */
let lastA = 0;
// per-ring distinct biomes of the 5×5 window
const vB = new Int16Array(32);
const vD = new Float64Array(32);
const vG = new Float64Array(32);

/** Adds ring k's Voronoi weights × `weight` at (ax, az); returns ring k's uniformity margin (m). */
function addVoronoi(k: number, ax: number, az: number, seed: number, weight: number): number {
  const R = CONFIG.terrain.rings;
  const C = R.cell[k];
  const n = noiseFor(seed);
  const lam = R.siteWarpScale * C;
  const A = R.siteWarp * C;
  const qx = ax + A * n.fbmd(ax / lam + 3.7 + 1.3 * k, az / lam - 8.1, 2);
  let gc = n.gx * n.gx + n.gy * n.gy;
  const qz = az + A * n.fbmd(ax / lam - 5.9, az / lam + 2.3 + 1.3 * k, 2);
  const g2 = n.gx * n.gx + n.gy * n.gy;
  gc = Math.sqrt(gc > g2 ? gc : g2);
  const fi = Math.floor(qx / C);
  const fj = Math.floor(qz / C);
  let nb = 0;
  for (let di = -2; di <= 2; di++) {
    for (let dj = -2; dj <= 2; dj++) {
      const s = site(k, fi + di, fj + dj, seed);
      const dx = cX[s] - qx;
      const dz = cZ[s] - qz;
      const d = Math.sqrt(dx * dx + dz * dz);
      const b = cB[s];
      let m = 0;
      while (m < nb && vB[m] !== b) m++;
      if (m === nb) {
        vB[nb] = b;
        vD[nb++] = d;
      } else if (d < vD[m]) vD[m] = d;
    }
  }
  let ia = 0;
  for (let m = 1; m < nb; m++) if (vD[m] < vD[ia]) ia = m;
  const a = vB[ia];
  const d1 = vD[ia];
  const bwCap = R.maxBlendCell * C;
  const base = R.siteBlend[k] ?? 600;
  // symmetric pairwise soft Voronoi: w_X = Π_Y sstep(−Bw_XY, Bw_XY, d_Y − d_X) (continuous everywhere: no weight
  // depends on which biome happens to be nearest; two biomes give t = sstep over the spec's [0, Bw] blend zone)
  let sumW = 0;
  let margin = 1e9;
  for (let m = 0; m < nb; m++) {
    vG[m] = 0;
    const dm = vD[m];
    if (m !== ia) {
      const bwa = blendW(a, vB[m], base, bwCap);
      const mm = dm - d1 - bwa;
      if (mm < margin) margin = mm;
      if (mm >= 0) continue; // out of A's blend range: weight 0
    }
    let w = 1;
    for (let y = 0; y < nb && w > 0; y++) {
      if (y === m) continue;
      const du = vD[y] - dm;
      const bw = blendW(vB[m], vB[y], base, bwCap);
      if (du >= bw) continue;
      w *= du <= -bw ? 0 : sstep(-bw, bw, du);
    }
    vG[m] = w;
    sumW += w;
  }
  // sites outside the window are ≥ dOut away (jitter ∈ [0.15, 0.85]·C): they can't reach the blend zone before this
  const dOut = Math.min(qx - (fi - 2.15) * C, (fi + 3.15) * C - qx, qz - (fj - 2.15) * C, (fj + 3.15) * C - qz);
  const mo = dOut - d1 - bwCap;
  if (mo < margin) margin = mo;
  margin = vorRho(margin, A, lam, gc);
  lastA = a;
  const s = weight / (sumW > 0 ? sumW : 1);
  for (let m = 0; m < nb; m++) if (vG[m] > 0) addCand(vB[m], vG[m] * s);
  if (!(sumW > 0)) addCand(a, weight);
  return margin;
}

/** Blend width between two biomes (m): wide-relief neighbours blend over longer distances. */
function blendW(x: number, y: number, base: number, cap: number): number {
  let bw = CONFIG.terrain.rings.reliefBlend * (span[x] + span[y]);
  if (bw < base) bw = base;
  return bw > cap ? cap : bw;
}

/** Adds ring k (Voronoi, or ring 0's city disc + Voronoi); returns its margin. */
function addRing(k: number, ax: number, az: number, rw: number, seed: number, weight: number): number {
  if (k === 0 && centreIdx >= 0) {
    const disc = CONFIG.terrain.rings.cityDisc;
    if (rw <= disc[0]) {
      lastA = centreIdx;
      addCand(centreIdx, weight);
      return ringRho(disc[0] - rw);
    }
    const tc = sstep(disc[0], disc[1], rw);
    let m = ringRho(rw - disc[1]);
    if (tc < 1) {
      addCand(centreIdx, weight * (1 - tc));
      m = -1;
    }
    const mv = addVoronoi(0, ax, az, seed, weight * tc);
    return mv < m ? mv : m;
  }
  return addVoronoi(k, ax, az, seed, weight);
}

let forcedKey = '\u0000';
let forcedIdx = -1;

function forced(): number {
  const f = CONFIG.terrain.rings.force;
  if (f !== forcedKey) {
    forcedKey = f;
    forcedIdx = f ? biomeIndexOf(f) : -1;
  }
  return forcedIdx;
}

const MIX = newBiomeMix();

/**
 * The biome mix at an ABSOLUTE point (fills and returns `out`; pass your own `out` if you keep it). ~1–2 µs.
 */
export function sampleBiome(ax: number, az: number, seed = CONFIG.game.seed, out: BiomeMix = MIX): BiomeMix {
  FIELD_STATS.samples++;
  const R = CONFIG.terrain.rings;
  const fi = forced();
  if (fi >= 0) {
    out.a = fi;
    out.b = fi;
    out.c = fi;
    out.t = 0;
    out.u = 0;
    out.ring = BIOMES[fi].ring;
    out.ringT = 0;
    out.margin = 1e9;
    return out;
  }
  if (seed !== tableSeed || !tables.length) ensure(seed);
  else if (FIELD_STATS.samples % 4096 === 0 && sig() !== tableSig) {
    tableSeed = NaN; // live config edit (?debug): rebuild on the next call
    ensure(seed);
  }
  const r = Math.sqrt(ax * ax + az * az);
  const rb = rwBase(ax, az, r, seed);
  let amp = R.warp * rb;
  amp = amp < R.warpMin ? R.warpMin : amp > R.warpMax ? R.warpMax : amp;
  const nz = noiseFor(seed);
  const rw = rb + amp * nz.fbmd(ax / R.warpScale + 5.1, az / R.warpScale - 2.7, 2);
  sR = r;
  sGR = Math.sqrt(nz.gx * nz.gx + nz.gy * nz.gy);
  let ampU = R.warp * (r + RHO_MAX + premAll); // rwBase(p') ≤ r(p') + premium
  ampU = ampU < R.warpMin ? R.warpMin : ampU > R.warpMax ? R.warpMax : ampU;
  sAmpU = ampU;
  nCand = 0;
  const radii = R.radii;
  const widths = R.widths;
  const k = ringOfRadius(rw);
  // border band of the nearest border (bands never overlap)
  let band = -1;
  if (k > 0 && rw - radii[k - 1] < widths[k - 1] / 2) band = k - 1;
  else if (k < 4 && radii[k] - rw < widths[k] / 2) band = k;
  let margin: number;
  if (band >= 0) {
    const h = widths[band] / 2;
    const tr = sstep(radii[band] - h, radii[band] + h, rw);
    const m0 = addRing(band, ax, az, rw, seed, 1 - tr);
    const a0 = lastA;
    const m1 = addRing(band + 1, ax, az, rw, seed, tr);
    out.ringT = tr;
    // both rings pure and the same biome (an outlier straddling the border): still uniform; otherwise blended
    margin = a0 === lastA ? Math.min(m0, m1) : -1;
  } else {
    margin = addRing(k, ax, az, rw, seed, 1);
    // distance (in rw) to the nearest band edge, ÷ |∇rw|
    let edge = 1e9;
    if (k > 0) edge = rw - (radii[k - 1] + widths[k - 1] / 2);
    if (k < 4) edge = Math.min(edge, radii[k] - widths[k] / 2 - rw);
    const me = ringRho(edge);
    if (me < margin) margin = me;
    out.ringT = 0;
  }
  out.ring = k;
  // top four; keep three minus the fourth: continuous wherever a new biome takes over a slot (a 2-slot reduction is
  // continuous too but turns steep across whole ring bands where a Voronoi border meets the fading inner ring)
  let i1 = -1;
  let i2 = -1;
  let i3 = -1;
  let i4 = -1;
  for (let i = 0; i < nCand; i++) {
    const w = candW[i];
    if (i1 < 0 || w > candW[i1]) {
      i4 = i3;
      i3 = i2;
      i2 = i1;
      i1 = i;
    } else if (i2 < 0 || w > candW[i2]) {
      i4 = i3;
      i3 = i2;
      i2 = i;
    } else if (i3 < 0 || w > candW[i3]) {
      i4 = i3;
      i3 = i;
    } else if (i4 < 0 || w > candW[i4]) i4 = i;
  }
  out.margin = margin;
  if (i1 < 0) {
    out.a = out.b = out.c = centreIdx >= 0 ? centreIdx : 0;
    out.t = out.u = 0;
    return out;
  }
  const w4 = i4 >= 0 ? candW[i4] : 0;
  const w1 = candW[i1] - w4;
  const w2 = i2 >= 0 ? candW[i2] - w4 : 0;
  const w3 = i3 >= 0 ? candW[i3] - w4 : 0;
  const sum = w1 + w2 + w3;
  out.a = candB[i1];
  out.t = sum > 1e-12 ? w2 / sum : 0;
  out.u = sum > 1e-12 ? w3 / sum : 0;
  out.b = out.t > 0 ? candB[i2] : out.a;
  out.c = out.u > 0 ? candB[i3] : out.b;
  return out;
}

// ─────────────────────────────── rectangles (fast path) ───────────────────────────────

export interface RectField {
  /** The whole rectangle is biome `a` (no per-sample selection needed). */
  uniform: boolean;
  a: number;
  /** Mix at the centre (meaningful when not uniform). */
  b: number;
  t: number;
  c: number;
  u: number;
  ring: number;
}

const RECT: RectField = { uniform: false, a: 0, b: 0, t: 0, c: 0, u: 0, ring: 0 };
const RECT_MIX = newBiomeMix();

/** Is this ABSOLUTE rectangle one biome? (REUSED result: copy what you keep.) */
export function biomeFieldForRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed): RectField {
  const m = sampleBiome((minX + maxX) / 2, (minZ + maxZ) / 2, seed, RECT_MIX);
  const w = maxX - minX;
  const h = maxZ - minZ;
  const half = 0.5 * Math.sqrt(w * w + h * h);
  RECT.uniform = m.margin > half;
  RECT.a = m.a;
  RECT.b = RECT.uniform ? m.a : m.b;
  RECT.t = RECT.uniform ? 0 : m.t;
  RECT.c = RECT.uniform ? m.a : m.c;
  RECT.u = RECT.uniform ? 0 : m.u;
  RECT.ring = m.ring;
  FIELD_STATS.rects++;
  if (RECT.uniform) FIELD_STATS.uniform++;
  FIELD_STATS.uniformRate = FIELD_STATS.uniform / FIELD_STATS.rects;
  return RECT;
}

// ─────────────────────────────── colours (U02 map) ───────────────────────────────

/** Far colour of the biome mix at an ABSOLUTE point (0xRRGGBB, a/b blended by t). */
export function biomeColorAt(ax: number, az: number, seed = CONFIG.game.seed): number {
  const m = sampleBiome(ax, az, seed);
  const ca = BIOMES[m.a]?.farColor ?? 0x888888;
  if (m.t <= 0) return ca;
  const cb = BIOMES[m.b]?.farColor ?? ca;
  const cc = BIOMES[m.c]?.farColor ?? cb;
  const wa = 1 - m.t - m.u;
  const ch = (sh: number) => Math.round(((ca >> sh) & 255) * wa + ((cb >> sh) & 255) * m.t + ((cc >> sh) & 255) * m.u);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

// ─────────────────────────────── finding a biome ───────────────────────────────

export interface BiomeSite {
  /** ABSOLUTE site centre. */
  ax: number;
  az: number;
  ring: number;
  /** Biome index. */
  biome: number;
  /** Distance from the query point (m). */
  dist: number;
}

const SEA = newSeaInfo();
const FIND_MIX = newBiomeMix();
const candSites: { x: number; z: number; d: number }[] = [];

/**
 * The nearest site of a biome (id or key) to an ABSOLUTE point: scans the biome's ring lattice (and the inner ring's,
 * for outlier cells) within `maxDist`, nearest first, keeping only sites whose centre really is that biome (dominant,
 * t < 0.35) on dry land (≥ 200 m from any sea). B01 → the city. null when none. ≤ ~2 ms.
 */
export function findBiome(idOrKey: string, nearAx: number, nearAz: number, seed = CONFIG.game.seed, maxDist = biomeSearchKm() * 1000): BiomeSite | null {
  const idx = biomeIndexOf(idOrKey);
  if (idx < 0) return null;
  ensure(seed);
  const def = BIOMES[idx];
  const fi = forced();
  if (fi >= 0) return fi === idx ? { ax: nearAx, az: nearAz, ring: def.ring, biome: idx, dist: 0 } : null;
  if (def.centre) return { ax: 0, az: -150, ring: 0, biome: idx, dist: len2(nearAx, nearAz + 150) };
  const R = CONFIG.terrain.rings;
  candSites.length = 0;
  const lattices = def.ring > 0 ? [def.ring, def.ring - 1] : [0];
  for (const k of lattices) {
    const C = R.cell[k];
    // the lattice's ring annulus (raw radius, ± the max warp) ∩ the search square
    const rIn = k === 0 ? 0 : Math.max(0, R.radii[k - 1] - R.widths[k - 1] / 2 - R.warpMax - maxPremium(seed));
    const rOut = k === 4 ? 1e12 : R.radii[k] + R.widths[k] / 2 + R.warpMax + maxDiscount(seed);
    const ext = Math.min(rOut, len2(nearAx, nearAz) + maxDist);
    const i0 = Math.floor(Math.max(-ext, nearAx - maxDist) / C) - 1;
    const i1 = Math.floor(Math.min(ext, nearAx + maxDist) / C) + 1;
    const j0 = Math.floor(Math.max(-ext, nearAz - maxDist) / C) - 1;
    const j1 = Math.floor(Math.min(ext, nearAz + maxDist) / C) + 1;
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const s = site(k, i, j, seed);
        if (cB[s] !== idx) continue;
        const x = cX[s];
        const z = cZ[s];
        const r = Math.sqrt(x * x + z * z);
        if (r < rIn || r > rOut) continue;
        const d = len2(x - nearAx, z - nearAz);
        if (d <= maxDist) candSites.push({ x, z, d });
      }
    }
  }
  candSites.sort((p, q) => p.d - q.d);
  const tries = Math.min(candSites.length, 40);
  for (let n = 0; n < tries; n++) {
    const c = candSites[n];
    // the site centre, or a point pulled toward the query point / pushed away (sea, borders)
    for (let v = 0; v < 3; v++) {
      const f = v === 0 ? 0 : v === 1 ? 0.18 : -0.18;
      const C = R.cell[def.ring];
      const len = c.d > 1 ? c.d : 1;
      const x = c.x + ((nearAx - c.x) / len) * C * f;
      const z = c.z + ((nearAz - c.z) / len) * C * f;
      const m = sampleBiome(x, z, seed, FIND_MIX);
      if (m.a !== idx || m.t > 0.35) continue;
      if (seaSigned(x, z, seed, SEA).c < 200) continue;
      return { ax: x, az: z, ring: m.ring, biome: idx, dist: len2(x - nearAx, z - nearAz) };
    }
  }
  return null;
}

// ─────────────────────────────── W03-b · seas multiplier (BiomeDef.seas) ───────────────────────────────
// geo.ts can't import this file (this file imports it): it asks through a hook installed here, at import, in every
// thread that generates terrain (height.ts imports this file). Off while no pickable biome changes its seas and the
// forced one (if any) doesn't either: zero cost, byte-identical.

const SEAS_VARY = BIOMES.some((d) => (d.weight > 0 || d.centre) && d.seas !== 1);
const SEAS_MIX = newBiomeMix();

setSeasHook({
  on(): boolean {
    if (SEAS_VARY) return true;
    const fi = forced();
    return fi >= 0 && BIOMES[fi].seas !== 1;
  },
  mul(ax: number, az: number, seed: number): number {
    const m = sampleBiome(ax, az, seed, SEAS_MIX);
    const A = BIOMES[m.a].seas;
    if (!(m.t > 0) && !(m.u > 0)) return A;
    return A * (1 - m.t - m.u) + BIOMES[m.b].seas * m.t + BIOMES[m.c].seas * m.u;
  },
});

// ─────────────────────────────── B11 · salt-flat sites (the def's flat level, the Speed Strips) ───────────────────────────────
// gen/saltflats.ts can't import this file (defs import it; this file imports the registry): it asks through a hook.

let saltIdx = -2;
const SALT_MIX = newBiomeMix();
setSaltHook({
  sites(ax: number, az: number, seed: number, out: Float64Array): number {
    if (saltIdx === -2) saltIdx = biomeIndexOf('saltflats');
    if (saltIdx < 0) return 0;
    ensure(seed);
    const fi = forced();
    const all = fi >= 0 && fi === saltIdx;
    const k0 = BIOMES[saltIdx].ring;
    const max = out.length >> 1;
    let n = 0;
    for (let k = k0; k >= Math.max(0, k0 - 1) && n < max; k--) {
      if (all && k !== k0) break;
      const C = CONFIG.terrain.rings.cell[k];
      const ci = Math.floor(ax / C);
      const cj = Math.floor(az / C);
      for (let di = -2; di <= 2 && n < max; di++) {
        for (let dj = -2; dj <= 2 && n < max; dj++) {
          const s = site(k, ci + di, cj + dj, seed);
          if (!all && cB[s] !== saltIdx) continue;
          out[n * 2] = cX[s];
          out[n * 2 + 1] = cZ[s];
          n++;
        }
      }
    }
    return n;
  },
  weight(ax: number, az: number, seed: number): number {
    if (saltIdx === -2) saltIdx = biomeIndexOf('saltflats');
    if (saltIdx < 0) return 0;
    return weightOf(sampleBiome(ax, az, seed, SALT_MIX), saltIdx);
  },
  forced(): boolean {
    if (saltIdx === -2) saltIdx = biomeIndexOf('saltflats');
    const fi = forced();
    return fi >= 0 && fi === saltIdx;
  },
});
