import * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B12 · `builder: 'parasol'`: a small parasol mushroom (scatter, 4 m at scale 1; the 100–400 m ones are W04 giants):
 * a pale S-curved stem with a skirt ring, a wide red dome cap with cream spots, and a gill ring under the cap that
 * glows pink at night (glow material). Base at y = 0.
 */
const STEM = 0xefe3cf;
const STEM_SHADE = 0xcdbfae;
const CAP = 0xd4483c;
const SPOT = 0xfff6ea;
const GILL = 0xff9ae0;

export function parasolParts(H: number): ModelPart[] {
  const k = H / 4;
  const s = (v: number) => v * k;
  const parts: ModelPart[] = [
    { prim: 'blob', size: [s(0.42), s(0.3), s(0.42)], at: [0, s(0.15), 0], color: STEM_SHADE, jitter: 0.2 },
    { prim: 'cyl', size: [s(0.2), s(0.28), s(1.8)], rot: [0.06, 0, -0.05], color: STEM, seg: 7 },
    { prim: 'cyl', size: [s(0.17), s(0.2), s(1.6)], at: [s(-0.08), s(1.75), s(0.1)], rot: [-0.05, 0, 0.08], color: STEM, seg: 7 },
    { prim: 'torus', size: [s(0.3), s(0.06)], at: [s(-0.05), s(2.3), s(0.05)], rot: [Math.PI / 2, 0, 0], color: STEM_SHADE, seg: 10, minor: true },
    // cap: a dome (lathe) + the glowing gill ring under it
    { prim: 'lathe', size: [s(1.45), s(-0.08), s(1.55), 0, s(1.5), s(0.22), s(1.2), s(0.62), s(0.7), s(0.92), 0, s(1.0)], at: [0, s(3.2), 0], color: CAP, seg: 12 },
    { prim: 'cyl', size: [s(1.38), s(0.35), s(0.1)], at: [0, s(3.1), 0], color: GILL, seg: 12, glow: 1 },
  ];
  for (let i = 0; i < 7; i++) {
    const a = i * 2.39996;
    const r = s(0.35 + 0.17 * i);
    const y = s(3.2 + 1.0 * Math.max(0, 1 - Math.pow((0.35 + 0.17 * i) / 1.5, 2)) * 0.93);
    parts.push({ prim: 'blob', size: [s(0.16), s(0.07), s(0.16)], at: [Math.cos(a) * r, y, Math.sin(a) * r], color: SPOT, glow: 0.35, minor: i > 3 });
  }
  return parts;
}

export default defineModelBuilder('parasol', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(parasolParts(recipe.height || 4), lod, 'parasol', rand, recipe.mat === 'glow'));
