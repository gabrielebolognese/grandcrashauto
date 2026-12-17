/**
 * T8-N03 · the circus lot in its own frame (metres; origin = ring centre on the ground, +Z = the front: the entrance,
 * the cannon and its landing net; yaw rotates the whole lot). Every piece of the site reads its numbers here.
 */
const D = Math.PI / 180;

export const L = {
  tentR: 32,
  eaveH: 7.5,
  topH: 28,
  /** King poles (x, z), clockwise from front-right. */
  kings: [
    [6, 6],
    [6, -6],
    [-6, -6],
    [-6, 6],
  ] as const,
  sideN: 24,
  stakeR: 39,
  ringR: 8,
  /** Bleacher blocks: centred on these yaws (deg), from r0 to r1, half width hw across. */
  bleach: { angles: [45, 135, 225, 315], r0: 11, r1: 20, hw: 7.5 },
  /** The Globe of Speed on its stand just inside the entrance. */
  globe: { x: 0, z: 22, standH: 1.0 },
  band: { x: 0, z: -24, h: 2.4, w: 6, d: 3.4 },
  torch: { x: -7, z: -26 },
  /** Trapeze: pivots at (±x, pivotY, 0) on the crossbars between the king poles. */
  trapeze: { x: 6, pivotY: 26.5, rope: 4.5, amp: 50 * D, period: 3.6 },
  /** Safety net under the trapeze / wire (only rigged for those acts). */
  safety: { y: 2.6, hx: 11, hz: 3.6 },
  wire: { x: 10.5, h: 12, z: 0 },
  /** The human cannon outside the front-right, firing toward −X at the landing net. */
  cannon: { x: 22, z: 50, yaw: -Math.PI / 2, pivotY: 2.7, barrel: 9 },
  /** Loading ramp behind the breech: from (x0, 0) up to (x1, h) along +X → −X. */
  ramp: { x0: 36, x1: 26.5, h: 2.3, w: 4 },
  landing: { x: -32, z: 50, y: 2.4, hx: 6, hz: 4 },
  ferris: { x: -46, z: -22, legW: 2.3 },
  wagons: [-28, -14, 0, 14, 28],
  wagonZ: -54,
  caravans: [-36, -22, -8, 6, 20],
  caravanX: 54,
  arch: { z: 40, x: 5.5, h: 9 },
  booth: { x: 10, z: 43 },
  /** Lot half size (m): the flat-ground scan and the clear radius. */
  half: 70,
} as const;

/** Top-of-seat height (m) of the bleachers at site-frame (x, z), 0 off the blocks. */
export function bleacherHeight(x: number, z: number): number {
  const B = L.bleach;
  for (const a of B.angles) {
    const ya = a * D;
    const ax = Math.sin(ya), az = Math.cos(ya);
    const w = x * ax + z * az; // radial
    const u = x * az - z * ax; // across
    if (Math.abs(u) > B.hw || w < B.r0 || w > B.r1) continue;
    return 0.5 * (1 + Math.min(9, Math.floor((w - B.r0) / 0.9)));
  }
  return 0;
}

/** What the fallen canvas rests on at (x, z) (site frame): bleachers, the band stand, the ring curb. */
export function floorBelow(x: number, z: number, globeHere: boolean): number {
  let y = bleacherHeight(x, z);
  const b = L.band;
  if (Math.abs(x - b.x) < b.w / 2 && Math.abs(z - b.z) < b.d / 2) y = Math.max(y, b.h + 0.3);
  const rr = Math.sqrt(x * x + z * z);
  if (Math.abs(rr - L.ringR - 0.2) < 0.5) y = Math.max(y, 0.5);
  if (globeHere) {
    const gx = x - L.globe.x, gz = z - L.globe.z;
    const d2 = gx * gx + gz * gz;
    const R = 4.7;
    if (d2 < R * R) y = Math.max(y, L.globe.standH + R + Math.sqrt(R * R - d2));
  }
  return y;
}
