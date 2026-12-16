import { CONFIG } from '../../config';
import { newSeaInfo, seaSigned } from './geo';
import { newInfo, sampleTerrain } from './height';
import { len2 } from '../../core/math';

/**
 * W01 · coast sites derived from the sea field. PURE + worker-safe, ABSOLUTE coordinates, memoized per cell.
 *  - Cliff collapse zones: every ~128 m of shoreline whose cliffiness ≥ 0.6 and whose lip stands ≥ 25 m above the
 *    water. A big blast on the lip (or a plane impact) can drop a 60–200 m slab into the sea (E05 landslides, F09 spray,
 *    W06 runtime craters consume these).
 *  - Narrows: places where two stretches of water come within 600 m — an ISTHMUS (a neck of land between them: R01
 *    puts a causeway / canal there) or a STRAIT (a narrow water channel: ships queue through it, cars cross on top).
 */

export interface CliffZone {
  /** shoreline point (ABSOLUTE) */
  x: number;
  z: number;
  /** unit normal pointing out to sea */
  nx: number;
  nz: number;
  /** shoreline length this zone stands for (m) */
  length: number;
  /** lip height above the water (m) */
  height: number;
  /** 0..1 cliffiness */
  cliff: number;
  /** stable id "cz:<i>:<j>:<k>" */
  id: string;
}

export interface NarrowsSite {
  x: number;
  z: number;
  /** unit axis of the passage across the narrows (from one water body / land side to the other) */
  ax: number;
  az: number;
  /** land span (isthmus) or water span (strait), m */
  width: number;
  kind: 'isthmus' | 'strait';
  id: string;
}

const SEA = newSeaInfo();
const INFO = newInfo();
const c = (x: number, z: number, seed: number) => seaSigned(x, z, seed, SEA).c;

// ─────────────────────────────── cliff zones ───────────────────────────────

const CLIFF_CELL = 1024;
const CLIFF_STEP = 128;
const cliffCache = new Map<number, CliffZone[]>();
let cliffSeed = NaN;

function cliffCell(i: number, j: number, seed: number): CliffZone[] {
  if (cliffSeed !== seed || cliffCache.size > 3000) {
    cliffCache.clear();
    cliffSeed = seed;
  }
  const key = i * 100003 + j;
  const hit = cliffCache.get(key);
  if (hit) return hit;
  const out: CliffZone[] = [];
  const x0 = i * CLIFF_CELL;
  const z0 = j * CLIFF_CELL;
  const n = CLIFF_CELL / CLIFF_STEP;
  let k = 0;
  for (let b = 0; b < n; b++) {
    for (let a = 0; a < n; a++) {
      const x = x0 + a * CLIFF_STEP;
      const z = z0 + b * CLIFF_STEP;
      const c00 = c(x, z, seed);
      if (c00 > 600 || c00 < -600) continue; // far from any shore
      const c10 = c(x + CLIFF_STEP, z, seed);
      const c01 = c(x, z + CLIFF_STEP, seed);
      // one zone per grid cell edge the shoreline crosses (x edge first, then z edge)
      let sx = NaN;
      let sz = NaN;
      if ((c00 < 0) !== (c10 < 0)) {
        const t = c00 / (c00 - c10);
        sx = x + t * CLIFF_STEP;
        sz = z;
      } else if ((c00 < 0) !== (c01 < 0)) {
        const t = c00 / (c00 - c01);
        sx = x;
        sz = z + t * CLIFF_STEP;
      }
      if (sx !== sx) continue;
      const S = seaSigned(sx, sz, seed, SEA);
      if (S.cliff < 0.6) continue;
      const e = 30;
      let gx = c(sx + e, sz, seed) - c(sx - e, sz, seed);
      let gz = c(sx, sz + e, seed) - c(sx, sz - e, seed);
      const gl = len2(gx, gz) || 1;
      gx /= gl;
      gz /= gl;
      // lip: ~50 m inland of the waterline
      const lip = sampleTerrain(sx + gx * 50, sz + gz * 50, INFO, seed) - CONFIG.world.waterLevel;
      if (lip < 25) continue;
      out.push({ x: sx, z: sz, nx: -gx, nz: -gz, length: CLIFF_STEP, height: lip, cliff: S.cliff, id: `cz:${i}:${j}:${k++}` });
    }
  }
  cliffCache.set(key, out);
  return out;
}

