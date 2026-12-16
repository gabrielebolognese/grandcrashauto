import { CONFIG } from '../../config';
import { newSeaInfo, seaSigned } from '../../terrain/gen/geo';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { FERRY, LINK, lakeLayout } from './gen';
import { len2 } from '../../core/math';

/**
 * B01 · The Halcyon ferry lane (O01 lane record until O01's `shippingInRect` owns it): from the city terminal berth
 * straight out 700 m, across the Halcyon Sea to the lowest, cliff-free landing on the far shore within ±36° of due
 * south, then into the far berth. Pure function of the seed (ABSOLUTE), computed once on the main thread (~20 ms:
 * terrain heights validate that the lane misses islets and shallows), cached.
 */

export interface FarLanding {
  /** Ferry centre when docked at the far berth. */
  ax: number;
  az: number;
  /** Shore crossing point and the far pier's hinge (ABSOLUTE). */
  shoreX: number;
  shoreZ: number;
  hingeX: number;
  hingeZ: number;
  /** Unit direction city → far shore (x, z). */
  dx: number;
  dz: number;
  /** Bearing (deg, 0 = north) of the crossing. */
  bearing: number;
  /** Ground height ~30 m inland (the far pier's land end). */
  landY: number;
}

export interface FerryLane {
  seed: number;
  /** Dense centreline (ABSOLUTE), ~20 m apart, city berth → far berth. */
  xs: Float64Array;
  zs: Float64Array;
  /** Arc length at each point (m). */
  s: Float64Array;
  len: number;
  far: FarLanding | null;
}

const INFO = newInfo();
const SI = newSeaInfo();
let cache: FerryLane | null = null;

const FAR_PIER = 110; // m from the far shore to the far linkspan hinge

function ground(ax: number, az: number, seed: number): number {
  return sampleTerrain(ax, az, INFO, seed);
}

export function ferryLane(seed = CONFIG.game.seed): FerryLane {
  if (cache && cache.seed === seed) return cache;
  const T = lakeLayout(seed).terminal;
  const bx = T.berthX;
  const bz = T.berthZ;
  const ex = bx;
  const ez = bz + 700;
  type Cand = { deg: number; d: number; dx: number; dz: number; sx: number; sz: number; score: number; landY: number };
  const cands: Cand[] = [];
  for (let deg = -36; deg <= 36; deg += 3) {
    const brg = ((180 + deg) * Math.PI) / 180;
    const dx = Math.sin(brg);
    const dz = -Math.cos(brg);
    let hit = -1;
    for (let d = 4000; d <= 34000; d += 150) {
      if (seaSigned(ex + dx * d, ez + dz * d, seed, SI).c > 0) {
        hit = d;
        break;
      }
    }
    if (hit < 0) continue;
    let lo = hit - 150;
    let hi = hit;
    for (let k = 0; k < 9; k++) {
      const mid = (lo + hi) / 2;
      if (seaSigned(ex + dx * mid, ez + dz * mid, seed, SI).c > 0) hi = mid;
      else lo = mid;
    }
    const sx = ex + dx * hi;
    const sz = ez + dz * hi;
    seaSigned(sx + dx * 30, sz + dz * 30, seed, SI);
    const cliff = SI.cliff;
    const high = SI.high;
    const landY = ground(sx + dx * 30, sz + dz * 30, seed);
    const hIn = ground(sx + dx * 140, sz + dz * 140, seed);
    const score = Math.abs(deg) * 25 + cliff * 5000 + high * 9000 + Math.max(0, landY - 3) * 300 + Math.max(0, hIn - 10) * 120 + Math.max(0, hi - 22000) * 0.4;
    cands.push({ deg, d: hi, dx, dz, sx, sz, score, landY });
  }
  cands.sort((a, b) => a.score - b.score);

  // the first candidate whose lane is clear of islets / shallows (centre + both traffic sides). O02: islands keep a
  // corridor clear due south of the terminal (deg 0), so that line is always tried before the blind fallback
  let pick: Cand | null = null;
  const zero = cands.find((c) => c.deg === 0) ?? null;
  const tries = cands.slice(0, 8);
  if (zero && !tries.includes(zero)) tries.push(zero);
  for (const c of tries) {
    const fxC = c.sx - c.dx * (FAR_PIER + LINK.len + FERRY.len / 2 + 0.6);
    const fzC = c.sz - c.dz * (FAR_PIER + LINK.len + FERRY.len / 2 + 0.6);
    const ax = fxC - c.dx * 700;
    const az = fzC - c.dz * 700;
    if (clear(ex, ez, ax, az, seed, -7) && clear(ax, az, fxC, fzC, seed, -3)) {
      pick = c;
      break;
    }
  }
  if (!pick && cands.length) pick = zero ?? cands[0];

  const pts: number[] = [bx, bz, ex, ez];
  let far: FarLanding | null = null;
  if (pick) {
    const back = FAR_PIER + LINK.len + FERRY.len / 2 + 0.6;
    const fx = pick.sx - pick.dx * back;
    const fz = pick.sz - pick.dz * back;
    pts.push(fx - pick.dx * 700, fz - pick.dz * 700, fx, fz);
    far = {
      ax: fx,
      az: fz,
      shoreX: pick.sx,
      shoreZ: pick.sz,
      hingeX: pick.sx - pick.dx * FAR_PIER,
      hingeZ: pick.sz - pick.dz * FAR_PIER,
      dx: pick.dx,
      dz: pick.dz,
      bearing: 180 + pick.deg,
      landY: pick.landY,
    };
  } else {
    pts.push(ex, ez + 19000); // no far shore found (odd seed): the ferries turn around 20 km out
  }
  cache = densify(seed, filleted(pts, 420), far);
  return cache;
}

