import { CONFIG } from '../../config';
import { hash2, mix, noiseFor, smin, sstep, type Noise2 } from './noise';
import { len2 } from '../../core/math';

/**
 * W01 · Endless geography. PURE + worker-safe, ABSOLUTE coordinates, seeded by CONFIG.game.seed.
 *
 * There is no world edge: water bodies are giant lakes ("seas") inside endless land.
 *  - Home sea (the Halcyon Sea): the part-3 west + south coastlines (wiggle, lighthouse headland, cove, cliffs) are
 *    kept exactly around the city and closed by a basin = union of two noisy ellipses (`homeSeaD`). The far rim is
 *    partly high cliff country.
 *  - Noise seas: beyond ~9 km from (0,0), sea wherever a warped low-frequency fbm exceeds a threshold (`seaField`).
 *    Distance to the shore = (threshold − f) / |∇f| with an ANALYTIC gradient (no extra samples).
 *  - `seaSigned` = smooth union of both: the signed inland distance `c` (> 0 land, < 0 offshore) every terrain layer
 *    reads (beach, cliffs, hills/mountain masks, moisture, scatter…).
 * Named seas, shore poses, cliff collapse zones and strait sites are derived from the same fields (main thread or
 * worker, memo-cached per cell, cleared on seed change).
 */

// ─────────────────────────────── seeded coast features (part 3, moved from height.ts) ───────────────────────────────

/** City beach waterline (y = 0) next to the city. */
export const SHORE_Z = 335;

export interface FeatureSet {
  seed: number;
  lighthouseX: number;
  pierX: number;
  coveX: number;
  summitX: number;
  summitZ: number;
  summitTop: number;
  /** z of the lighthouse (70 m inland of the headland tip). */
  lighthouseZ: number;
}

let featCache: FeatureSet | null = null;
export function features(seed = CONFIG.game.seed): FeatureSet {
  if (featCache && featCache.seed === seed) return featCache;
  const T = CONFIG.terrain;
  featCache = {
    seed,
    lighthouseX: T.lighthouseX + (hash2(seed, 1, 2, 51) - 0.5) * 500,
    pierX: T.pierX + (hash2(seed, 3, 4, 52) - 0.5) * 300,
    coveX: T.coveX,
    summitX: 4300 + (hash2(seed, 5, 6, 53) - 0.5) * 1800,
    summitZ: -9400 + (hash2(seed, 7, 8, 54) - 0.5) * 1800,
    summitTop: 978,
    lighthouseZ: 0,
  };
  featCache.lighthouseZ = southShoreZ(featCache.lighthouseX, seed) - 70;
  return featCache;
}

/**
 * Exact memo for 1-D functions of one coordinate (tile / chunk grids repeat the same x or z 33–65 times).
 * Direct-mapped, 1024 slots; a pure function of its input (misses just recompute).
 */
class Memo1 {
  private readonly k = new Float64Array(1024).fill(NaN);
  private readonly v = new Float64Array(1024);
  private seed = NaN;
  slot(x: number, seed: number): number {
    if (seed !== this.seed) {
      this.k.fill(NaN);
      this.seed = seed;
    }
    const s = Math.imul((x * 4) | 0, 0x9e3779b1) >>> 22;
    return this.k[s] === x ? -1 - s : s;
  }
  value(s: number): number {
    return this.v[-1 - s];
  }
  put(s: number, x: number, v: number): number {
    this.k[s] = x;
    this.v[s] = v;
    return v;
  }
}
const M_SOUTH = new Memo1();
const M_WEST = new Memo1();
const M_CLS = new Memo1();
const M_CLW = new Memo1();

/** z of the (part-3) south coastline at absolute x (sea at larger z). Only real inside the Halcyon basin. */
export function southShoreZ(ax: number, seed = CONFIG.game.seed): number {
  const s = M_SOUTH.slot(ax, seed);
  if (s < 0) return M_SOUTH.value(s);
  return M_SOUTH.put(s, ax, southShoreZExact(ax, seed));
}

function southShoreZExact(ax: number, seed: number): number {
  const n = noiseFor(seed);
  const F = features(seed);
  const T = CONFIG.terrain;
  const ramp = sstep(T.seaWallEndX, T.seaWallEndX + 1300, ax);
  let w = 0;
  if (ramp > 0) {
    const dp = (ax - F.pierX) / 380;
    const calm = 1 - 0.75 * Math.exp(-dp * dp);
    w = ramp * calm * CONFIG.world.coast.wiggle * (0.68 * n.n(ax / 1350, 11.3) + 0.32 * n.n(ax / 430, 37.9));
    const dl = (ax - F.lighthouseX) / 230;
    w += 300 * Math.exp(-dl * dl); // the lighthouse headland
    const dc = (ax - F.coveX) / 520;
    w -= 200 * Math.exp(-dc * dc); // shallow cove (the Coastal Bridge crosses its mouth)
  }
  return SHORE_Z + w;
}

/** x of the (part-3) west coastline at absolute z (sea at smaller x). Only real inside the Halcyon basin. */
export function westShoreX(az: number, seed = CONFIG.game.seed): number {
  const s = M_WEST.slot(az, seed);
  if (s < 0) return M_WEST.value(s);
  return M_WEST.put(s, az, westShoreXExact(az, seed));
}