/** Crumbling-cliff zones whose shoreline point lies in the ABSOLUTE rectangle. */
export function cliffZonesInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: CliffZone[] = []): CliffZone[] {
  const i0 = Math.floor(minX / CLIFF_CELL);
  const i1 = Math.floor(maxX / CLIFF_CELL);
  const j0 = Math.floor(minZ / CLIFF_CELL);
  const j1 = Math.floor(maxZ / CLIFF_CELL);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      for (const zn of cliffCell(i, j, seed)) if (zn.x >= minX && zn.x <= maxX && zn.z >= minZ && zn.z <= maxZ) out.push(zn);
    }
  }
  return out;
}

// ─────────────────────────────── narrows (isthmus / strait) ───────────────────────────────

const NAR_CELL = 4096;
const NAR_STEP = 256;
const narCache = new Map<number, NarrowsSite[]>();
let narSeed = NaN;
const AXES: [number, number][] = [
  [1, 0],
  [0, 1],
  [Math.SQRT1_2, Math.SQRT1_2],
  [Math.SQRT1_2, -Math.SQRT1_2],
];

/** Span of same-sign c along ±axis through (x, z) (m), searching up to `max` each way; Infinity if it never ends. */
function span(x: number, z: number, dx: number, dz: number, land: boolean, max: number, seed: number): number {
  let total = 0;
  for (const s of [1, -1]) {
    let t = 0;
    let found = false;
    while (t < max) {
      t += 40;
      const v = c(x + dx * s * t, z + dz * s * t, seed);
      if (land ? v < 0 : v > 0) {
        found = true;
        break;
      }
    }
    if (!found) return Infinity;
    total += t;
  }
  return total;
}

function narCell(i: number, j: number, seed: number): NarrowsSite[] {
  if (narSeed !== seed || narCache.size > 2000) {
    narCache.clear();
    narSeed = seed;
  }
  const key = i * 100003 + j;
  const hit = narCache.get(key);
  if (hit) return hit;
  const found: NarrowsSite[] = [];
  const n = NAR_CELL / NAR_STEP;
  let k = 0;
  for (let b = 0; b < n; b++) {
    for (let a = 0; a < n; a++) {
      const x = i * NAR_CELL + (a + 0.5) * NAR_STEP;
      const z = j * NAR_CELL + (b + 0.5) * NAR_STEP;
      const v = c(x, z, seed);
      if (v > 320 || v < -320) continue;
      const land = v >= 0;
      for (const [dx, dz] of AXES) {
        // across the narrows: the other kind on both sides within 600 m …
        const w = span(x, z, dx, dz, land, 600, seed);
        if (w > 600) continue;
        // … and it is a bottleneck: along the passage it continues both ways and opens up to ≥ 2× wider (a neck
        // between two land masses / a channel between two open waters, not a thin spit or a dead-end inlet)
        const along = span(x, z, -dz, dx, land, 700, seed);
        if (along < 700) continue;
        let opens = true;
        for (const sgn of [1, -1]) {
          const px = x - dz * sgn * 1000;
          const pz = z + dx * sgn * 1000;
          if ((c(px, pz, seed) >= 0) !== land || span(px, pz, dx, dz, land, 1600, seed) < Math.max(1.6 * w, 800)) {
            opens = false;
            break;
          }
        }
        if (!opens) continue;
        found.push({ x, z, ax: dx, az: dz, width: w, kind: land ? 'isthmus' : 'strait', id: `nw:${i}:${j}:${k++}` });
        break;
      }
    }
  }
  // keep the narrowest site per ~1.5 km
  found.sort((p, q) => p.width - q.width);
  const out: NarrowsSite[] = [];
  for (const s of found) if (!out.some((o) => len2(o.x - s.x, o.z - s.z) < 1500)) out.push(s);
  narCache.set(key, out);
  return out;
}

/**
 * "The Narrows": places where two stretches of water come within 600 m — isthmus (land neck) or strait (water
 * channel), in the ABSOLUTE rectangle. ~4 km cells, memoized.
 */
export function straitsInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: NarrowsSite[] = []): NarrowsSite[] {
  const i0 = Math.floor(minX / NAR_CELL);
  const i1 = Math.floor(maxX / NAR_CELL);
  const j0 = Math.floor(minZ / NAR_CELL);
  const j1 = Math.floor(maxZ / NAR_CELL);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      for (const s of narCell(i, j, seed)) if (s.x >= minX && s.x <= maxX && s.z >= minZ && s.z <= maxZ) out.push(s);
    }
  }
  return out;
}
