import { hash32 } from '../../core/rng';
import type { BuildingLot, CityData } from '../../world/types';
import { pickShowroomLot } from '../showrooms/lot';

export interface CraneLot {
  lot: BuildingLot;
  /** The building the crawler crane faces (the tallest neighbour), or null. */
  target: BuildingLot | null;
}

let cache: { data: CityData; out: CraneLot | null } | null = null;

/**
 * Y06 · the start-city lot the construction site claims (pure, deterministic per seed; D02's city set skips it like
 * the showroom lot): a big, not-too-tall lot (not S04's) with the tallest neighbour within reach of the crawler's
 * boom, so the wrecking ball has an apartment block to swing at from the first second.
 */
export function pickCraneLot(data: CityData | null | undefined): CraneLot | null {
  if (!data?.buildings?.length) return null;
  if (cache && cache.data === data) return cache.out;
  const show = pickShowroomLot(data)?.lot.id ?? -1;
  const B = data.buildings;
  const seed = data.seed ?? 1;
  let best: BuildingLot | null = null;
  let bestT: BuildingLot | null = null;
  let bs = -Infinity;
  for (const b of B) {
    if (b.id === show || Math.min(b.w, b.d) < 22 || Math.max(b.w, b.d) < 28 || b.h > 70) continue;
    let top: BuildingLot | null = null;
    let th = 0;
    for (const o of B) {
      if (o === b || o.id === show) continue;
      const dx = o.x - b.x, dz = o.z - b.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > 75 * 75) continue;
      if (o.h > th) {
        th = o.h;
        top = o;
      }
    }
    if (!top || th < 12) continue;
    const s = Math.min(th, 90) + (hash32(seed, b.id, 0x6a06) % 1000) / 100;
    if (s > bs) {
      bs = s;
      best = b;
      bestT = top;
    }
  }
  const out = best ? { lot: best, target: bestT } : null;
  cache = { data, out };
  return out;
}