function westShoreXExact(az: number, seed: number): number {
  const n = noiseFor(seed);
  const ramp = sstep(-1300, -2700, az);
  let w = 0;
  if (ramp > 0) w = ramp * CONFIG.world.coast.wiggle * (0.65 * n.n(az / 1400, 71.1) + 0.35 * n.n(az / 450, 93.3));
  return CONFIG.world.coast.westX - w;
}

function cliffSouth(n: Noise2, F: FeatureSet, ax: number, seed: number): number {
  const s = M_CLS.slot(ax, seed);
  if (s < 0) return M_CLS.value(s);
  const T = CONFIG.terrain;
  let c = sstep(0.0, 0.42, n.n(ax / 2600, 5.5)) * sstep(T.seaWallEndX + 300, T.seaWallEndX + 1600, ax);
  const dl = (ax - F.lighthouseX) / 420;
  c = Math.max(c, Math.exp(-dl * dl));
  const dp = (ax - F.pierX) / 420;
  c *= 1 - Math.exp(-dp * dp);
  return M_CLS.put(s, ax, c);
}

function cliffWest(n: Noise2, az: number, seed: number): number {
  const s = M_CLW.slot(az, seed);
  if (s < 0) return M_CLW.value(s);
  return M_CLW.put(s, az, sstep(-0.05, 0.38, n.n(az / 2800, 15.5)) * sstep(-1500, -2900, az));
}

/** Debug counters (profiling only). */
export const GEO_STATS = { latticeSamples: 0, latticeMisses: 0 };

// ─────────────────────────────── smooth lattice fields ───────────────────────────────

/**
 * A smooth, very low-frequency field sampled EXACTLY (value + analytic gradient) on a square lattice and
 * C¹-interpolated (bicubic Hermite, zero twist) in between. Node values live in a direct-mapped memo, so the result
 * is a pure function of the coordinates (identical in every worker, whatever was cached before) at a fraction of the
 * cost of the noise it replaces. Output: return value + (gx, gz).
 */
class LatticeField {
  gx = 0;
  gz = 0;
  private readonly size = 4096; // direct-mapped slots (power of 2)
  private readonly ki = new Int32Array(this.size);
  private readonly kj = new Int32Array(this.size);
  private readonly ok = new Uint8Array(this.size);
  private readonly val = new Float64Array(this.size * 3);
  private seed = NaN;
  /** corner data of the current cell: value, ∂x, ∂z × 4 (copied out: corners may share a cache slot) */
  private readonly cn = new Float64Array(12);

  constructor(
    private readonly h: number,
    private readonly exact: (ax: number, az: number, seed: number, out: { gx: number; gz: number }) => number,
  ) {}

  private tmp = { gx: 0, gz: 0 };

  /** Forget every memoized node (the exact function changed: a forced biome's seas). */
  reset(): void {
    this.ok.fill(0);
  }

  private fetch(i: number, j: number, seed: number, k: number): void {
    const s = (Math.imul(i, 0x27d4eb2d) ^ Math.imul(j, 0x165667b1)) & (this.size - 1);
    if (this.ok[s] === 0 || this.ki[s] !== i || this.kj[s] !== j) {
      GEO_STATS.latticeMisses++;
      const v = this.exact(i * this.h, j * this.h, seed, this.tmp);
      this.ki[s] = i;
      this.kj[s] = j;
      this.ok[s] = 1;
      this.val[s * 3] = v;
      this.val[s * 3 + 1] = this.tmp.gx;
      this.val[s * 3 + 2] = this.tmp.gz;
    }
    this.cn[k] = this.val[s * 3];
    this.cn[k + 1] = this.val[s * 3 + 1];
    this.cn[k + 2] = this.val[s * 3 + 2];
  }