/** Every 70 m along a→b (and ±90 m to the side) the sea floor is deeper than `minDepth` (negative m). */
function clear(ax: number, az: number, bx: number, bz: number, seed: number, minDepth: number): boolean {
  const len = len2(bx - ax, bz - az);
  if (len < 1) return true;
  const ux = (bx - ax) / len;
  const uz = (bz - az) / len;
  for (let d = 0; d <= len; d += 70) {
    const x = ax + ux * d;
    const z = az + uz * d;
    for (const o of [0, -90, 90]) if (ground(x - uz * o, z + ux * o, seed) > minDepth) return false;
  }
  return true;
}

/** Round every inner corner of the polyline with an arc of radius R (sampled every ~15 m). */
function filleted(p: number[], R: number): number[] {
  const n = p.length / 2;
  if (n < 3) return p.slice();
  const out: number[] = [p[0], p[1]];
  for (let i = 1; i < n - 1; i++) {
    const x0 = p[2 * i - 2], z0 = p[2 * i - 1];
    const x1 = p[2 * i], z1 = p[2 * i + 1];
    const x2 = p[2 * i + 2], z2 = p[2 * i + 3];
    const l0 = len2(x1 - x0, z1 - z0) || 1;
    const l1 = len2(x2 - x1, z2 - z1) || 1;
    const ux = (x1 - x0) / l0, uz = (z1 - z0) / l0;
    const vx = (x2 - x1) / l1, vz = (z2 - z1) / l1;
    const cos = Math.max(-1, Math.min(1, ux * vx + uz * vz));
    const turn = Math.acos(cos);
    if (turn < 0.01) {
      out.push(x1, z1);
      continue;
    }
    const t = Math.min(R * Math.tan(turn / 2), l0 * 0.45, l1 * 0.45);
    const r = t / Math.tan(turn / 2);
    const ax = x1 - ux * t, az = z1 - uz * t;
    // arc centre: left or right of the incoming direction
    const cross = ux * vz - uz * vx;
    const nx = cross > 0 ? -uz : uz;
    const nz = cross > 0 ? ux : -ux;
    const cx = ax + nx * r, cz = az + nz * r;
    const a0 = Math.atan2(az - cz, ax - cx);
    const steps = Math.max(2, Math.ceil((turn * r) / 15));
    const sgn = cross > 0 ? 1 : -1;
    for (let k = 0; k <= steps; k++) {
      const a = a0 + sgn * turn * (k / steps);
      out.push(cx + Math.cos(a) * r, cz + Math.sin(a) * r);
    }
  }
  out.push(p[2 * n - 2], p[2 * n - 1]);
  return out;
}

/** Resample to ~20 m spacing with cumulative arc length. */
function densify(seed: number, p: number[], far: FarLanding | null): FerryLane {
  const xs: number[] = [p[0]];
  const zs: number[] = [p[1]];
  for (let i = 1; i < p.length / 2; i++) {
    const x0 = p[2 * i - 2], z0 = p[2 * i - 1];
    const x1 = p[2 * i], z1 = p[2 * i + 1];
    const l = len2(x1 - x0, z1 - z0);
    const k = Math.max(1, Math.ceil(l / 20));
    for (let j = 1; j <= k; j++) {
      xs.push(x0 + ((x1 - x0) * j) / k);
      zs.push(z0 + ((z1 - z0) * j) / k);
    }
  }
  const s = new Float64Array(xs.length);
  for (let i = 1; i < xs.length; i++) s[i] = s[i - 1] + len2(xs[i] - xs[i - 1], zs[i] - zs[i - 1]);
  return { seed, xs: Float64Array.from(xs), zs: Float64Array.from(zs), s, len: s[s.length - 1], far };
}

/** Point + unit tangent on the centreline at arc length s (clamped). */
export function laneAt(L: FerryLane, s: number, out: { x: number; z: number; tx: number; tz: number }): typeof out {
  const n = L.xs.length;
  if (s <= 0) {
    out.x = L.xs[0];
    out.z = L.zs[0];
    s = 0;
  }
  if (s >= L.len) s = L.len;
  // binary search the segment
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (L.s[mid] <= s) lo = mid;
    else hi = mid;
  }
  const seg = L.s[hi] - L.s[lo] || 1;
  const t = (s - L.s[lo]) / seg;
  out.x = L.xs[lo] + (L.xs[hi] - L.xs[lo]) * t;
  out.z = L.zs[lo] + (L.zs[hi] - L.zs[lo]) * t;
  const dx = L.xs[hi] - L.xs[lo];
  const dz = L.zs[hi] - L.zs[lo];
  const dl = len2(dx, dz) || 1;
  out.tx = dx / dl;
  out.tz = dz / dl;
  return out;
}
