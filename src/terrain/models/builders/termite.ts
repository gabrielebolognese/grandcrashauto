import * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B07 · `builder: 'termite'`: a termite mound, 6 m at scale 1: a lumpy red-earth chimney (lathe) with two lean side
 * spires and a buttressed foot. Rock material (no sway); pops into a red dust burst.
 */
const EARTH = 0xb0703f;
const EARTH_DARK = 0x95592f;
const EARTH_PALE = 0xc4875a;

export function termiteParts(H: number): ModelPart[] {
  const k = H / 6;
  const s = (v: number) => v * k;
  return [
    { prim: 'lathe', size: [s(1.5), 0, s(1.35), s(0.8), s(0.95), s(2.2), s(0.7), s(3.8), s(0.42), s(5.2), s(0.12), s(6)], color: EARTH, seg: 9, jitter: 0.12 },
    { prim: 'cone', size: [s(0.45), s(3.4)], at: [s(0.75), s(1.2), s(0.2)], rot: [0, 0, -0.12], color: EARTH_DARK, seg: 6, jitter: 0.15 },
    { prim: 'cone', size: [s(0.38), s(2.4)], at: [s(-0.6), s(0.9), s(-0.5)], rot: [0.1, 0, 0.15], color: EARTH_PALE, seg: 6, jitter: 0.15, minor: true },
    { prim: 'blob', size: [s(1.9), s(0.6), s(1.7)], at: [0, s(0.15), 0], color: EARTH_DARK, jitter: 0.25 },
  ];
}

export default defineModelBuilder('termite', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(termiteParts(recipe.height || 6), lod, 'termite', rand));