  sample(ax: number, az: number, seed: number): number {
    GEO_STATS.latticeSamples++;
    if (seed !== this.seed) {
      this.ok.fill(0);
      this.seed = seed;
    }
    const h = this.h;
    const fx = ax / h;
    const fz = az / h;
    const i = Math.floor(fx);
    const j = Math.floor(fz);
    const u = fx - i;
    const v = fz - j;
    this.fetch(i, j, seed, 0);
    this.fetch(i + 1, j, seed, 3);
    this.fetch(i, j + 1, seed, 6);
    this.fetch(i + 1, j + 1, seed, 9);
    const V = this.cn;
    // Hermite basis + derivatives
    const u2 = u * u;
    const u3 = u2 * u;
    const v2 = v * v;
    const v3 = v2 * v;
    const H0u = 2 * u3 - 3 * u2 + 1;
    const H1u = -2 * u3 + 3 * u2;
    const G0u = u3 - 2 * u2 + u;
    const G1u = u3 - u2;
    const H0v = 2 * v3 - 3 * v2 + 1;
    const H1v = -2 * v3 + 3 * v2;
    const G0v = v3 - 2 * v2 + v;
    const G1v = v3 - v2;
    const dH0u = 6 * u2 - 6 * u;
    const dH1u = -dH0u;
    const dG0u = 3 * u2 - 4 * u + 1;
    const dG1u = 3 * u2 - 2 * u;
    const dH0v = 6 * v2 - 6 * v;
    const dH1v = -dH0v;
    const dG0v = 3 * v2 - 4 * v + 1;
    const dG1v = 3 * v2 - 2 * v;
    // corner data: value, h·∂x, h·∂z
    const fa = V[0], xa = V[1] * h, za = V[2] * h;
    const fb = V[3], xb = V[4] * h, zb = V[5] * h;
    const fc = V[6], xc = V[7] * h, zc = V[8] * h;
    const fd = V[9], xd = V[10] * h, zd = V[11] * h;
    // along u at v = 0 (a → b) and v = 1 (c → d): value, ∂u, and the interpolated ∂z data
    const e0 = H0u * fa + H1u * fb + G0u * xa + G1u * xb;
    const e1 = H0u * fc + H1u * fd + G0u * xc + G1u * xd;
    const de0 = dH0u * fa + dH1u * fb + dG0u * xa + dG1u * xb;
    const de1 = dH0u * fc + dH1u * fd + dG0u * xc + dG1u * xd;
    const z0 = H0u * za + H1u * zb; // zero twist
    const z1 = H0u * zc + H1u * zd;
    const dz0 = dH0u * za + dH1u * zb;
    const dz1 = dH0u * zc + dH1u * zd;
    const f = H0v * e0 + H1v * e1 + G0v * z0 + G1v * z1;
    this.gx = (H0v * de0 + H1v * de1 + G0v * dz0 + G1v * dz1) / h;
    this.gz = (dH0v * e0 + dH1v * e1 + dG0v * z0 + dG1v * z1) / h;
    return f;
  }
}

// ─────────────────────────────── signed sea distance ───────────────────────────────

export const SEA_HOME = 0;
export const SEA_NOISE = 1;

export interface SeaInfo {
  /** Signed inland distance to the nearest sea (m): > 0 land, < 0 offshore. */
  c: number;
  /** 0..1 cliffiness of the nearest shore. */
  cliff: number;
  /** 0..1 high cliff country (tall sea cliffs + a raised coastal plateau); 0 on the old city coasts. */
  high: number;
  /** Which sea shapes this point: SEA_HOME (Halcyon) or SEA_NOISE. */
  which: number;
  /** 0..1: the old south coast (vs the old west coast) is the nearer one — the city sea-wall zone uses it. */
  tSouth: number;
  /** 0..1: the part-3 coastline (not the basin rim / a noise sea) shapes this shore. */
  old: number;
  cHome: number;
  cNoise: number;
}

export function newSeaInfo(): SeaInfo {
  return { c: 0, cliff: 0, high: 0, which: SEA_HOME, tSouth: 0, old: 1, cHome: 0, cNoise: 0 };
}

const SCRATCH = newSeaInfo();
const NO_SEA = 1e6;

type Lobe = { x: number; z: number; rx: number; rz: number };
type Capsule = { x0: number; z0: number; x1: number; z1: number; r: number };

/** Cheap signed distance to an ellipse (< 0 inside): (|p/r| − 1) · min(rx, rz). */
function lobeD(ax: number, az: number, L: Lobe): number {
  const x = (ax - L.x) / L.rx;
  const z = (az - L.z) / L.rz;
  return (Math.sqrt(x * x + z * z) - 1) * Math.min(L.rx, L.rz);
}

/** Signed distance to a capsule (segment + radius), < 0 inside. */
function capsuleD(ax: number, az: number, K: Capsule): number {
  const dx = K.x1 - K.x0;
  const dz = K.z1 - K.z0;
  const L2 = dx * dx + dz * dz;
  let t = L2 > 0 ? ((ax - K.x0) * dx + (az - K.z0) * dz) / L2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const px = ax - (K.x0 + dx * t);
  const pz = az - (K.z0 + dz * t);
  return Math.sqrt(px * px + pz * pz) - K.r;
}

/** Halcyon rim wobble field (fbm, 3 octaves at wobbleScale) on the shared lattice. */
const WOBBLE_LATTICE = new LatticeField(256, (ax, az, seed, out) => {
  const n = noiseFor(seed);
  const s = CONFIG.terrain.geo.wobbleScale;
  const v = n.fbmd(ax / s + 61.7, az / s - 27.3, 3);
  out.gx = n.gx / s;
  out.gz = n.gy / s;
  return v;
});

/** Smooth maximum (k = blend width). */
const smax = (a: number, b: number, k: number) => -smin(-a, -b, k);

/** Signed distance to the Halcyon basin (< 0 inside): the region where the old coastlines may have sea. */
export function basinD(ax: number, az: number, seed = CONFIG.game.seed): number {
  const G = CONFIG.terrain.geo;
  const keep = Math.min(capsuleD(ax, az, G.keepSouth), capsuleD(ax, az, G.keepWest));
  let b = smin(lobeD(ax, az, G.homeSouth), lobeD(ax, az, G.homeWest), G.lobeBlend);
  // Rim wobble, faded out smoothly away from the rim (continuous everywhere). |fbm| ≤ 1 (+ a margin for the lattice
  // interpolation), so when b − amp ≥ keep the result is `keep` whatever the noise says: skip it (exact).
  const ab = b < 0 ? -b : b;
  const amp = G.wobble * (1 - sstep(G.wobble, 3 * G.wobble, ab));
  if (amp > 0 && b - 1.05 * amp < keep) b += amp * WOBBLE_LATTICE.sample(ax, az, seed);
  return b < keep ? b : keep;
}

