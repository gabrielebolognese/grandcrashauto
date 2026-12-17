import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { HOODOO } from '../desertDims';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B05 · `builder: 'hoodoo'`: a stone chimney, `recipe.height` tall (20 m at scale 1; the rule scales it to 10–40 m):
 * a cream pedestal flaring into the sand, a rust middle column pinched into a neck, a dark caprock balanced on top
 * (the three blocks of desertDims HOODOO: the live module collapses it along them). Banded strata (alternating
 * colours per drum), jittered for an eroded look. Far LOD = 4 drums.
 */
export function hoodooParts(H: number): ModelPart[] {
  const k = H / HOODOO.height;
  const [b0, b1, b2] = HOODOO.blocks;
  const parts: ModelPart[] = [
    // skirt of sand and fallen chips
    { prim: 'cyl', size: [b0[2] * 1.15 * k, b0[2] * 1.9 * k, 1.6 * k], at: [0, -0.4 * k, 0], color: 0xd98a4e, seg: 9, jitter: 0.35 },
    // pedestal: cream / pale-red drums
    { prim: 'cyl', size: [b0[2] * 0.95 * k, b0[2] * 1.15 * k, 3.8 * k], color: 0xe8b98a, seg: 9, jitter: 0.3 },
    { prim: 'cyl', size: [b0[2] * 0.82 * k, b0[2] * 0.95 * k, 3.8 * k], at: [0, 3.7 * k, 0], color: 0xd9a07a, seg: 9, jitter: 0.3 },
    // middle column: rust, pinching toward the neck
    { prim: 'cyl', size: [b1[2] * 1.05 * k, b0[2] * 0.82 * k, 3.2 * k], at: [0, b1[0] * k, 0], color: 0xc8693c, seg: 8, jitter: 0.3 },
    { prim: 'cyl', size: [b1[2] * 0.62 * k, b1[2] * 1.05 * k, 4.8 * k], at: [0, (b1[0] + 3.1) * k, 0], color: 0xb5532f, seg: 8, jitter: 0.25 },
    // caprock: dark, wide, a little tilted
    { prim: 'blob', size: [b2[2] * k, (b2[1] - b2[0]) * 0.55 * k, b2[2] * 0.88 * k], at: [0.25 * k, (b2[0] + (b2[1] - b2[0]) * 0.5) * k, 0], rot: [0.06, 0, 0.09], color: HOODOO.colors[2], jitter: 0.4 },
    { prim: 'blob', size: [b2[2] * 0.55 * k, 0.8 * k, b2[2] * 0.5 * k], at: [-0.6 * k, (b2[1] - 0.2) * k, 0.4 * k], color: 0x6e3424, jitter: 0.4, minor: true },
  ];
  return parts;
}

export default defineModelBuilder('hoodoo', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(hoodooParts(recipe.height || HOODOO.height), lod, 'hoodoo', rand));
