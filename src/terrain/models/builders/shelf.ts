import * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B12 · `builder: 'shelf'`: shelf (bracket) fungi stepping up a stump / a cliff foot (scatter, 3 m at scale 1): a
 * mossy stump with 5 half-disc brackets in orange bands, their undersides glowing faint orange at night. Base y = 0.
 */
const BAND = [0xe88a3a, 0xf0a860, 0xd07030];
const STUMP = 0x5a4a3a;

export function shelfParts(H: number): ModelPart[] {
  const k = H / 3;
  const s = (v: number) => v * k;
  const parts: ModelPart[] = [{ prim: 'cyl', size: [s(0.45), s(0.6), s(2.4)], color: STUMP, seg: 8, jitter: 0.12 }, { prim: 'blob', size: [s(0.5), s(0.15), s(0.5)], at: [0, s(2.4), 0], color: 0x5a6a4a, jitter: 0.3 }];
  for (let i = 0; i < 5; i++) {
    const a = i * 2.1 + 0.4;
    const y = s(0.4 + i * 0.45);
    const r = s(0.9 - i * 0.09);
    parts.push({ prim: 'cyl', size: [r, r * 1.08, s(0.14)], at: [Math.cos(a) * s(0.45), y, Math.sin(a) * s(0.45)], color: BAND[i % 3], seg: 9, glow: 0.4, minor: i === 4 });
  }
  return parts;
}

export default defineModelBuilder('shelf', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(shelfParts(recipe.height || 3), lod, 'shelf', rand, recipe.mat === 'glow'));
