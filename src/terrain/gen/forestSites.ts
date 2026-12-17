import { hash2 } from './noise';

/**
 * B03 · Temperate forest sites (PURE, worker-safe, ABSOLUTE metres, deterministic from the seed):
 *  - fire LOOKOUT towers on hilltops: one candidate per 2.5 km cell (the highest dry, flat-topped forest point of a
 *    4 × 4 sample grid, hill-climbed to the top);
 *  - LOGGING CAMPS on gentle forest slopes (5–15°) with a fall below them for the log chute, preferring a road at its
 *    foot: one candidate per 4 km cell. Camp space: +Z = downhill (the chute), +X = its left.
 * Sites keep to the middle 70 % of their cell (their footprints never cross into a neighbour), so a point only
 * checks its own cell. Memoized per cell.
 *
 * NO imports beyond noise: the forest def imports this file while the biome registry is still initialising. The
 * terrain queries come through a sampler that `forestSitesSampler.ts` installs (the worker's scatter / tile builders
 * and the live module src/features/biome-forest import it); without one every cell is empty.
 */

export interface SiteProbe {
  /** Ground height (m), natural + road carving. */
  h: number;
  /** The forest is the dominant biome here. */
  forest: boolean;
  /** Water under or right next to the point (sea, lake, river channel). */
  wet: boolean;
  /** Distance to the city / airport flat zones (m). */
  flat: number;
  /** Distance to the nearest highway corridor's paved edge (m, 1e9 = none near). */
  road: number;
}
export type SiteSampler = (ax: number, az: number, out: SiteProbe, wantRoad: boolean) => void;

let SAMPLER: SiteSampler | null = null;
/** Installed by forestSitesSampler.ts (it imports height / field / carve: the registry must be ready). */
export function setForestSiteSampler(fn: SiteSampler | null): void {
  SAMPLER = fn;
  LOOK.clear();
  CAMPS.clear();
}
export const hasForestSiteSampler = (): boolean => SAMPLER !== null;
/** Forget every computed site (height caches reset: a forced biome / new generation moves the forest). */
export function resetForestSites(): void {
  LOOK.clear();
  CAMPS.clear();
}

export const FOREST_SITES = {
  lookout: { cell: 2500, chance: 0.85, salt: 4101, minH: 90, clear: 14 },
  camp: { cell: 4000, chance: 0.9, salt: 4201, clear: 46, chuteLen: 66, chuteHalfW: 9, chuteStart: 5 },
} as const;

export interface LookoutSite {
  key: string;
  i: number;
  j: number;
  /** Base (ABSOLUTE x/z, ground y). */
  x: number;
  y: number;
  z: number;
  yaw: number;
}
export interface CampSite {
  key: string;
  i: number;
  j: number;
  x: number;
  y: number;
  z: number;
  /** Camp yaw: +Z (downhill, the chute) = (sin yaw, cos yaw). */
  yaw: number;
  /** Ground slope at the yard (rise / run) and the fall along the chute (m over chuteLen). */
  slope: number;
  fall: number;
  /** A road below: distance from the chute foot to the paved edge (m, 1e9 = none). */
  road: number;
}

const P: SiteProbe = { h: 0, forest: false, wet: false, flat: 0, road: 1e9 };
const LOOK = new Map<number, LookoutSite | null>();
const CAMPS = new Map<number, CampSite | null>();
const ck = (i: number, j: number) => (i + 32768) * 65536 + (j + 32768);
function trim(m: Map<number, unknown>): void {
  if (m.size > 4096) m.clear();
}

function probe(ax: number, az: number, road = false): SiteProbe {
  SAMPLER!(ax, az, P, road);
  return P;
}

/** Already computed? undefined = not yet (the main thread computes ≤ 1 new cell per frame), else the site or null. */
export function peekLookout(i: number, j: number): LookoutSite | null | undefined {
  return SAMPLER ? LOOK.get(ck(i, j)) : null;
}
export function peekCamp(i: number, j: number): CampSite | null | undefined {
  return SAMPLER ? CAMPS.get(ck(i, j)) : null;
}