/** Home sea (Halcyon) signed inland distance `cHome` (> 0 land). Fills `out` (cliff, high, tSouth, old). */
export function homeSeaD(ax: number, az: number, seed = CONFIG.game.seed, out: SeaInfo = SCRATCH): number {
  const G = CONFIG.terrain.geo;
  const n = noiseFor(seed);
  const B = basinD(ax, az, seed);
  const k = G.homeBlend;
  // Upper bound of the old coast distance without evaluating its noise: when the basin rim is clearly nearer,
  // the old lines don't matter (cheap far from home).
  const W = CONFIG.world.coast;
  const oldMax = Math.min(ax - W.westX + 200, SHORE_Z + 480 - az);
  let cOld: number;
  let tSouth: number;
  if (B > oldMax + k) {
    cOld = oldMax;
    tSouth = oldMax === SHORE_Z + 480 - az ? 1 : 0;
  } else {
    const dW = ax - westShoreX(az, seed);
    const dS = southShoreZ(ax, seed) - az;
    cOld = smin(dW, dS, 260);
    tSouth = sstep(-150, 150, dW - dS);
  }
  const cHome = smax(cOld, B, k);
  const old = 1 - sstep(-0.5 * k, 0.5 * k, B - cOld); // 1: the old coastline is the shore
  let cliff = 0;
  if (old > 0) {
    const F = features(seed);
    cliff = old * (tSouth >= 1 ? cliffSouth(n, F, ax, seed) : tSouth <= 0 ? cliffWest(n, az, seed) : mix(cliffWest(n, az, seed), cliffSouth(n, F, ax, seed), tSouth));
  }
  let high = 0;
  if (old < 1) {
    const hi = highAt(n, ax, az, G.highCoast);
    const rim = Math.max(sstep(0.0, 0.4, n.n(ax / G.seaCliffScale + 41, az / G.seaCliffScale - 17)), hi);
    cliff += (1 - old) * rim;
    high = (1 - old) * hi;
  }
  out.cHome = cHome;
  out.cliff = cliff;
  out.high = high;
  out.tSouth = tSouth;
  out.old = old;
  return cHome;
}

/** 0..1 "high cliff country" share along non-city shores (broad noise patches). */
function highAt(n: Noise2, ax: number, az: number, share: number): number {
  return sstep(-0.12, 0.12, n.n(ax / 8000 + 7.7, az / 8000 - 3.1) + (share - 0.5) * 1.2);
}

/** Last seaField gradient (∂f/∂ax, ∂f/∂az). */
export const FIELD = { f: 0, gx: 0, gz: 0 };

/** Exact noise-sea field (warped fbm, faded in with distance from (0,0)) + analytic gradient. */
function seaFieldExact(ax: number, az: number, seed: number, out: { gx: number; gz: number }): number {
  const G = CONFIG.terrain.geo;
  const f0 = G.seaFadeIn[0];
  const f1 = G.seaFadeIn[1];
  const K = G.seaFadeOffset;
  const r2 = ax * ax + az * az;
  if (r2 <= f0 * f0) {
    out.gx = 0;
    out.gz = 0;
    return -K;
  }
  const n = noiseFor(seed);
  const Ws = G.seaWarpScale;
  const Wa = G.seaWarp;
  const S = G.seaScale;
  // domain warp (2 octaves) with its Jacobian
  const u = n.fbmd(ax / Ws + 11.3, az / Ws - 5.9, 2);
  const ux = n.gx / Ws;
  const uz = n.gy / Ws;
  const v = n.fbmd(ax / Ws - 23.1, az / Ws + 17.7, 2);
  const vx = n.gx / Ws;
  const vz = n.gy / Ws;
  const wx = ax + Wa * u;
  const wz = az + Wa * v;
  const f = n.fbmd(wx / S + 3.3, wz / S - 8.1, 3);
  const fwx = n.gx / S;
  const fwz = n.gy / S;
  const gfx = fwx * (1 + Wa * ux) + fwz * Wa * vx;
  const gfz = fwx * Wa * uz + fwz * (1 + Wa * vz);
  // fade-in: fe = f·fade − K·(1 − fade) (well below the threshold near home → large inland distance, no step)
  const r = Math.sqrt(r2);
  let t = (r - f0) / (f1 - f0);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const fade = t * t * (3 - 2 * t);
  const dfade = (6 * t * (1 - t)) / (f1 - f0) / r;
  let gx = fade * gfx + (f + K) * dfade * ax;
  let gz = fade * gfz + (f + K) * dfade * az;
  let val = f * fade - K * (1 - fade);
  // W03-b · the biome's `seas` multiplier: a log shift of the field (0 = no seas, 2 ≈ twice the sea), faded in with
  // the noise seas; the mix varies over kilometres, so the lattice's Hermite interpolation carries it smoothly
  if (SEAS !== null && fade > 0 && SEAS.on()) {
    const s = seasShift(SEAS.mul(ax, az, seed));
    if (s !== 0) {
      val += s * fade;
      gx += s * dfade * ax;
      gz += s * dfade * az;
    }
  }
  out.gx = gx;
  out.gz = gz;
  return val;
}

