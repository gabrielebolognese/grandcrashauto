import type * as THREE from 'three';
import { Geo } from '../farms/models';
import { ARENA_SIZE, DERBY } from './gen';
import { PAL } from './kit';

/**
 * S06 · The derby bowl's static ground (one merged mesh, arena-local, floor y = 0): a gravel apron, the dirt floor with
 * churned tyre rings, the ring wall (concrete blocks topped with a row of tyres, a gap at the gate on +Z), the gate's
 * pillars and banner, and four lamp masts.
 */

export const GATE_HALF = 0.12; // rad: the gate gap in the wall (≈ ±7 m)

export function derbyGroundGeometry(seed: number): THREE.BufferGeometry {
  const g = new Geo();
  const S = ARENA_SIZE.derby;
  const H = S.hx + 10;
  g.quad([-H, -0.02, -H], [-H, -0.02, H], [H, -0.02, H], [H, -0.02, -H], PAL.gravel);
  const R = DERBY.floorR;
  const segs = 64;
  // dirt floor (fan) + darker churned rings
  for (let k = 0; k < segs; k++) {
    const a0 = (k / segs) * Math.PI * 2, a1 = ((k + 1) / segs) * Math.PI * 2;
    g.tri(0, 0.02, 0, Math.sin(a1) * R, 0.02, Math.cos(a1) * R, Math.sin(a0) * R, 0.02, Math.cos(a0) * R, PAL.dirt, 0.95 + 0.1 * ((k * 7 + seed) % 3) / 3);
    for (const [r0, r1] of [[14, 17], [29, 32.5], [44, 47]]) {
      g.quad(
        [Math.sin(a0) * r0, 0.03, Math.cos(a0) * r0], [Math.sin(a0) * r1, 0.03, Math.cos(a0) * r1],
        [Math.sin(a1) * r1, 0.03, Math.cos(a1) * r1], [Math.sin(a1) * r0, 0.03, Math.cos(a1) * r0],
        0x7c5c40, 0.9 + 0.1 * (k % 2),
      );
    }
  }
  // the ring wall: concrete blocks + a tyre row, leaving the gate open
  const W = DERBY.wallR, n = 48;
  for (let k = 0; k < n; k++) {
    const a = (k / n) * Math.PI * 2 + Math.PI / n;
    const d = Math.atan2(Math.sin(a), Math.cos(a));
    if (Math.abs(d) < GATE_HALF + Math.PI / n) continue;
    const cx = Math.sin(a) * W, cz = Math.cos(a) * W;
    const half = (Math.PI * W) / n + 0.05;
    g.boxR(cx, 0.6, cz, half, 0.6, 0.45, a, k % 2 ? PAL.concrete : PAL.concreteDark);
    g.boxR(cx, 1.4, cz, half, 0.2, 0.4, a, PAL.tyre);
    if (k % 3 === 0) g.boxR(cx, 0.6, cz, 0.6, 0.62, 0.5, a, k % 6 ? 0xffe39a : 0xff7a6b);
  }
  // gate pillars + banner
  for (const s of [-1, 1]) {
    const a = s * (GATE_HALF + 0.03);
    g.boxR(Math.sin(a) * (W + 2), 4, Math.cos(a) * (W + 2), 0.8, 4, 0.8, a, 0xd9534f);
  }
  const ga = GATE_HALF + 0.03;
  g.beam(Math.sin(-ga) * (W + 2), 7.6, Math.cos(-ga) * (W + 2), Math.sin(ga) * (W + 2), 7.6, Math.cos(ga) * (W + 2), 1.6, 0x2a2d35);
  g.beam(Math.sin(-ga) * (W + 2.6), 7.6, Math.cos(-ga) * (W + 2.6), Math.sin(ga) * (W + 2.6), 7.6, Math.cos(ga) * (W + 2.6), 1.2, 0xffe39a);
  // lamp masts at the diagonals (behind the bleachers' gaps)
  for (let q = 0; q < 4; q++) {
    const a = Math.PI / 4 + (q * Math.PI) / 2;
    const r = DERBY.standFront + 22;
    const x = Math.sin(a) * r, z = Math.cos(a) * r;
    g.box(x - 0.4, 0, z - 0.4, x + 0.4, 24, z + 0.4, PAL.steel);
    g.boxR(x - Math.sin(a) * 0.8, 24.5, z - Math.cos(a) * 0.8, 2.4, 0.9, 0.3, a, 0xf4f1ea);
  }
  return g.build();
}
