import * as THREE from 'three';
import { Rng } from '../../../core/rng';
import type { ModelPart } from '../../biomes/types';
import { Geo } from '../../scatterModels';
import { defineModelBuilder, partsGeometry } from '../recipe';
import { octa } from './oak';

/**
 * B03 · `builder: 'birch'`: a slim white birch, 13 m at scale 1: a pale trunk with black bark marks rising through
 * a narrow, airy crown of light-green clumps. 3 LODs: ~150 / 26 / 8 triangles. The bark is r ≥ g (white, black), the
 * leaves green-dominant: a `leafTint` model turns them gold in autumn and the trunk stays white.
 */
const BARK = 0xe9e4d8;
const MARK = 0x2e2b28;
const LEAF = 0x9cc46a;
const LEAF_HI = 0xaad27a;
const LEAF_DARK = 0x86b25a;

/** Mid / far LODs: a capless 3-sided white trunk + one tall clump (26 tris), a tall octahedron (8). */
export function birchLowGeometry(H: number, lod: 1 | 2): THREE.BufferGeometry {
  const k = H / 13;
  const g = new Geo();
  const rng = new Rng(1313);
  if (lod === 1) {
    g.frustum(3, 0, 0.22 * k, 10.5 * k, 0.12 * k, new THREE.Color(BARK), null);
    g.blob(0, 9.6 * k, 0, 2.3 * k, 3.6 * k, 2.3 * k, 0, new THREE.Color(LEAF), new THREE.Color(LEAF_DARK), rng, 0.2);
  } else {
    octa(g, 0, 9.4 * k, 0, 2.5 * k, 4.2 * k, LEAF, LEAF_DARK);
  }
  return g.build();
}

export function birchParts(H: number): ModelPart[] {
  const k = H / 13;
  const s = (v: number) => v * k;
  return [
    { prim: 'cyl', size: [s(0.13), s(0.22), s(10.6)], color: BARK, seg: 6 },
    // black lenticel bands
    { prim: 'box', size: [s(0.46), s(0.16), s(0.2)], at: [0, s(1.6), s(0.1)], rot: [0, 0.4, 0], color: MARK, minor: true },
    { prim: 'box', size: [s(0.42), s(0.12), s(0.2)], at: [0, s(3.1), s(-0.08)], rot: [0, 1.6, 0], color: MARK, minor: true },
    { prim: 'box', size: [s(0.38), s(0.14), s(0.18)], at: [0, s(4.7), s(0.08)], rot: [0, 2.7, 0], color: MARK, minor: true },
    // a thin limb
    { prim: 'cyl', size: [s(0.05), s(0.09), s(3.0)], at: [0, s(6.0), 0], rot: [0.2, 0, 0.75], color: BARK, seg: 3, minor: true },
    // the narrow crown: clumps stacked up the trunk, smallest on top
    { prim: 'ico', size: [s(2.4), s(2.2), s(2.4)], at: [s(0.4), s(7.4), s(0.2)], color: LEAF_DARK, jitter: 0.24 },
    { prim: 'ico', size: [s(2.1), s(2.0), s(2.1)], at: [s(-0.5), s(8.9), s(-0.3)], color: LEAF, jitter: 0.22 },
    { prim: 'ico', size: [s(1.9), s(1.9), s(1.9)], at: [s(0.3), s(10.4), s(0.4)], color: LEAF, jitter: 0.22 },
    { prim: 'ico', size: [s(1.5), s(1.6), s(1.5)], at: [s(-0.2), s(11.8), s(-0.1)], color: LEAF_HI, jitter: 0.2 },
    { prim: 'ico', size: [s(0.9), s(1.1), s(0.9)], at: [0, s(12.9), 0], color: LEAF_HI, jitter: 0.18, minor: true },
  ];
}

export default defineModelBuilder('birch', (recipe, lod, rand): THREE.BufferGeometry =>
  lod === 0 ? partsGeometry(birchParts(recipe.height || 13), 0, 'birch', rand) : birchLowGeometry(recipe.height || 13, lod),
);