// ─────────────────────────────── W03-b · seas multiplier per biome ───────────────────────────────

/**
 * The biome mix lives in field.ts, which imports this file: field.ts installs the hook at import (every thread that
 * generates terrain imports field.ts through height.ts). `on()` is false while no biome changes its seas (zero cost,
 * byte-identical); `mul` = the weighted `seas` of the biome mix at a point.
 */
export interface SeasHook {
  on(): boolean;
  mul(ax: number, az: number, seed: number): number;
}
let SEAS: SeasHook | null = null;

export function setSeasHook(h: SeasHook | null): void {
  SEAS = h;
  resetGeoCaches();
}

/** Field shift of a seas multiplier m: gain · ln m (m = 0 → −cut: no noise sea at all). */
function seasShift(m: number): number {
  const G = CONFIG.terrain.geo;
  if (m === 1) return 0;
  if (!(m > 0)) return -G.seasCut;
  const s = G.seasGain * Math.log(m);
  return s < -G.seasCut ? -G.seasCut : s;
}

/** Forget everything that depends on the biome mapping (a forced biome may change the seas): sea field + sea names. */
export function resetGeoCaches(): void {
  SEA_LATTICE.reset();
  seaCache.clear();
  listCache.clear();
  gridSea.clear();
}

const LATTICE_H = 256;
const SEA_LATTICE = new LatticeField(LATTICE_H, seaFieldExact);
/** No noise sea can reach inside this radius (every lattice corner of a cell is inside the fade-in disc). */
const noSeaR = () => CONFIG.terrain.geo.seaFadeIn[0] - LATTICE_H * 1.5;

/**
 * Noise-sea field f; sea where f > CONFIG.terrain.geo.seaThreshold. Smooth (C¹) lattice interpolation of the exact
 * field; its gradient is left in FIELD.gx / FIELD.gz. Constant −seaFadeOffset near home.
 */
export function seaField(ax: number, az: number, seed = CONFIG.game.seed): number {
  const lim = noSeaR();
  if (ax * ax + az * az < lim * lim) {
    FIELD.f = -CONFIG.terrain.geo.seaFadeOffset;
    FIELD.gx = 0;
    FIELD.gz = 0;
    return FIELD.f;
  }
  FIELD.f = SEA_LATTICE.sample(ax, az, seed);
  FIELD.gx = SEA_LATTICE.gx;
  FIELD.gz = SEA_LATTICE.gz;
  return FIELD.f;
}

/**
 * Noise-sea signed inland distance estimate (m, > 0 land): (threshold − f) / √(|∇f|² + g₀²). Exact on the shoreline,
 * first-order accurate near it, and smooth + bounded where |∇f| → 0 (crests of the narrow channels the domain warp
 * folds into the field), so the seabed / land shaping that reads it never steps.
 */
export function noiseSeaD(ax: number, az: number, seed = CONFIG.game.seed): number {
  const lim = noSeaR();
  if (ax * ax + az * az < lim * lim) return NO_SEA;
  const G = CONFIG.terrain.geo;
  const f = seaField(ax, az, seed);
  const df = G.seaThreshold - f;
  // far from the shore a linear proxy of the field (bounded slope, same sign) replaces the first-order estimate,
  // whose slope explodes where |∇f| is small (masks like the mountain mask read c out to ~10 km)
  const far = df / G.seaGradTypical;
  const w = sstep(600, 2000, far < 0 ? -far : far);
  let d = far;
  if (w < 1) {
    const g0 = G.seaGradFloor;
    const near = df / Math.sqrt(FIELD.gx * FIELD.gx + FIELD.gz * FIELD.gz + g0 * g0);
    d = near + (far - near) * w;
  }
  return d < -12000 ? -12000 : d > NO_SEA ? NO_SEA : d;
}

/**
 * Signed distance to the nearest sea `c` (> 0 land, < 0 offshore) = smooth union of the Halcyon Sea and the noise
 * seas, plus the shore's cliffiness and kind. PURE; fills and returns `out`.
 */
export function seaSigned(ax: number, az: number, seed = CONFIG.game.seed, out: SeaInfo = SCRATCH): SeaInfo {
  const G = CONFIG.terrain.geo;
  const cHome = homeSeaD(ax, az, seed, out);
  const cNoise = noiseSeaD(ax, az, seed);
  out.cNoise = cNoise;
  if (cNoise - cHome >= G.seaUnion && cNoise - cHome >= 150) {
    // the noise seas are clearly farther: exact (smin = min, tN = 0)
    out.c = cHome;
    out.which = SEA_HOME;
    return out;
  }
  out.c = smin(cHome, cNoise, G.seaUnion);
  const tN = sstep(-150, 150, cHome - cNoise); // 1: the noise sea is the nearer one
  if (tN > 0) {
    const n = noiseFor(seed);
    const hi = highAt(n, ax + 5100, az - 3700, G.highCoast) * 0.6;
    const cl = Math.max(sstep(0.0, 0.4, n.n(ax / G.seaCliffScale + 41, az / G.seaCliffScale - 17)), hi);
    out.cliff = mix(out.cliff, cl, tN);
    out.high = mix(out.high, hi, tN);
    out.old *= 1 - tN;
    out.tSouth *= 1 - tN;
  }
  out.which = tN > 0.5 ? SEA_NOISE : SEA_HOME;
  return out;
}

