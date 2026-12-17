import * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B07 · `builder: 'lodge'`: the safari lodge's main house, 9 m at scale 1: a long stone-and-timber hall under a huge
 * conical thatch, a wraparound veranda, and a viewing deck on stilts out front with a railing. Solid material.
 * (The 8 thatched huts around it are the def's `hut` recipe, placed by the lodge cluster.)
 */
const STONE = 0xb8a68c;
const TIMBER = 0x6e5236;
const TIMBER_DARK = 0x54402c;
const THATCH = 0xc8a46a;
const THATCH_DARK = 0xa8864e;
const GLASS = 0x2e3a40;

export function lodgeParts(H: number): ModelPart[] {
  const k = H / 9;
  const s = (v: number) => v * k;
  const parts: ModelPart[] = [
    { prim: 'box', size: [s(16), s(3.4), s(9)], at: [0, s(1.7), 0], color: STONE },
    { prim: 'box', size: [s(10), s(1.6), s(0.1)], at: [0, s(2.0), s(4.52)], color: GLASS },
    // the great thatch: a squat 4-sided cone over the hall + a lower skirt for the veranda
    { prim: 'cone', size: [s(12.5), s(5.6)], at: [0, s(3.4), 0], rot: [0, Math.PI / 4, 0], color: THATCH, seg: 4 },
    { prim: 'cone', size: [s(1.2), s(1.4)], at: [0, s(8.8), 0], color: THATCH_DARK, seg: 6, minor: true },
    { prim: 'box', size: [s(18), s(0.3), s(11)], at: [0, s(0.15), 0], color: TIMBER_DARK },
    // the viewing deck on stilts
    { prim: 'box', size: [s(9), s(0.35), s(6)], at: [0, s(3.2), s(9.5)], color: TIMBER },
    { prim: 'box', size: [s(9), s(0.9), s(0.12)], at: [0, s(3.8), s(12.5)], color: TIMBER_DARK, minor: true },
    { prim: 'box', size: [s(0.12), s(0.9), s(6)], at: [s(-4.5), s(3.8), s(9.5)], color: TIMBER_DARK, minor: true },
    { prim: 'box', size: [s(0.12), s(0.9), s(6)], at: [s(4.5), s(3.8), s(9.5)], color: TIMBER_DARK, minor: true },
  ];
  for (const [x, z] of [[-4.2, 6.8], [4.2, 6.8], [-4.2, 12.2], [4.2, 12.2], [0, 12.2]] as const) parts.push({ prim: 'cyl', size: [s(0.16), s(0.2), s(3.2)], at: [s(x), 0, s(z)], color: TIMBER, seg: 5 });
  // veranda posts
  for (const x of [-7.5, -2.5, 2.5, 7.5]) parts.push({ prim: 'cyl', size: [s(0.14), s(0.16), s(3.4)], at: [s(x), 0, s(5.2)], color: TIMBER_DARK, seg: 4, minor: true });
  return parts;
}

export default defineModelBuilder('lodge', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(lodgeParts(recipe.height || 9), lod, 'lodge', rand));
