/**
 * W06 Slice B · cave mouths (PURE, worker-safe, ABSOLUTE metres). A cave is a NOTCH CARVE: a 20–40 m wide slot cut
 * 60 m into a canyon wall down to the floor level, applied inside `sampleTerrain` (after pads, before the runtime
 * modifiers), so tiles, colliders and every height query agree; the overlay builder puts a rock roof over it (the
 * runtime part: src/terrain/overlays) so it reads as a cave and you can drive in.
 *
 * Sites: one candidate per 1.5 km cell walks onto the main canyon centreline of the red desert (relief.ts field),
 * then out to the foot of one wall; kept when the wall rises ≥ 60 m within 60 m. The site search needs the natural
 * height: height.ts passes its `rawHeight` (a closure with its own scratch), so there's no import cycle. The cache and
 * the shading test live in the leaf module notchCache.ts (the B05 def's shade reads it).
 */
import { newBiomeMix, sampleBiome } from './field';
import { hash2, noiseFor, sstep } from './noise';
import { CAVE_CELL, caveKey, CAVES, NOTCH, type CaveSite } from './notchCache';
import { CANYON_SCALE, canyonSigned } from './relief';

export type { CaveSite } from './notchCache';
export { CAVE_CELL, NOTCH, notchShade } from './notchCache';

const MIX = newBiomeMix();
const SIGNED = { s: 0, gx: 0, gz: 0 };

/**
 * The cave of a 1.5 km cell (cached; null = none). `raw(x, z)` = natural height (no lakes / pads / mods), `di` = the
 * desert's biome index (−1 = none: no caves).
 */
export function caveAtCell(i: number, j: number, seed: number, di: number, raw: (x: number, z: number) => number): CaveSite | null {
  const cache = CAVES.map;
  if (CAVES.seed !== seed || cache.size > 20000) {
    cache.clear();
    CAVES.seed = seed;
  }
  const key = caveKey(i, j);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  cache.set(key, null); // re-entrancy guard (raw() never reaches the notch, but be safe)
  let res: CaveSite | null = null;
  if (di >= 0 && hash2(seed, i, j, 6401) < 0.5) {
    const n = noiseFor(seed);
    let x = (i + 0.2 + 0.6 * hash2(seed, i, j, 6402)) * CAVE_CELL;
    let z = (j + 0.2 + 0.6 * hash2(seed, i, j, 6403)) * CAVE_CELL;
    let ok = false;
    for (let k = 0; k < 9; k++) {
      canyonSigned(n, x, z, CANYON_SCALE, SIGNED);
      const gl = Math.sqrt(SIGNED.gx * SIGNED.gx + SIGNED.gz * SIGNED.gz);
      if (gl < 1e-6) break;
      if (Math.abs(SIGNED.s) < 5) {
        ok = true;
        break;
      }
      const st = Math.max(-500, Math.min(500, SIGNED.s));
      x -= (SIGNED.gx / gl) * st;
      z -= (SIGNED.gz / gl) * st;
    }
    if (ok && Math.floor(x / CAVE_CELL) === i && Math.floor(z / CAVE_CELL) === j) {
      const m = sampleBiome(x, z, seed, MIX);
      if (m.a === di && m.t + m.u < 0.08) {
        const gl = Math.sqrt(SIGNED.gx * SIGNED.gx + SIGNED.gz * SIGNED.gz) || 1;
        const side = hash2(seed, i, j, 6404) < 0.5 ? -1 : 1;
        const wx = (side * SIGNED.gx) / gl;
        const wz = (side * SIGNED.gz) / gl;
        const hF = raw(x, z);
        // out to the wall foot
        let foot = -1;
        for (let d = 10; d <= 480; d += 10) {
          if (raw(x + wx * d, z + wz * d) - hF > 10) {
            foot = d - 6;
            break;
          }
        }
        if (foot > 0 && hF > 5) {
          const fx = x + wx * foot;
          const fz = z + wz * foot;
          const fy = raw(fx, fz);
          const up = raw(fx + wx * 60, fz + wz * 60) - fy;
          const up2 = raw(fx + wx * 30, fz + wz * 30) - fy;
          if (up > 60 && up2 > 25) {
            const w = 20 + 20 * hash2(seed, i, j, 6405);
            const ceil = 13 + 9 * hash2(seed, i, j, 6406);
            res = { id: `${i}_${j}`, ax: fx, az: fz, dx: wx, dz: wz, w, len: 60, floorY: fy + 0.4, ceilY: fy + 0.4 + ceil };
          }
        }
      }
    }
  }
  cache.set(key, res);
  return res;
}