/** Signed inland distance only (m, > 0 land). */
export function seaC(ax: number, az: number, seed = CONFIG.game.seed): number {
  return seaSigned(ax, az, seed, SCRATCH).c;
}

// ─────────────────────────────── named seas ───────────────────────────────

export interface SeaDesc {
  /** 'halcyon' or the 40 km cell of the sea field's local maximum ("12_-3"). */
  id: string;
  name: string;
  /** centre (ABSOLUTE): the field maximum (or the basin centre for the Halcyon Sea) */
  cx: number;
  cz: number;
  /** rough width across (m) */
  size: number;
}

const NAME_A = ['Amber', 'Glass', 'Silver', 'Mirror', 'Cobalt', 'Hollow', 'Bright', 'Saffron', 'Willow', 'Quiet', 'Gull', 'Coral', 'Lantern', 'Opal', 'Thistle', 'Ember', 'Velvet', 'Juniper', 'Kestrel', 'Lumen', 'Heron', 'Marigold', 'Tamsin', 'Wren', 'Copper', 'Indigo', 'Sorrel', 'Larch', 'Mistral', 'Pebble'];
const NAME_B = ['lee', 'mere', 'wick', 'more', 'dale', 'holm', 'by', 'ford', 'stead', 'shaw'];

function seaName(seed: number, ci: number, cj: number): string {
  const a = NAME_A[Math.floor(hash2(seed, ci, cj, 771) * NAME_A.length)];
  let b = NAME_B[Math.floor(hash2(seed, ci, cj, 772) * NAME_B.length)];
  if (a[a.length - 1] === b[0]) b = b.slice(1); // "Gull" + "lee" → "Gullee"
  switch (Math.floor(hash2(seed, ci, cj, 773) * 7)) {
    case 0:
      return `Sea of ${a}${b}`;
    case 1:
      return `${a}water`;
    case 2:
      return `The ${a} Reach`;
    case 3:
      return `${a} Sea`;
    case 4:
      return `The ${a}${b} Deep`;
    case 5:
      return `${a}${b} Water`;
    default:
      return `Sea of ${a}`;
  }
}

const seaCache = new Map<string, SeaDesc>();
let seaCacheSeed = NaN;
function seaCacheFor(seed: number): Map<string, SeaDesc> {
  if (seaCacheSeed !== seed || seaCache.size > 4000) {
    seaCache.clear();
    seaCacheSeed = seed;
  }
  return seaCache;
}

/** Rough width of the region where `inside(x, z)` holds around (cx, cz): mean of 4 diameters, 500 m steps. */
function measure(cx: number, cz: number, inside: (x: number, z: number) => boolean): number {
  let sum = 0;
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    let span = 0;
    for (const s of [1, -1]) {
      let r = 0;
      while (r < 60000 && inside(cx + dx * s * (r + 500), cz + dz * s * (r + 500))) r += 500;
      span += r;
    }
    sum += span;
  }
  return Math.max(500, sum / 4);
}

let halcyon: SeaDesc | null = null;
let halcyonSeed = NaN;
/** The home sea. */
export function halcyonSea(seed = CONFIG.game.seed): SeaDesc {
  if (halcyon && halcyonSeed === seed) return halcyon;
  const G = CONFIG.terrain.geo;
  const cx = G.homeSouth.x;
  const cz = G.homeSouth.z * 0.85;
  const I = newSeaInfo();
  const size = measure(cx, cz, (x, z) => homeSeaD(x, z, seed, I) < 0);
  halcyon = { id: 'halcyon', name: 'Halcyon Sea', cx, cz, size };
  halcyonSeed = seed;
  return halcyon;
}

const ASC = newSeaInfo();
/** The named sea containing an ABSOLUTE point, or null on land. */
export function seaAt(ax: number, az: number, seed = CONFIG.game.seed): SeaDesc | null {
  const S = seaSigned(ax, az, seed, ASC);
  if (S.c >= 0) return null;
  if (S.which === SEA_HOME) return halcyonSea(seed);
  // climb the sea field to its local maximum (the sea's "centre")
  const thr = CONFIG.terrain.geo.seaThreshold;
  let x = ax;
  let z = az;
  let f = seaField(x, z, seed);
  let step = 2500;
  for (let it = 0; it < 80 && step > 60; it++) {
    const g = len2(FIELD.gx, FIELD.gz);
    if (g < 1e-9) break;
    const nx = x + (FIELD.gx / g) * step;
    const nz = z + (FIELD.gz / g) * step;
    const fn = seaField(nx, nz, seed);
    if (fn > f) {
      x = nx;
      z = nz;
      f = fn;
    } else {
      step *= 0.5;
      seaField(x, z, seed); // restore the gradient at the current point
    }
  }
  const cell = CONFIG.terrain.geo.seaCell;
  const ci = Math.floor(x / cell);
  const cj = Math.floor(z / cell);
  const id = `${ci}_${cj}`;
  const cache = seaCacheFor(seed);
  let d = cache.get(id);
  if (!d) {
    const size = measure(x, z, (px, pz) => seaField(px, pz, seed) > thr);
    d = { id, name: seaName(seed, ci, cj), cx: x, cz: z, size };
    cache.set(id, d);
  }
  return d;
}

