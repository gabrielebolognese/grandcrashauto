import type { BuildingLot, CityData } from '../../world/types';

/**
 * S04 · The start-city showroom lot: the nearest lot ≥ 20 × 16 m to `CityData.garage` (deterministic, pure: D02's
 * city set calls it too, to leave the claimed lot alone). Front = the lot side facing the garage pose.
 */
export interface ClaimedLot {
  lot: BuildingLot;
  /** Hall frame: front-centre on the lot edge (LOCAL at call time), yaw so that local +Z = outward (street side). */
  x: number; z: number; y: number; yaw: number;
  /** Frontage (along the glass) and depth (into the lot), m. */
  w: number; d: number;
}

export function pickShowroomLot(data: CityData | null | undefined): ClaimedLot | null {
  const g = data?.garage?.position;
  if (!data || !g || !data.buildings?.length) return null;
  let best: BuildingLot | null = null;
  let bestD = Infinity;
  for (const b of data.buildings) {
    if (Math.min(b.w, b.d) < 16 || Math.max(b.w, b.d) < 20) continue;
    const dx = b.x - g.x, dz = b.z - g.z;
    const d = dx * dx + dz * dz;
    if (d < bestD - 1e-6 || (Math.abs(d - bestD) <= 1e-6 && best && b.id < best.id)) {
      bestD = d;
      best = b;
    }
  }
  if (!best || bestD > 400 * 400) return null;
  return frameOf(best, g.x, g.z);
}

/** The hall frame on a lot, its glass front facing (tx, tz). */
export function frameOf(b: BuildingLot, tx: number, tz: number): ClaimedLot {
  const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
  // three.js rotation.y = yaw: local +X → (cos, 0, −sin), local +Z → (sin, 0, cos)
  const axes = [
    { nx: s, nz: c, w: b.w, d: b.d },
    { nx: -s, nz: -c, w: b.w, d: b.d },
    { nx: c, nz: -s, w: b.d, d: b.w },
    { nx: -c, nz: s, w: b.d, d: b.w },
  ];
  let dx = tx - b.x, dz = tz - b.z;
  if (dx * dx + dz * dz < 1e-6) (dx = 0), (dz = 1);
  let k = 0, bestDot = -Infinity;
  for (let i = 0; i < 4; i++) {
    const dot = axes[i].nx * dx + axes[i].nz * dz;
    if (dot > bestDot + 1e-9) (bestDot = dot), (k = i);
  }
  const a = axes[k];
  return { lot: b, x: b.x + a.nx * (a.d / 2), z: b.z + a.nz * (a.d / 2), y: b.y, yaw: Math.atan2(a.nx, a.nz), w: a.w, d: a.d };
}
