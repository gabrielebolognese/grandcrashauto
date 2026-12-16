import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../recipe';

/**
 * B02 · `builder: 'scarecrow'` (2.4 m at scale 1): a post and crossbar, a plaid shirt with stuffed sleeves, a sack
 * head and a straw hat. Faces +Z. The instance tint recolours the shirt (the def tints a few: red, blue, faded green).
 */
export function scarecrowParts(k: number): ModelPart[] {
  const s = (v: number) => v * k;
  return [
    { prim: 'cyl', size: [s(0.06), s(0.07), s(2.2)], color: 0x8a6a48, seg: 5 },
    { prim: 'box', size: [s(1.7), s(0.09), s(0.09)], at: [0, s(1.62), 0], color: 0x8a6a48 },
    { prim: 'box', size: [s(0.55), s(0.72), s(0.3)], at: [0, s(1.5), 0], color: 0xb5483c },
    { prim: 'box', size: [s(0.6), s(0.2), s(0.22)], at: [s(-0.52), s(1.62), 0], rot: [0, 0, 0.12], color: 0xa8443a },
    { prim: 'box', size: [s(0.6), s(0.2), s(0.22)], at: [s(0.52), s(1.62), 0], rot: [0, 0, -0.12], color: 0xa8443a },
    { prim: 'box', size: [s(0.5), s(0.5), s(0.26)], at: [0, s(0.95), 0], color: 0x5b6a8a },
    { prim: 'sphere', size: [s(0.21), s(0.24), s(0.2)], at: [0, s(2.08), 0], color: 0xd9c29a, seg: 7 },
    { prim: 'cyl', size: [s(0.42), s(0.42), s(0.04)], at: [0, s(2.22), 0], color: 0xc9a050, seg: 9 },
    { prim: 'cone', size: [s(0.22), s(0.3)], at: [0, s(2.25), 0], color: 0xd6b45e, seg: 8 },
    { prim: 'cone', size: [s(0.07), s(0.25)], at: [s(0.86), s(1.52), 0], rot: [0, 0, Math.PI], color: 0xe8c66a, seg: 4, minor: true },
    { prim: 'cone', size: [s(0.07), s(0.25)], at: [s(-0.86), s(1.52), 0], rot: [0, 0, Math.PI], color: 0xe8c66a, seg: 4, minor: true },
  ];
}

export default defineModelBuilder('scarecrow', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(scarecrowParts((recipe.height || 2.4) / 2.4), lod, 'scarecrow', rand));