export interface SeaPlace extends SeaDesc {
  /** shore point (ABSOLUTE) nearest to the query point, on land a few metres from the water */
  shoreX: number;
  shoreZ: number;
  /** yaw facing the water from the shore (yaw 0 = +Z, CLAUDE.md convention) */
  shoreYaw: number;
  /** distance from the query point to the shore point (m) */
  dist: number;
}

const listCache = new Map<string, SeaPlace[]>();
let listSeed = NaN;
const LST = newSeaInfo();
/** sea id under each scan-grid point (absolute 4 km grid, shared by all queries), '' = no sea */
const gridSea = new Map<number, string>();
const SCAN = 4000;

function gridSeaId(i: number, j: number, seed: number): string {
  const key = i * 100003 + j;
  let id = gridSea.get(key);
  if (id === undefined) {
    const x = i * SCAN;
    const z = j * SCAN;
    id = seaSigned(x, z, seed, LST).c < -150 ? (seaAt(x, z, seed)?.id ?? '') : '';
    if (gridSea.size > 20000) gridSea.clear();
    gridSea.set(key, id);
  }
  return id;
}

/** March from water point (wx, wz) along (dx, dz) to the first land; null if none within maxDist. */
function marchShore(wx: number, wz: number, dx: number, dz: number, maxDist: number, seed: number): { x: number; z: number; yaw: number; lx: number; lz: number } | null {
  let a = 0;
  let b = -1;
  for (let s = 150; s < maxDist; s += 150) {
    if (seaSigned(wx + dx * s, wz + dz * s, seed, LST).c > 0) {
      b = s;
      a = s - 150;
      break;
    }
  }
  if (b < 0) return null;
  for (let k = 0; k < 8; k++) {
    const m = (a + b) / 2;
    if (seaSigned(wx + dx * m, wz + dz * m, seed, LST).c > 0) b = m;
    else a = m;
  }
  const s = b + 25;
  // yaw 0 faces +Z: facing the water = (-dx, -dz); lx/lz = a water point just off this shore
  return { x: wx + dx * s, z: wz + dz * s, yaw: Math.atan2(-dx, -dz), lx: wx + dx * (a - 80), lz: wz + dz * (a - 80) };
}

/** Does the water just off a shore belong to this sea (connected seas keep their own names)? */
function sameSea(desc: SeaDesc, x: number, z: number, seed: number): boolean {
  if (seaSigned(x, z, seed, LST).c >= 0) return false;
  const d = seaAt(x, z, seed);
  return !!d && d.id === desc.id;
}

/**
 * Named seas around an ABSOLUTE point, nearest shore first. Coarse scan on a shared absolute 4 km grid out to
 * `radius` (memoized per grid point), then for each sea a shore of THAT sea (not of a connected one) facing its
 * water, as close to the query point as possible. Cached per 4 km cell of the query point.
 */
