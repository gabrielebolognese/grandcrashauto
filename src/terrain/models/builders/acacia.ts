import * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B07 · `builder: 'acacia'`: the savanna umbrella tree, 9 m at scale 1 (base at y = 0). A leaning dark trunk that forks
 * at 40 % into three bare limbs, carrying ONE wide flat crown (two thin layered discs ~11 m across, dark underneath,
 * sunlit on top) with a few loose tufts at the rim and a weaver-nest cluster hanging under one limb.
 * 3 LODs (parts: segments × 0.6 / 0.35, minor parts dropped on the far one). Leaves green-dominant (leafTint-safe).
 */
const BARK = 0x5a4632;
const BARK_DARK = 0x4a3a2a;
const LEAF = 0x6f8f3e;
const LEAF_HI = 0x86a24a;
const LEAF_DARK = 0x56702f;
const NEST = 0xb8a070;

export function acaciaParts(H: number): ModelPart[] {
  const k = H / 9;
  const s = (v: number) => v * k;
  const fork = s(3.6);
  return [
    // the trunk leans a little, then forks
    { prim: 'cyl', size: [s(0.26), s(0.38), fork + s(0.3)], rot: [0.06, 0, 0.1], color: BARK_DARK, seg: 6 },
    { prim: 'cyl', size: [s(0.12), s(0.24), s(4.4)], at: [s(0.3), fork, 0], rot: [0.15, 0, -0.62], color: BARK, seg: 5 },
    { prim: 'cyl', size: [s(0.12), s(0.24), s(4.2)], at: [s(0.3), fork, 0], rot: [-0.55, 0, 0.42], color: BARK, seg: 5 },
    { prim: 'cyl', size: [s(0.1), s(0.2), s(4.0)], at: [s(0.3), fork, 0], rot: [0.6, 0, 0.35], color: BARK_DARK, seg: 5 },
    { prim: 'cyl', size: [s(0.08), s(0.14), s(3.6)], at: [s(0.3), fork + s(0.6), 0], rot: [0.05, 0, 0.12], color: BARK, seg: 4, minor: true },
    // the flat crown: a dark underside disc, the wide sunlit top, offset lobes
    { prim: 'blob', size: [s(5.2), s(0.7), s(4.8)], at: [s(0.4), s(7.5), s(0.1)], color: LEAF_DARK, jitter: 0.18 },
    { prim: 'blob', size: [s(5.6), s(0.85), s(5.1)], at: [s(0.5), s(8.15), 0], color: LEAF, jitter: 0.2 },
    { prim: 'blob', size: [s(3.4), s(0.55), s(3.0)], at: [s(2.4), s(8.7), s(1.3)], color: LEAF_HI, jitter: 0.25 },
    { prim: 'blob', size: [s(3.0), s(0.5), s(2.8)], at: [s(-2.0), s(8.55), s(-1.4)], color: LEAF_HI, jitter: 0.25, minor: true },
    { prim: 'blob', size: [s(1.6), s(0.5), s(1.5)], at: [s(5.2), s(7.9), s(-1.2)], color: LEAF, jitter: 0.3, minor: true },
    { prim: 'blob', size: [s(1.5), s(0.45), s(1.4)], at: [s(-4.2), s(7.8), s(2.0)], color: LEAF_DARK, jitter: 0.3, minor: true },
    // weaver-nest cluster under a limb
    { prim: 'ico', size: [s(0.32), s(0.42), s(0.32)], at: [s(-2.3), s(6.6), s(1.2)], color: NEST, minor: true },
    { prim: 'ico', size: [s(0.28), s(0.38), s(0.28)], at: [s(-1.8), s(6.75), s(1.6)], color: NEST, minor: true },
    { prim: 'ico', size: [s(0.3), s(0.4), s(0.3)], at: [s(-2.7), s(6.8), s(0.8)], color: 0xa89060, minor: true },
  ];
}

export default defineModelBuilder('acacia', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(acaciaParts(recipe.height || 9), lod, 'acacia', rand));
