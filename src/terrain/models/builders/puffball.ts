import * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B12 · `builder: 'puffball'`: a giant puffball (scatter, 5 m at scale 1, 3–9 m placed): a pale, lumpy, slightly
 * squashed sphere on a wrinkled foot with a few warts. Touch it and it pops into a spore cloud (src/features/biome-mushrooms).
 */
const SKIN = 0xf2ead8;
const SHADE = 0xd8ccb4;

export function puffballParts(H: number): ModelPart[] {
  const k = H / 5;
  const s = (v: number) => v * k;
  const parts: ModelPart[] = [
    { prim: 'blob', size: [s(1.9), s(0.7), s(1.9)], at: [0, s(0.45), 0], color: SHADE, jitter: 0.25 },
    { prim: 'sphere', size: [s(2.5), s(2.15), s(2.5)], at: [0, s(2.65), 0], color: SKIN, seg: 12, jitter: 0.06 },
  ];
  for (let i = 0; i < 6; i++) {
    const a = i * 2.39996;
    const el = 0.3 + 0.18 * (i % 3);
    parts.push({ prim: 'ico', size: [s(0.22)], at: [Math.cos(a) * Math.cos(el) * s(2.45), s(2.65) + Math.sin(el) * s(2.1), Math.sin(a) * Math.cos(el) * s(2.45)], color: 0xe4d8c0, minor: true });
  }
  return parts;
}

export default defineModelBuilder('puffball', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(puffballParts(recipe.height || 5), lod, 'puffball', rand));