export function seasNear(ax: number, az: number, radius = 60000, max = 6, seed = CONFIG.game.seed): SeaPlace[] {
  const g = seasNearSteps(ax, az, radius, max, seed);
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/**
 * ASK-T1-mxr54yp3 (Z09-h): `seasNear` as steps (yields per scan row, along the shore walk and per shore march; a
 * cold 45 km search far from home is 40–200 ms) for lazy place searches. The shared scratch is read inside a step.
 */
export function* seasNearSteps(ax: number, az: number, radius = 60000, max = 6, seed = CONFIG.game.seed): Generator<void, SeaPlace[], void> {
  if (listSeed !== seed || listCache.size > 200) {
    listCache.clear();
    gridSea.clear();
    listSeed = seed;
  }
  const key = `${Math.floor(ax / SCAN)},${Math.floor(az / SCAN)},${radius},${max}`;
  const hit = listCache.get(key);
  if (hit) return hit;
  const best = new Map<string, { x: number; z: number; d2: number }>();
  const i0 = Math.floor((ax - radius) / SCAN);
  const i1 = Math.ceil((ax + radius) / SCAN);
  const j0 = Math.floor((az - radius) / SCAN);
  const j1 = Math.ceil((az + radius) / SCAN);
  for (let j = j0; j <= j1; j++) {
    if (j > j0) yield;
    for (let i = i0; i <= i1; i++) {
      const x = i * SCAN;
      const z = j * SCAN;
      const d2 = (x - ax) ** 2 + (z - az) ** 2;
      if (d2 > radius * radius) continue;
      const id = gridSeaId(i, j, seed);
      if (!id) continue;
      const b = best.get(id);
      if (!b || d2 < b.d2) best.set(id, { x, z, d2 });
    }
  }
  // the sea under / right next to the query point always counts
  const c0 = seaSigned(ax, az, seed, LST).c;
  const here = c0 < 0 ? seaAt(ax, az, seed) : null;
  if (here) best.set(here.id, { x: ax, z: az, d2: 0 });
  // on land: the nearest shore lies down the distance gradient — walk to the water, that sea gets this shore
  let near: { id: string; x: number; z: number; yaw: number; d: number } | null = null;
  if (c0 >= 0 && c0 < radius) {
    const e = 50;
    let gx = seaSigned(ax + e, az, seed, LST).c - seaSigned(ax - e, az, seed, LST).c;
    let gz = seaSigned(ax, az + e, seed, LST).c - seaSigned(ax, az - e, seed, LST).c;
    const gl = len2(gx, gz);
    if (gl > 1e-6) {
      gx /= -gl;
      gz /= -gl;
      for (let t = 50, n = 0; t < radius; t += Math.max(50, Math.min(1500, seaSigned(ax + gx * t, az + gz * t, seed, LST).c * 0.5))) {
        if (++n % 16 === 0) yield;
        const x = ax + gx * t;
        const z = az + gz * t;
        if (seaSigned(x, z, seed, LST).c < -40) {
          const d = seaAt(x, z, seed);
          if (d) {
            const sx = x - gx * 120;
            const sz = z - gz * 120;
            near = { id: d.id, x: sx, z: sz, yaw: Math.atan2(gx, gz), d: len2(sx - ax, sz - az) };
            if (!best.has(d.id)) best.set(d.id, { x, z, d2: t * t });
          }
          break;
        }
      }
    }
  }
  const out: SeaPlace[] = [];
  for (const [id, b] of best) {
    const desc = id === 'halcyon' ? halcyonSea(seed) : seaCacheFor(seed).get(id) ?? seaAt(b.x, b.z, seed);
    if (!desc) continue;
    let pick: { x: number; z: number; yaw: number } | null = null;
    let pd = Infinity;
    if (near && near.id === id) {
      pick = near;
      pd = near.d;
    }
    // toward the query point first, then the 8 compass directions
    const tx = ax - b.x;
    const tz = az - b.z;
    const tl = len2(tx, tz);
    for (let k = pick ? 8 : -1; k < 8; k++) {
      let dx: number;
      let dz: number;
      if (k < 0) {
        if (tl < 1) continue;
        dx = tx / tl;
        dz = tz / tl;
      } else {
        dx = Math.cos((k / 8) * Math.PI * 2);
        dz = Math.sin((k / 8) * Math.PI * 2);
      }
      yield;
      const sh = marchShore(b.x, b.z, dx, dz, 60000, seed);
      if (!sh || !sameSea(desc, sh.lx, sh.lz, seed)) continue;
      const d = len2(sh.x - ax, sh.z - az);
      if (d < pd) {
        pd = d;
        pick = sh;
      }
      if (k < 0) break; // the direct shore toward the query point is the one we want
    }
    if (!pick) continue;
    out.push({ ...desc, shoreX: pick.x, shoreZ: pick.z, shoreYaw: pick.yaw, dist: pd });
  }
  out.sort((a, b) => a.dist - b.dist);
  out.length = Math.min(out.length, max);
  listCache.set(key, out);
  return out;
}

/**
 * Walk from a sea point (wx, wz) toward (tx, tz) until land: returns a point ~25 m inland and the yaw facing the
 * water. If the target is itself in that sea, walks along the shallowest direction instead.
 */
export function shoreToward(wx: number, wz: number, tx: number, tz: number, seed = CONFIG.game.seed): { x: number; z: number; yaw: number } {
  let dx = tx - wx;
  let dz = tz - wz;
  let L = len2(dx, dz);
  if (L < 1) {
    // the query point is in the sea: head up the distance gradient (toward the nearest shore)
    const e = 60;
    const cx = seaSigned(wx + e, wz, seed, LST).c - seaSigned(wx - e, wz, seed, LST).c;
    const cz = seaSigned(wx, wz + e, seed, LST).c - seaSigned(wx, wz - e, seed, LST).c;
    dx = cx;
    dz = cz;
    L = len2(dx, dz) || 1;
  }
  dx /= L;
  dz /= L;
  // coarse march then bisection on the shoreline
  let a = 0;
  let b = -1;
  const lim = Math.max(L, 1) + 60000;
  for (let s = 200; s < lim; s += 200) {
    if (seaSigned(wx + dx * s, wz + dz * s, seed, LST).c > 0) {
      b = s;
      a = s - 200;
      break;
    }
  }
  if (b < 0) return { x: wx, z: wz, yaw: Math.atan2(-dx, -dz) };
  for (let k = 0; k < 8; k++) {
    const m = (a + b) / 2;
    if (seaSigned(wx + dx * m, wz + dz * m, seed, LST).c > 0) b = m;
    else a = m;
  }
  const s = b + 25;
  // yaw 0 faces +Z: facing the water = direction (-dx, -dz)
  return { x: wx + dx * s, z: wz + dz * s, yaw: Math.atan2(-dx, -dz) };
}
