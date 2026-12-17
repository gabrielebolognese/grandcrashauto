import * as THREE from 'three';
import { Rng } from '../../../core/rng';
import type { ModelPart } from '../../biomes/types';
import { Geo } from '../../scatterModels';
import { defineModelBuilder, partsGeometry } from '../parts';
import { octa } from './oak';

/**
 * B10 · `builder: 'cypress'`: a bald cypress, 20 m at scale 1 (base at y = 0, usually standing in water): a flared,
 * fluted buttress foot, a straight tapering trunk, a few level limbs and a FLAT-TOPPED, layered crown of feathery pads,
 * with curtains of grey moss hanging from the limbs (minor parts: gone on the far LODs, so the moss drops beyond the
 * near band). 3 LODs: ~420 / 46 / 10 triangles. Leaves green-dominant (leafTint).
 */
const BARK = 0x7a6a56;
const BARK_DARK = 0x5e5142;
const KNEE = 0x6a5a44;
const LEAF = 0x4f6a3a;
const LEAF_DARK = 0x3d5530;
const LEAF_HI = 0x6a7f44;
const MOSS = 0x9aa88a;
const MOSS_DARK = 0x86947a;

export function cypressParts(H: number): ModelPart[] {
  const k = H / 20;
  const s = (v: number) => v * k;
  const parts: ModelPart[] = [
    // the flared, fluted foot (sits in the mud / water) and the trunk
    { prim: 'lathe', size: [s(1.9), 0, s(1.25), s(0.7), s(0.8), s(2.0), s(0.56), s(3.6)], color: KNEE, seg: 7, jitter: 0.2 },
    { prim: 'cyl', size: [s(0.2), s(0.56), s(14.5)], at: [0, s(3.5), 0], color: BARK, seg: 6 },
    // level limbs carrying the pads
    { prim: 'cyl', size: [s(0.07), s(0.16), s(4.6)], at: [0, s(12.2), 0], rot: [0, 0, -1.35], color: BARK_DARK, seg: 3 },
    { prim: 'cyl', size: [s(0.07), s(0.15), s(4.0)], at: [0, s(13.6), 0], rot: [1.3, 0, 0.2], color: BARK_DARK, seg: 3 },
    { prim: 'cyl', size: [s(0.06), s(0.14), s(3.8)], at: [0, s(11.0), 0], rot: [-1.25, 0, -0.3], color: BARK_DARK, seg: 3, minor: true },
    { prim: 'cyl', size: [s(0.06), s(0.14), s(3.6)], at: [0, s(15.4), 0], rot: [0.2, 0, 1.3], color: BARK_DARK, seg: 3, minor: true },
    // the flat, layered crown (feathery pads in tiers)
    { prim: 'ico', size: [s(3.8), s(1.15), s(3.6)], at: [s(0.3), s(18.6), s(-0.4)], color: LEAF, jitter: 0.3 },
    { prim: 'ico', size: [s(2.8), s(0.95), s(2.7)], at: [s(3.6), s(15.6), s(0.6)], color: LEAF_DARK, jitter: 0.3 },
    { prim: 'ico', size: [s(2.6), s(0.9), s(2.5)], at: [s(-2.8), s(14.3), s(-1.4)], color: LEAF_HI, jitter: 0.3 },
    { prim: 'ico', size: [s(2.4), s(0.85), s(2.3)], at: [s(0.6), s(13.0), s(3.2)], color: LEAF, jitter: 0.3 },
    { prim: 'ico', size: [s(2.2), s(0.8), s(2.1)], at: [s(-0.8), s(16.6), s(2.4)], color: LEAF_DARK, jitter: 0.3, minor: true },
    { prim: 'ico', size: [s(2.0), s(0.75), s(2.0)], at: [s(1.2), s(11.4), s(-3.0)], color: LEAF_HI, jitter: 0.3, minor: true },
  ];
  // curtains of grey moss hanging under the pads and limbs (thin flat sheets, slightly turned)
  const M: [number, number, number, number, number, number][] = [
    // x, top y, z, length, width, yaw
    [3.2, 15.1, 0.5, 4.2, 1.5, 0.3],
    [-2.6, 13.8, -1.2, 3.8, 1.3, 1.1],
    [0.7, 12.5, 3.0, 3.4, 1.2, -0.4],
    [1.9, 12.0, -0.2, 3.0, 0.9, 1.6],
    [-0.6, 18.0, -0.9, 2.6, 1.1, 0.7],
    [-1.6, 11.0, 1.6, 2.8, 0.8, -1.0],
    [2.6, 13.4, -2.3, 3.2, 1.0, 2.2],
  ];
  M.forEach(([x, y, z, L, W, yaw], i) => {
    parts.push({ prim: 'box', size: [s(W), s(L), s(0.05)], at: [s(x), s(y - L / 2), s(z)], rot: [0.04 * (i % 3), yaw, 0.05], color: i % 2 ? MOSS : MOSS_DARK, minor: true });
  });
  return parts;
}

export function cypressLowGeometry(H: number, lod: 1 | 2): THREE.BufferGeometry {
  const k = H / 20;
  const g = new Geo();
  const rng = new Rng(1010);
  if (lod === 1) {
    g.frustum(5, 0, 1.4 * k, 2.4 * k, 0.5 * k, new THREE.Color(KNEE), null);
    g.frustum(4, 2.2 * k, 0.5 * k, 17 * k, 0.22 * k, new THREE.Color(BARK), null);
    g.blob(0.6 * k, 16.4 * k, 0, 5.6 * k, 2.2 * k, 5.2 * k, 0, new THREE.Color(LEAF), new THREE.Color(LEAF_DARK), rng, 0.2);
  } else {
    g.frustum(3, 0, 0.9 * k, 14 * k, 0.2 * k, new THREE.Color(BARK), null);
    octa(g, 0.4 * k, 16.2 * k, 0, 5.8 * k, 2.6 * k, LEAF, LEAF_DARK);
  }
  return g.build();
}

export default defineModelBuilder('cypress', (recipe, lod, rand): THREE.BufferGeometry =>
  lod === 0 ? partsGeometry(cypressParts(recipe.height || 20), 0, 'cypress', rand) : cypressLowGeometry(recipe.height || 20, lod),
);