/** Carve weight of a cave slot at a point: 1 on the slot floor, 0 outside (rounded sides / back, faded mouth). */
export function slotWeight(C: CaveSite, ax: number, az: number): number {
  const px = ax - C.ax;
  const pz = az - C.az;
  const u = px * C.dx + pz * C.dz;
  if (u < -12 || u > C.len) return 0;
  const v = Math.abs(-px * C.dz + pz * C.dx);
  const hw = C.w * 0.5;
  if (v > hw) return 0;
  return sstep(hw, hw - 3, v) * sstep(C.len, C.len - 7, u) * sstep(-12, -3, u);
}

/**
 * Cut the cave notches into a height h at ABSOLUTE (ax, az) (only lowers, never below the cave floor). `ba/bb/bc` =
 * the point's biome indices: skipped unless the desert (`di`) is one of them (≈ free elsewhere).
 */
export function notchCarve(h: number, ax: number, az: number, seed: number, di: number, ba: number, bb: number, bc: number, raw: (x: number, z: number) => number): number {
  if (NOTCH.off) return h;
  if (di < 0 || (ba !== di && bb !== di && bc !== di)) return h;
  const i = Math.floor(ax / CAVE_CELL);
  const j = Math.floor(az / CAVE_CELL);
  const fx = ax - i * CAVE_CELL;
  const fz = az - j * CAVE_CELL;
  const R = 80; // a slot reaches ≤ 60 m + 12 m in front + half its width from the mouth
  const i0 = fx < R ? i - 1 : i;
  const i1 = fx > CAVE_CELL - R ? i + 1 : i;
  const j0 = fz < R ? j - 1 : j;
  const j1 = fz > CAVE_CELL - R ? j + 1 : j;
  for (let cj = j0; cj <= j1; cj++) {
    for (let ci = i0; ci <= i1; ci++) {
      const C = caveAtCell(ci, cj, seed, di, raw);
      if (!C) continue;
      const dx = ax - C.ax;
      const dz = az - C.az;
      if (dx * dx + dz * dz > R * R) continue;
      const t = slotWeight(C, ax, az);
      if (t > 0 && h > C.floorY) h += (C.floorY - h) * t;
    }
  }
  return h;
}

/** Caves whose mouth lies within r m of an ABSOLUTE point (main thread: computes missing cells). */
export function cavesNear(ax: number, az: number, r: number, seed: number, di: number, raw: (x: number, z: number) => number, out: CaveSite[] = []): CaveSite[] {
  out.length = 0;
  for (let j = Math.floor((az - r) / CAVE_CELL); j <= Math.floor((az + r) / CAVE_CELL); j++) {
    for (let i = Math.floor((ax - r) / CAVE_CELL); i <= Math.floor((ax + r) / CAVE_CELL); i++) {
      const C = caveAtCell(i, j, seed, di, raw);
      if (C && (C.ax - ax) ** 2 + (C.az - az) ** 2 <= r * r) out.push(C);
    }
  }
  return out;
}

/** The cached cave of a cell (undefined = not computed). */
export function caveCached(i: number, j: number, seed: number): CaveSite | null | undefined {
  return CAVES.seed === seed ? CAVES.map.get(caveKey(i, j)) : undefined;
}

/** Forget sites (biome force). */
export function resetCaveSites(): void {
  CAVES.map.clear();
}
