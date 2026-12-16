import { CONFIG } from '../../config';
import { fetchCorridors } from './carve';
import { radiusAlong } from './field';
import { newSeaInfo, seaSigned } from './geo';
import { hash2 } from './noise';

/**
 * W02 · The ring-border seam: a broken line of fractured rock spires (70–280 m) every ~500 m along each weirdness
 * border from `CONFIG.terrain.rings.seam.from` (1 = the 120 km threshold into the uncanny) outward, scattered across
 * the border line (± seam.scatter / 2). PURE + deterministic (ABSOLUTE, seeded; salts 1700–1739), cached per spire. Spires never stand in
 * the sea or on a highway corridor. W06 may later swap the look; the placement stays.
 */

export interface SeamSpire {
  /** border·1e6 + index (stable id). */
  key: number;
  /** Border index: the spire stands where ring `border` meets ring `border + 1`. */
  border: number;
  /** ABSOLUTE base centre. */
  ax: number;
  az: number;
  /** Height and base radius (m). */
  h: number;
  r: number;
  yaw: number;
  /** Lean (rad) about X and Z. */
  leanX: number;
  leanZ: number;
}

const cache = new Map<number, SeamSpire | null>();
let cacheSeed = NaN;
const SEA = newSeaInfo();

/** Spires around border b (one per `spacing` m of circumference). */
export function seamCount(b: number): number {
  const R = CONFIG.terrain.rings;
  return Math.max(8, Math.round((2 * Math.PI * R.radii[b]) / Math.max(50, R.seam.spacing)));
}

function compute(b: number, i: number, N: number, seed: number): SeamSpire | null {
  const R = CONFIG.terrain.rings;
  const S = R.seam;
  const salt = 1700 + 10 * b;
  // gaps: a broken line reads better than a fence
  if (hash2(seed, i, b, salt + 9) < 0.12) return null;
  const th = ((i + 0.5 + 0.7 * (hash2(seed, i, b, salt) - 0.5)) * 2 * Math.PI) / N;
  // scattered across the border line (± scatter/2, at most 70 % of the blend band): a broken line, not a field
  const spread = Math.min(R.widths[b] * 0.7, S.scatter);
  const target = R.radii[b] + (hash2(seed, i, b, salt + 1) - 0.5) * spread;
  const rho = radiusAlong(th, target, seed);
  const x = Math.sin(th) * rho;
  const z = -Math.cos(th) * rho;
  const h = S.minH + (S.maxH - S.minH) * Math.pow(hash2(seed, i, b, salt + 2), 1.7);
  const r = h * (0.09 + 0.05 * hash2(seed, i, b, salt + 3));
  if (seaSigned(x, z, seed, SEA).c < r + 30) return null;
  // keep the highways clear
  const pad = r + 40;
  const segs = fetchCorridors(x - pad, z - pad, x + pad, z + pad);
  for (const g of segs) {
    const dx = g.bx - g.ax;
    const dz = g.bz - g.az;
    const len2 = dx * dx + dz * dz;
    let t = len2 > 1e-9 ? ((x - g.ax) * dx + (z - g.az) * dz) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = g.ax + dx * t - x;
    const pz = g.az + dz * t - z;
    if (Math.sqrt(px * px + pz * pz) - g.halfWidth < r + 25) return null;
  }
  const lean = (hash2(seed, i, b, salt + 4) - 0.5) * 0.24;
  const ld = hash2(seed, i, b, salt + 5) * 2 * Math.PI;
  return { key: b * 1e6 + i, border: b, ax: x, az: z, h, r, yaw: hash2(seed, i, b, salt + 6) * 2 * Math.PI, leanX: lean * Math.cos(ld), leanZ: lean * Math.sin(ld) };
}

