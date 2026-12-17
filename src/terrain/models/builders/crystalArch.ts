import type * as THREE from 'three';
import { defineModelBuilder } from '../parts';
import { pushPrism, soupGeometry, type PrismSoup } from '../crystalPrism';

/**
 * B13 · crystal road arch: two leaning bundles of hexagonal prisms fused at the top over the road, a crown of short
 * prisms bursting out of the joint. Scale 1: legs 36 m apart (a 4-lane road + shoulders fits between), 46 m tall.
 * The live module (src/features/biome-crystals/arches.ts) draws it instanced and tints each arch; the builder entry
 * lets a def place it as scatter too.
 */
export const ARCH_SPAN = 36;
export const ARCH_HEIGHT = 46;

/** The arch in metres (base centre at the origin, span along X, +Y up); `seg` 6 near, 4 far. */
export function crystalArchGeometry(seg = 6): THREE.BufferGeometry {
  const o: PrismSoup = { pos: [], col: [] };
  const H = ARCH_HEIGHT - 6;
  const half = ARCH_SPAN / 2;
  for (const side of [-1, 1]) {
    const pal = side < 0 ? [0x1fa8d0, 0x5ff0ff, 0xe8fcff] : [0xa01f9a, 0xff4fd8, 0xffe0f8];
    // the main prism of the leg: from the foot (outside the road) to just past the apex
    const bx = side * (half + 2);
    const dx = -side * (half + 1);
    const L = Math.sqrt(dx * dx + H * H);
    pushPrism(o, bx, -3, 0, dx / L, H / L, 0, L, 3.4, seg, pal[0], pal[1], pal[2], 1.6, 0.8, 0.3);
    // a thinner companion, offset along the road
    const bz = side * 2.6;
    const dx2 = -side * (half - 1);
    const L2 = Math.sqrt(dx2 * dx2 + (H - 6) * (H - 6));
    pushPrism(o, bx - side * 1.5, -3, bz, dx2 / L2, (H - 6) / L2, -bz / L2 * 0.5, L2, 2.2, seg, pal[0], pal[1], pal[2], 2, 0.85, 0.9);
    // a short shard at the foot
    pushPrism(o, bx + side * 3, -2, -side * 3, side * 0.4, 0.9, -side * 0.2, 9, 1.6, seg, pal[0], pal[1], pal[2], 2.2, 0.9, 0.2);
  }
  // the crown: short prisms radiating out of the joint
  const crown: [number, number, number, number, number][] = [
    [0, 1, 0, 12, 2.6],
    [0.55, 0.8, 0.2, 9, 1.9],
    [-0.6, 0.75, -0.25, 8, 1.8],
    [0.1, 0.7, 0.7, 7, 1.5],
    [-0.15, 0.72, -0.68, 7, 1.5],
  ];
  for (const [x, y, z, L, r] of crown) pushPrism(o, x * 1.5, H - 2, z * 1.5, x, y, z, L, r, seg, 0x5a3ad0, 0x8a5aff, 0xf4eeff, 2.2, 0.85, 0.5);
  return soupGeometry(o);
}

export default defineModelBuilder('crystalArch', (_recipe, lod) => crystalArchGeometry(lod === 2 ? 4 : 6));
