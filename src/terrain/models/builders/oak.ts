import * as THREE from 'three';
import { Rng } from '../../../core/rng';
import type { ModelPart } from '../../biomes/types';
import { Geo } from '../../scatterModels';
import { defineModelBuilder, partsGeometry } from '../recipe';

/**
 * B03 · `builder: 'oak'`: a broad temperate oak, 15 m at scale 1 (base at y = 0): a stout dark trunk, two crooked
 * limbs and a round crown of jittered clumps (darker underneath, sunlit on top). 3 LODs: ~200 / 28 / 8 triangles.
 * Leaves are green-dominant and the bark is not, so a `leafTint` model turns only the leaves autumn orange / red / gold.
 */
const BARK = 0x5b4a3a;
const BARK_DARK = 0x4a3c30;
const LEAF = 0x5e9a52;
const LEAF_HI = 0x72b062;
const LEAF_DARK = 0x4c8749;

/** Mid / far LODs at the legacy trees' budget: a capless 4-sided trunk + one clump (28 tris), an octahedron (8). */
export function oakLowGeometry(H: number, lod: 1 | 2): THREE.BufferGeometry {
  const k = H / 15;
  const g = new Geo();
  const rng = new Rng(1515);
  if (lod === 1) {
    g.frustum(4, 0, 0.62 * k, 6.8 * k, 0.4 * k, new THREE.Color(BARK), null);
    g.blob(0, 10 * k, 0, 5.0 * k, 3.9 * k, 5.0 * k, 0, new THREE.Color(LEAF), new THREE.Color(LEAF_DARK), rng, 0.2);
  } else {
    octa(g, 0, 9.8 * k, 0, 5.4 * k, 4.4 * k, LEAF, LEAF_DARK);
  }
  return g.build();
}

/** A shaded octahedron (far impostor clump). */
export function octa(g: Geo, x: number, y: number, z: number, rx: number, ry: number, hex: number, dark: number): void {
  const o = new THREE.OctahedronGeometry(1, 0);
  const p = o.getAttribute('position');
  const v = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const c0 = new THREE.Color(hex);
  const c1 = new THREE.Color(dark);
  for (let i = 0; i < p.count; i += 3) {
    for (let j = 0; j < 3; j++) v[j].fromBufferAttribute(p, i + j).multiply(new THREE.Vector3(rx, ry, rx)).add(new THREE.Vector3(x, y, z));
    g.triV(v[0], v[1], v[2], v[0].y + v[1].y + v[2].y < 3 * y ? c1 : c0);
  }
  o.dispose();
}

export function oakParts(H: number): ModelPart[] {
  const k = H / 15;
  const s = (v: number) => v * k;
  return [
    { prim: 'cyl', size: [s(0.42), s(0.64), s(6.4)], color: BARK, seg: 7 },
    // two crooked limbs reaching into the crown
    { prim: 'cyl', size: [s(0.14), s(0.26), s(4.4)], at: [s(0.2), s(4.6), 0], rot: [0, 0, -0.85], color: BARK_DARK, seg: 4, minor: true },
    { prim: 'cyl', size: [s(0.13), s(0.24), s(4.0)], at: [s(-0.15), s(5.0), s(0.1)], rot: [0.75, 0, 0.5], color: BARK_DARK, seg: 4, minor: true },
    // the crown: a big centre clump, four side clumps, a sunlit top and a shaded skirt
    { prim: 'ico', size: [s(4.6), s(3.6), s(4.6)], at: [0, s(10.2), 0], color: LEAF, jitter: 0.24 },
    { prim: 'ico', size: [s(3.1), s(2.6), s(3.1)], at: [s(3.4), s(9.4), s(0.6)], color: LEAF, jitter: 0.22 },
    { prim: 'ico', size: [s(2.9), s(2.5), s(2.9)], at: [s(-3.2), s(9.8), s(-0.8)], color: LEAF_DARK, jitter: 0.22 },
    { prim: 'ico', size: [s(3.0), s(2.4), s(3.0)], at: [s(0.5), s(9.2), s(3.3)], color: LEAF_HI, jitter: 0.22 },
    { prim: 'ico', size: [s(2.8), s(2.4), s(2.8)], at: [s(-0.7), s(9.6), s(-3.2)], color: LEAF, jitter: 0.22 },
    { prim: 'ico', size: [s(3.0), s(2.3), s(3.0)], at: [s(0.6), s(12.7), s(-0.4)], color: LEAF_HI, jitter: 0.2 },
    { prim: 'ico', size: [s(3.5), s(1.8), s(3.5)], at: [s(-0.4), s(7.9), s(0.6)], color: LEAF_DARK, jitter: 0.2, minor: true },
  ];
}

export default defineModelBuilder('oak', (recipe, lod, rand): THREE.BufferGeometry =>
  lod === 0 ? partsGeometry(oakParts(recipe.height || 15), 0, 'oak', rand) : oakLowGeometry(recipe.height || 15, lod),
);
