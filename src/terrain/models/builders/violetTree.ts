import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { GLOW, VIOLET } from '../../gen/violet';
import { defineModelBuilder, partsGeometry } from '../recipe';

/**
 * B14 · `builder: 'violetTree'`: the round violet tree of the violet forest, 16 m at scale 1 (base at y = 0): an
 * indigo trunk, two silver limbs and a crown of jittered violet / orchid / deep-violet clumps whose leaves glow at night
 * (glow code 1: pink, or cyan on bluish instance tints; `glow` material). 3 LODs: 176 / 32 / 8 triangles.
 */
const H0 = 16;

export function violetTreeParts(H: number, lod: 0 | 1 | 2): ModelPart[] {
  const k = H / H0;
  const s = (v: number) => v * k;
  const L = GLOW.leaf;
  if (lod === 2) return [{ prim: 'sphere', size: [s(5.8), s(4.8), s(5.8)], at: [0, s(10.4), 0], color: VIOLET.leaf, seg: 4, glow: 0.85, glowCode: L }];
  if (lod === 1) {
    return [
      { prim: 'cyl', size: [s(0.32), s(0.58), s(7)], color: VIOLET.trunk, seg: 3 },
      { prim: 'ico', size: [s(5.4), s(4.4), s(5.4)], at: [0, s(10.6), 0], color: VIOLET.leaf, glow: 0.8, glowCode: L, jitter: 0.2 },
    ];
  }
  return [
    { prim: 'cyl', size: [s(0.36), s(0.62), s(7.2)], color: VIOLET.trunk, seg: 6 },
    { prim: 'cyl', size: [s(0.13), s(0.24), s(4.2)], at: [s(0.2), s(4.4), 0], rot: [0, 0, -0.8], color: VIOLET.trunkSilver, seg: 4 },
    { prim: 'cyl', size: [s(0.12), s(0.22), s(3.8)], at: [s(-0.15), s(4.8), s(0.1)], rot: [0.7, 0, 0.55], color: VIOLET.trunkSilver, seg: 4 },
    { prim: 'ico', size: [s(4.8), s(3.9), s(4.8)], at: [0, s(10.6), 0], color: VIOLET.leaf, glow: 0.7, glowCode: L, jitter: 0.24 },
    { prim: 'ico', size: [s(3.2), s(2.7), s(3.2)], at: [s(3.5), s(9.6), s(0.7)], color: VIOLET.deep, glow: 0.6, glowCode: L, jitter: 0.24 },
    { prim: 'ico', size: [s(3.0), s(2.6), s(3.0)], at: [s(-3.3), s(10.0), s(-0.9)], color: VIOLET.orchid, glow: 0.9, glowCode: L, jitter: 0.22 },
    { prim: 'ico', size: [s(3.1), s(2.5), s(3.1)], at: [s(0.6), s(9.4), s(3.4)], color: VIOLET.leaf, glow: 0.8, glowCode: L, jitter: 0.22 },
    { prim: 'ico', size: [s(2.9), s(2.5), s(2.9)], at: [s(-0.8), s(9.8), s(-3.3)], color: VIOLET.deep, glow: 0.6, glowCode: L, jitter: 0.22 },
    { prim: 'ico', size: [s(3.2), s(2.4), s(3.2)], at: [s(0.5), s(13.1), s(-0.3)], color: VIOLET.orchid, glow: 1, glowCode: L, jitter: 0.2 },
  ];
}

export default defineModelBuilder('violetTree', (recipe, lod, rand): THREE.BufferGeometry =>
  partsGeometry(violetTreeParts(recipe.height || H0, lod), 0, 'violetTree', rand, true),
);
