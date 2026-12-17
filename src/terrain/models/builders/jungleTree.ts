import * as THREE from 'three';
import { Rng } from '../../../core/rng';
import type { ModelPart } from '../../biomes/types';
import { Geo } from '../../scatterModels';
import { defineModelBuilder, partsGeometry } from '../parts';
import { octa } from './oak';

/**
 * B06 · `builder: 'jungleTree'`: the canopy tree, 25 m at scale 1 (base at y = 0): a slim straight trunk with a few
 * root flares, a lean side limb, and a broad, flat-topped crown of overlapping clumps (the closed green roof of the
 * jungle seen from above), plus a dangling liana. 3 LODs: ~230 / 30 / 8 triangles. Leaves green-dominant (leafTint).
 */
const BARK = 0x6e6150;
const BARK_DARK = 0x56493b;
const LEAF = 0x2f7d45;
const LEAF_HI = 0x4f9a48;
const LEAF_DARK = 0x1f5e3a;
const VINE = 0x3e6a2e;

export function jungleTreeParts(H: number): ModelPart[] {
  const k = H / 25;
  const s = (v: number) => v * k;
  return [
    { prim: 'cyl', size: [s(0.36), s(0.62), s(15.5)], color: BARK, seg: 6 },
    { prim: 'cone', size: [s(1.3), s(2.2)], color: BARK_DARK, seg: 5, minor: true },
    { prim: 'cyl', size: [s(0.12), s(0.24), s(6.5)], at: [0, s(12), 0], rot: [0, 0, -0.75], color: BARK_DARK, seg: 4, minor: true },
    { prim: 'cyl', size: [s(0.12), s(0.22), s(6)], at: [0, s(13), 0], rot: [0.7, 0, 0.6], color: BARK_DARK, seg: 4, minor: true },
    // the flat crown
    { prim: 'ico', size: [s(5.6), s(2.6), s(5.6)], at: [0, s(19.5), 0], color: LEAF, jitter: 0.24 },
    { prim: 'ico', size: [s(3.9), s(2.1), s(3.9)], at: [s(3.9), s(18.6), s(1.2)], color: LEAF_DARK, jitter: 0.22 },
    { prim: 'ico', size: [s(3.7), s(2.0), s(3.7)], at: [s(-3.6), s(18.9), s(-1.4)], color: LEAF, jitter: 0.22 },
    { prim: 'ico', size: [s(3.6), s(2.0), s(3.6)], at: [s(0.8), s(18.4), s(-3.9)], color: LEAF_DARK, jitter: 0.22 },
    { prim: 'ico', size: [s(3.8), s(1.9), s(3.8)], at: [s(-1.2), s(19.0), s(3.8)], color: LEAF_HI, jitter: 0.22 },
    { prim: 'ico', size: [s(3.4), s(1.6), s(3.4)], at: [s(0.4), s(21.6), s(0.3)], color: LEAF_HI, jitter: 0.2 },
    // a liana hanging from the crown
    { prim: 'cyl', size: [s(0.06), s(0.06), s(9)], at: [s(4.2), s(8.6), s(1.1)], rot: [0.05, 0, 0.04], color: VINE, seg: 3, minor: true },
  ];
}

export function jungleTreeLowGeometry(H: number, lod: 1 | 2): THREE.BufferGeometry {
  const k = H / 25;
  const g = new Geo();
  const rng = new Rng(2525);
  if (lod === 1) {
    g.frustum(4, 0, 0.55 * k, 16 * k, 0.32 * k, new THREE.Color(BARK), null);
    g.blob(0, 19.2 * k, 0, 7.6 * k, 3.2 * k, 7.6 * k, 0, new THREE.Color(LEAF), new THREE.Color(LEAF_DARK), rng, 0.2);
  } else {
    octa(g, 0, 19 * k, 0, 7.8 * k, 3.6 * k, LEAF, LEAF_DARK);
  }
  return g.build();
}

export default defineModelBuilder('jungleTree', (recipe, lod, rand): THREE.BufferGeometry =>
  lod === 0 ? partsGeometry(jungleTreeParts(recipe.height || 25), 0, 'jungleTree', rand) : jungleTreeLowGeometry(recipe.height || 25, lod),
);