/** Run a step generator to its end now (the synchronous site functions). */
function drainSteps<T>(g: Generator<void, T, void>): T {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/** The lookout of cell (i, j), or null. */
export function lookoutSite(i: number, j: number, seed: number): LookoutSite | null {
  const have = LOOK.get(ck(i, j));
  if (have !== undefined) return have;
  if (!SAMPLER) return null;
  return drainSteps(lookoutSiteSteps(i, j, seed));
}

/**
 * `lookoutSite` as steps (ASK-T1-mxr31ek4: main-thread place searches in ≤ 2 ms ctx.tasks slices): yields every few
 * terrain probes. Same result, memoized the same way.
 */
export function* lookoutSiteSteps(i: number, j: number, seed: number): Generator<void, LookoutSite | null, void> {
  const k = ck(i, j);
  const have = LOOK.get(k);
  if (have !== undefined) return have;
  if (!SAMPLER) return null;
  trim(LOOK);
  const C = FOREST_SITES.lookout;
  let best: LookoutSite | null = null;
  if (hash2(seed, i, j, C.salt) < C.chance) {
    // the highest dry forest point of a 4×4 grid in the cell's middle 60 %
    let bx = 0, bz = 0, bh = -1e9;
    for (let v = 0; v < 4; v++) {
      for (let u = 0; u < 4; u++) {
        const ax = (i + 0.2 + 0.6 * ((u + hash2(seed, i * 4 + u, j * 4 + v, C.salt + 1)) / 4)) * C.cell;
        const az = (j + 0.2 + 0.6 * ((v + hash2(seed, i * 4 + u, j * 4 + v, C.salt + 2)) / 4)) * C.cell;
        const p = probe(ax, az);
        if (!p.forest || p.wet || p.flat < 600 || p.h < C.minH) continue;
        if (p.h > bh) {
          bh = p.h;
          bx = ax;
          bz = az;
        }
      }
      yield;
    }
    if (bh > -1e9) {
      // climb to the top (30 m steps, 8 neighbours), staying inside the cell's middle 70 %
      const lo0 = (i + 0.15) * C.cell, hi0 = (i + 0.85) * C.cell;
      const lo1 = (j + 0.15) * C.cell, hi1 = (j + 0.85) * C.cell;
      for (let it = 0; it < 10; it++) {
        let nx = bx, nz = bz, nh = bh;
        for (let d = 0; d < 8; d++) {
          const a = (d / 8) * Math.PI * 2;
          const ax = Math.min(hi0, Math.max(lo0, bx + Math.cos(a) * 30));
          const az = Math.min(hi1, Math.max(lo1, bz + Math.sin(a) * 30));
          const p = probe(ax, az);
          if (p.forest && !p.wet && p.h > nh) {
            nh = p.h;
            nx = ax;
            nz = az;
          }
        }
        if (nh <= bh + 0.05) break;
        bx = nx;
        bz = nz;
        bh = nh;
        yield;
      }
      // flat enough on top for the legs (± 7 m) and off the roads
      let ok = true;
      for (let d = 0; d < 4 && ok; d++) {
        const a = (d / 4) * Math.PI * 2 + 0.4;
        const p = probe(bx + Math.cos(a) * 7, bz + Math.sin(a) * 7);
        if (Math.abs(p.h - bh) > 3.2 || p.wet) ok = false;
      }
      if (ok) {
        yield;
        const p = probe(bx, bz, true);
        if (p.road < 30) ok = false;
      }
      if (ok) best = { key: `${i}_${j}`, i, j, x: bx, y: bh, z: bz, yaw: hash2(seed, i, j, C.salt + 3) * Math.PI * 2 };
    }
  }
  LOOK.set(k, best);
  return best;
}

/** The logging camp of cell (i, j), or null. */
export function campSite(i: number, j: number, seed: number): CampSite | null {
  const have = CAMPS.get(ck(i, j));
  if (have !== undefined) return have;
  if (!SAMPLER) return null;
  return drainSteps(campSiteSteps(i, j, seed));
}

/** `campSite` as steps (ASK-T1-mxr31ek4): yields after every candidate that got past its first probe. */
export function* campSiteSteps(i: number, j: number, seed: number): Generator<void, CampSite | null, void> {
  const k = ck(i, j);
  const have = CAMPS.get(k);
  if (have !== undefined) return have;
  if (!SAMPLER) return null;
  trim(CAMPS);
  const C = FOREST_SITES.camp;
  let best: CampSite | null = null;
  let bestScore = -1e9;
  if (hash2(seed, i, j, C.salt) < C.chance) {
    for (let c = 0; c < 14; c++) {
      const ax = (i + 0.18 + 0.64 * hash2(seed, i * 16 + c, j, C.salt + 1)) * C.cell;
      const az = (j + 0.18 + 0.64 * hash2(seed, i, j * 16 + c, C.salt + 2)) * C.cell;
      const p = probe(ax, az);
      if (!p.forest || p.wet || p.flat < 900 || p.h < 12) continue;
      const h0 = p.h; // read before the yield: probe() answers in one shared object
      yield;
      const hx = probe(ax + 10, az).h;
      const hz = probe(ax, az + 10).h;
      const gx = (hx - h0) / 10;
      const gz = (hz - h0) / 10;
      const s = Math.sqrt(gx * gx + gz * gz);
      if (s < 0.08 || s > 0.27) continue; // a yard of 5–15°
      const dx = -gx / s;
      const dz = -gz / s;
      // the chute needs a real fall below the yard, dry all the way, and a flat-ish yard behind it
      const L = C.chuteStart + C.chuteLen;
      yield;
      const foot = probe(ax + dx * L, az + dz * L, true);
      if (foot.wet || !(h0 - foot.h > 9)) continue;
      const fall = h0 - foot.h;
      const road = foot.road;
      const mid = probe(ax + dx * L * 0.5, az + dz * L * 0.5);
      if (mid.wet) continue;
      const back = probe(ax - dx * 28, az - dz * 28);
      if (back.wet || Math.abs(back.h - (h0 + s * 28)) > 7) continue;
      yield;
      const yard = probe(ax, az, true);
      if (yard.road < C.clear + 6) continue; // the camp keeps off the highway (its chute points at one)
      // score: a road at the foot of the chute, a good fall, a gentle yard
      const score = (road < 60 ? 3 : road < 160 ? 2 : 0) + Math.min(2, fall / 25) - Math.abs(s - 0.17) * 6;
      if (score > bestScore) {
        bestScore = score;
        best = { key: `${i}_${j}`, i, j, x: ax, y: h0, z: az, yaw: Math.atan2(dx, dz), slope: s, fall, road };
      }
    }
  }
  CAMPS.set(k, best);
  return best;
}

/** Lookouts with a base inside the rect (ABSOLUTE), appended to `out`. */
export function lookoutsInRect(x0: number, z0: number, x1: number, z1: number, seed: number, out: LookoutSite[]): LookoutSite[] {
  const L = FOREST_SITES.lookout.cell;
  for (let j = Math.floor(z0 / L); j <= Math.floor(z1 / L); j++) {
    for (let i = Math.floor(x0 / L); i <= Math.floor(x1 / L); i++) {
      const s = lookoutSite(i, j, seed);
      if (s && s.x >= x0 && s.x <= x1 && s.z >= z0 && s.z <= z1) out.push(s);
    }
  }
  return out;
}

/** Camps with a yard inside the rect (ABSOLUTE), appended to `out`. */
export function campsInRect(x0: number, z0: number, x1: number, z1: number, seed: number, out: CampSite[]): CampSite[] {
  const L = FOREST_SITES.camp.cell;
  for (let j = Math.floor(z0 / L); j <= Math.floor(z1 / L); j++) {
    for (let i = Math.floor(x0 / L); i <= Math.floor(x1 / L); i++) {
      const s = campSite(i, j, seed);
      if (s && s.x >= x0 && s.x <= x1 && s.z >= z0 && s.z <= z1) out.push(s);
    }
  }
  return out;
}

/** A point in camp space (x across, z downhill) → ABSOLUTE x/z into out[0], out[1]. */
export function campToWorld(c: CampSite, lx: number, lz: number, out: number[]): number[] {
  const s = Math.sin(c.yaw);
  const co = Math.cos(c.yaw);
  // camp +Z = (sin yaw, cos yaw), camp +X = (cos yaw, −sin yaw)
  out[0] = c.x + lx * co + lz * s;
  out[1] = c.z - lx * s + lz * co;
  return out;
}

/**
 * Scatter clearance at an ABSOLUTE point: 0 inside a lookout clearing / camp yard / along a chute, 1 away from
 * them (a soft 10 m edge). Cheap after the first call per cell (memo).
 */
export function forestClear(ax: number, az: number, seed: number): number {
  if (!SAMPLER) return 1;
  let v = 1;
  const LC = FOREST_SITES.lookout;
  const lk = lookoutSite(Math.floor(ax / LC.cell), Math.floor(az / LC.cell), seed);
  if (lk) {
    const dx = ax - lk.x, dz = az - lk.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d < LC.clear + 10) v = Math.min(v, Math.max(0, (d - LC.clear) / 10));
  }
  const CC = FOREST_SITES.camp;
  const cp = campSite(Math.floor(ax / CC.cell), Math.floor(az / CC.cell), seed);
  if (cp) {
    const dx = ax - cp.x, dz = az - cp.z;
    const d2 = dx * dx + dz * dz;
    const R = CC.clear + 10;
    if (d2 < (R + CC.chuteStart + CC.chuteLen) * (R + CC.chuteStart + CC.chuteLen)) {
      const d = Math.sqrt(d2);
      if (d < R) v = Math.min(v, Math.max(0, (d - CC.clear) / 10));
      // along the chute (camp space)
      const s = Math.sin(cp.yaw), co = Math.cos(cp.yaw);
      const lx = dx * co - dz * s;
      const lz = dx * s + dz * co;
      if (lz > 0 && lz < CC.chuteStart + CC.chuteLen + 8) {
        const e = Math.abs(lx) - CC.chuteHalfW;
        if (e < 8) v = Math.min(v, Math.max(0, e / 8));
      }
    }
  }
  return v;
}

/** 0..1 bare-earth yard of a logging camp at an ABSOLUTE point (ground shading: packed dirt and sawdust). */
export function campYard(ax: number, az: number, seed: number): number {
  if (!SAMPLER) return 0;
  const CC = FOREST_SITES.camp;
  const cp = campSite(Math.floor(ax / CC.cell), Math.floor(az / CC.cell), seed);
  if (!cp) return 0;
  const dx = ax - cp.x, dz = az - cp.z;
  const d2 = dx * dx + dz * dz;
  const R = CC.clear;
  const L = CC.chuteStart + CC.chuteLen;
  if (d2 > (R + L + 10) * (R + L + 10)) return 0;
  const d = Math.sqrt(d2);
  let v = d < R ? 1 - Math.max(0, (d - (R - 12)) / 12) : 0;
  const s = Math.sin(cp.yaw), co = Math.cos(cp.yaw);
  const lx = dx * co - dz * s;
  const lz = dx * s + dz * co;
  if (lz > 0 && lz < L + 4) v = Math.max(v, 1 - Math.max(0, (Math.abs(lx) - (CC.chuteHalfW - 1)) / 4));
  return Math.min(1, Math.max(0, v));
}
