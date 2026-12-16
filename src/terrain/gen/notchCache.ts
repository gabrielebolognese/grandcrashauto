/**
 * W06 · cave-site cache + the slot shading test (PURE leaf: imported by the B05 def's shade, so it must never reach
 * the biome registry). The site search and the carve live in notch.ts.
 */
import { CONFIG } from '../../config';
import { sstep } from './noise';

export interface CaveSite {
  id: string;
  /** ABSOLUTE mouth centre (on the floor at the wall foot). */
  ax: number;
  az: number;
  /** Unit direction INTO the wall. */
  dx: number;
  dz: number;
  /** Slot width (m), depth into the wall (m), floor level (m), ceiling (m). */
  w: number;
  len: number;
  floorY: number;
  ceilY: number;
}

export const CAVE_CELL = 1500;
/** Per-thread site cache (cell key → site / null) and the seed it belongs to. */
export const CAVES = { map: new Map<number, CaveSite | null>(), seed: NaN };
/** Main-thread switch: true = `notchCarve` is a no-op (the roof builder samples the uncut wall). */
export const NOTCH = { off: false };

export const caveKey = (i: number, j: number) => (i + 1048576) * 2097152 + (j + 1048576);

/** 0..1 "inside a cave" at an ABSOLUTE point (shading darkens the slot walls). Cached sites only (no search). */
export function notchShade(ax: number, az: number, seed = CONFIG.game.seed): number {
  if (CAVES.seed !== seed || CAVES.map.size === 0) return 0;
  const i = Math.floor(ax / CAVE_CELL);
  const j = Math.floor(az / CAVE_CELL);
  let best = 0;
  for (let cj = j - 1; cj <= j + 1; cj++) {
    for (let ci = i - 1; ci <= i + 1; ci++) {
      const C = CAVES.map.get(caveKey(ci, cj));
      if (!C) continue;
      const px = ax - C.ax;
      const pz = az - C.az;
      if (px * px + pz * pz > 90 * 90) continue;
      const u = px * C.dx + pz * C.dz;
      const v = Math.abs(-px * C.dz + pz * C.dx);
      // the slot and its walls (a little wider than the floor)
      if (u < -2 || u > C.len + 4 || v > C.w * 0.5 + 6) continue;
      const s = sstep(-2, 10, u) * sstep(C.w * 0.5 + 6, C.w * 0.5, v);
      if (s > best) best = s;
    }
  }
  return best;
}
