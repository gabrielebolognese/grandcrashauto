import * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B12 · `builder: 'bellcap'`: a cluster of 3 bell-capped mushrooms (scatter, 3 m at scale 1): slim cream stems leaning
 * apart, violet bell caps, cyan gill rims glowing at night (glow material). Base at y = 0.
 */
const STEM = 0xefe3cf;
const CAP = 0x8a5ab8;
const CAP_HI = 0xa77ad0;
const GILL = 0x7af0ff;

export function bellcapParts(H: number): ModelPart[] {
  const k = H / 3;
  const s = (v: number) => v * k;
  const parts: ModelPart[] = [];
  const B: [number, number, number, number][] = [
    [0, 0, 3.0, 1],
    [0.55, 0.25, 2.2, 0.8],
    [-0.45, 0.4, 1.6, 0.65],
  ];
  B.forEach(([x, z, h, r], i) => {
    const lean = (x || 0.1) * 0.18;
    parts.push({ prim: 'cyl', size: [s(0.08 * r), s(0.12 * r), s(h)], at: [s(x), 0, s(z)], rot: [z * 0.15, 0, -lean], color: STEM, seg: 6 });
    const cx = s(x) + Math.sin(lean) * s(h) * 0.98;
    parts.push({ prim: 'lathe', size: [s(0.6 * r), s(-0.12 * r), s(0.55 * r), s(0.1 * r), s(0.42 * r), s(0.5 * r), s(0.25 * r), s(0.75 * r), 0, s(0.8 * r)], at: [cx, s(h) - s(0.2 * r), s(z)], color: i === 1 ? CAP_HI : CAP, seg: 10 });
    parts.push({ prim: 'torus', size: [s(0.52 * r), s(0.04 * r)], at: [cx, s(h) - s(0.3 * r), s(z)], rot: [Math.PI / 2, 0, 0], color: GILL, seg: 10, glow: 1, minor: i === 2 });
  });
  return parts;
}

export default defineModelBuilder('bellcap', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(bellcapParts(recipe.height || 3), lod, 'bellcap', rand, recipe.mat === 'glow'));
