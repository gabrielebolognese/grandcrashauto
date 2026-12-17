import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B13 · geode (`builder: 'geode'`, mat 'glow'): a 2.4 m rock egg split open: the bottom half-shell sits in the ground
 * with a lilac lining and a bed of violet crystals pointing out of it (they glow at night), the lid lies tipped open
 * beside it. It `pop`s open when hit. Scale 1 ≈ 2.4 m across; the rule scales it to 2–6 m.
 */
const ROCK = 0x6e6878;
const LINING = 0xd8c8f0;
const CRYSTAL = [0x8a5aff, 0xb06aff, 0xff7ae0];

function geodeParts(lod: number, rand: () => number): ModelPart[] {
  // half shell, bottom → rim (outer) → back down (inner lining): lathe profile pairs r, y (bottom to top = outward)
  const shell = [0, -1.15, 0.7, -0.95, 1.1, -0.45, 1.2, 0, 1.0, 0.02, 0.98, -0.25, 0.7, -0.7, 0, -0.85];
  const parts: ModelPart[] = [
    { prim: 'lathe', size: shell, at: [0, 1.0, 0], color: ROCK, seg: 9, jitter: 0.25 },
    { prim: 'torus', size: [1.08, 0.08], at: [0, 1.0, 0], rot: [Math.PI / 2, 0, 0], color: LINING, seg: 12, minor: true },
    // the lid: the same shell, tipped open on its back
    { prim: 'lathe', size: shell, at: [0.2, 0.75, -1.5], rot: [-1.95, 0.3, 0], color: ROCK, seg: 9, jitter: 0.25 },
  ];
  const n = lod === 0 ? 9 : lod === 1 ? 6 : 3;
  for (let i = 0; i < n; i++) {
    const a = i * 2.399963 + rand() * 0.5;
    const d = 0.15 + 0.6 * rand();
    const h = 0.5 + 0.7 * rand() * (1 - d * 0.6);
    const lean = 0.2 + d * 0.7;
    parts.push({ prim: 'cone', size: [0.11 + 0.1 * rand(), h], at: [Math.cos(a) * d, 0.3, Math.sin(a) * d], rot: [Math.sin(a) * lean, 0, -Math.cos(a) * lean], color: CRYSTAL[i % 3], seg: 6, glow: 0.95, minor: i >= 6 });
  }
  return parts;
}

export default defineModelBuilder('geode', (_recipe, lod, rand) => partsGeometry(geodeParts(lod, rand), lod, 'geode', rand, true));