/** Spire i of border b (null: a gap, sea or road there). Cached. */
export function seamSpire(b: number, i: number, seed = CONFIG.game.seed): SeamSpire | null {
  if (seed !== cacheSeed || cache.size > 8000) {
    cache.clear();
    cacheSeed = seed;
  }
  const N = seamCount(b);
  const ii = ((i % N) + N) % N;
  const key = b * 1e6 + ii;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const res = compute(b, ii, N, seed);
  cache.set(key, res);
  return res;
}

// ─────────────────────────────── worker blocks ───────────────────────────────

/** Spires per worker job (16 × 500 m ≈ 8 km of border). */
export const SEAM_BLOCK = 16;
/** Floats per spire in a block: ax, az, h, r, yaw, leanX, leanZ, valid. */
export const SEAM_STRIDE = 8;

export interface SeamBlockData {
  b: number;
  blk: number;
  data: Float64Array;
}

/** Spires blk·16 … blk·16 + 15 of border b (terrain worker job 'seam': the corridor checks stay off the main thread). */
export function buildSeamBlock(b: number, blk: number, seed: number): SeamBlockData {
  const data = new Float64Array(SEAM_BLOCK * SEAM_STRIDE);
  const N = seamCount(b);
  for (let k = 0; k < SEAM_BLOCK; k++) {
    const i = blk * SEAM_BLOCK + k;
    const o = k * SEAM_STRIDE;
    if (i >= N) continue;
    const sp = seamSpire(b, i, seed);
    if (!sp) continue;
    data[o] = sp.ax;
    data[o + 1] = sp.az;
    data[o + 2] = sp.h;
    data[o + 3] = sp.r;
    data[o + 4] = sp.yaw;
    data[o + 5] = sp.leanX;
    data[o + 6] = sp.leanZ;
    data[o + 7] = 1;
  }
  return { b, blk, data };
}

/** Drop the cache (seed / config change). */
export function resetSeam(): void {
  cache.clear();
}

/**
 * Spires within `radius` of an ABSOLUTE point, nearest index first, into `out` (references into the cache: don't
 * mutate). At most `maxNew` uncached spires are computed per call (each costs a corridor query); returns how many
 * were left for later (0 = complete).
 */
export function seamNear(ax: number, az: number, radius: number, out: SeamSpire[], maxNew = Infinity, seed = CONFIG.game.seed): number {
  out.length = 0;
  const R = CONFIG.terrain.rings;
  const from = Math.max(0, Math.min(3, R.seam.from | 0));
  const r = Math.sqrt(ax * ax + az * az);
  const thc = Math.atan2(ax, -az);
  let left = 0;
  let budget = maxNew;
  if (seed !== cacheSeed) seamSpire(from, 0, seed); // resets the cache for this seed
  for (let b = from; b <= 3; b++) {
    const Rb = R.radii[b];
    const spread = R.widths[b] + R.warpMax;
    if (Math.abs(r - Rb) > radius + spread) continue;
    const N = seamCount(b);
    const dth = (2 * Math.PI) / N;
    const rhoMin = Math.max(1500, Math.min(r, Rb - spread));
    const hw = Math.min(Math.PI, (1.6 * (radius + 1500)) / rhoMin);
    const ic = Math.round(thc / dth);
    const nHalf = Math.min(Math.ceil(hw / dth) + 1, Math.floor(N / 2));
    for (let s = 0; s <= 2 * nHalf; s++) {
      const off = s === 0 ? 0 : s % 2 ? (s + 1) / 2 : -s / 2;
      if (2 * Math.abs(off) > N || (off < 0 && -2 * off >= N)) continue;
      const ii = (((ic + off) % N) + N) % N;
      const key = b * 1e6 + ii;
      let sp = cache.get(key);
      if (sp === undefined) {
        if (budget <= 0) {
          left++;
          continue;
        }
        budget--;
        sp = seamSpire(b, ii, seed);
      }
      if (!sp) continue;
      const dx = sp.ax - ax;
      const dz = sp.az - az;
      if (dx * dx + dz * dz <= radius * radius) out.push(sp);
    }
  }
  return left;
}
