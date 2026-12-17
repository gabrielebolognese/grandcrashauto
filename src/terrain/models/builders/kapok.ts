import * as THREE from 'three';
import { Rng } from '../../../core/rng';
import type { ModelPart } from '../../biomes/types';
import { Geo } from '../../scatterModels';
import { defineModelBuilder, partsGeometry } from '../parts';
import { octa } from './oak';

/**
 * B06 · `builder: 'kapok'`: the jungle giant, 55 m at scale 1 (base at y = 0). A smooth pale-grey column that rises
 * clean out of the canopy, five blade-thin BUTTRESS roots flaring 7 m out at its foot, four heavy limbs at 70 % and a
 * two-tier umbrella crown 30 m across (dark underneath, sunlit on top), a few epiphyte tufts on the limbs.
 * 3 LODs: ~420 / 46 / 12 triangles. Leaves green-dominant (leafTint-safe), bark grey.
 */
const BARK = 0x9a9482;
const BARK_DARK = 0x7c7768;
const ROOT = 0x8a8370;
const LEAF = 0x2f7d45;
const LEAF_HI = 0x57a646;
const LEAF_DARK = 0x1f5e3a;
const EPI = 0x6f9a3a;

/** A buttress fin: a thin triangular slab from the trunk (r0, at height h) out to the ground at radius r1. */
function finParts(H: number, n: number, rot: number): ModelPart[] {
  const k = H / 55;
  const out: ModelPart[] = [];
  for (let i = 0; i < n; i++) {
    const a = rot + (i / n) * Math.PI * 2;
    const len = (5.2 + 1.6 * Math.sin(i * 2.3 + rot)) * k;
    const hgt = (6.5 + 1.5 * Math.cos(i * 1.7)) * k;
    // a thin slab in the radial plane whose top edge runs from the trunk (hgt up) down to the ground `len` out; the
    // rest of the slab is buried, so the visible part reads as a triangular fin
    const tilt = Math.atan2(hgt, len);
    const L = Math.sqrt(len * len + hgt * hgt) + 0.6 * k;
    const half = 1.3 * k;
    const r = 0.8 * k + len * 0.5 - half * Math.sin(tilt);
    const y = hgt * 0.5 - half * Math.cos(tilt);
    out.push({ prim: 'box', size: [L, 2 * half, 0.5 * k], at: [Math.cos(a) * r, y, Math.sin(a) * r], rot: [0, -a, -tilt], color: i % 2 ? ROOT : BARK_DARK });
  }
  return out;
}

export function kapokParts(H: number): ModelPart[] {
  const k = H / 55;
  const s = (v: number) => v * k;
  const parts: ModelPart[] = [
    // the column: a slight flare at the foot, smooth to the limbs
    { prim: 'cyl', size: [s(1.15), s(1.9), s(6)], color: BARK_DARK, seg: 9 },
    { prim: 'cyl', size: [s(1.0), s(1.15), s(34)], at: [0, s(6), 0], color: BARK, seg: 9 },
    ...finParts(H, 5, 0.4),
    // four heavy limbs spreading out under the crown
    { prim: 'cyl', size: [s(0.35), s(0.8), s(12)], at: [0, s(37), 0], rot: [0, 0, -1.0], color: BARK, seg: 5 },
    { prim: 'cyl', size: [s(0.35), s(0.8), s(12)], at: [0, s(37.5), 0], rot: [0, 0, 1.05], color: BARK, seg: 5 },
    { prim: 'cyl', size: [s(0.32), s(0.75), s(11)], at: [0, s(38), 0], rot: [1.0, 0, 0], color: BARK_DARK, seg: 5 },
    { prim: 'cyl', size: [s(0.32), s(0.75), s(11)], at: [0, s(38.5), 0], rot: [-1.05, 0, 0], color: BARK_DARK, seg: 5 },
    { prim: 'cyl', size: [s(0.5), s(0.9), s(10)], at: [0, s(39), 0], color: BARK, seg: 6, minor: true },
    // lower umbrella tier: wide flat clumps on the limb ends + a dark skirt
    { prim: 'ico', size: [s(7.5), s(3.2), s(7.5)], at: [s(9.6), s(44), 0], color: LEAF, jitter: 0.22 },
    { prim: 'ico', size: [s(7.2), s(3.0), s(7.2)], at: [s(-9.8), s(44.5), s(0.6)], color: LEAF, jitter: 0.22 },
    { prim: 'ico', size: [s(7.0), s(3.1), s(7.0)], at: [s(0.4), s(44.2), s(9.4)], color: LEAF_DARK, jitter: 0.22 },
    { prim: 'ico', size: [s(7.0), s(3.0), s(7.0)], at: [s(-0.6), s(44.8), s(-9.6)], color: LEAF, jitter: 0.22 },
    { prim: 'ico', size: [s(10.5), s(2.4), s(10.5)], at: [0, s(42.4), 0], color: LEAF_DARK, jitter: 0.18 },
    // upper tier: a sunlit dome
    { prim: 'ico', size: [s(9.5), s(3.6), s(9.5)], at: [0, s(48.5), 0], color: LEAF_HI, jitter: 0.22 },
    { prim: 'ico', size: [s(5.5), s(2.6), s(5.5)], at: [s(5.5), s(47.6), s(5)], color: LEAF, jitter: 0.2, minor: true },
    { prim: 'ico', size: [s(5.2), s(2.4), s(5.2)], at: [s(-5.6), s(47.8), s(-4.6)], color: LEAF_HI, jitter: 0.2, minor: true },
    // epiphyte tufts along the limbs
    { prim: 'ico', size: [s(1.2), s(0.8), s(1.2)], at: [s(4.6), s(40.2), 0], color: EPI, jitter: 0.3, minor: true },
    { prim: 'ico', size: [s(1.1), s(0.7), s(1.1)], at: [0, s(40.6), s(-4.4)], color: EPI, jitter: 0.3, minor: true },
    { prim: 'ico', size: [s(1.0), s(0.8), s(1.0)], at: [s(0.9), s(22), s(0.6)], color: EPI, jitter: 0.3, minor: true },
  ];
  return parts;
}

/** Mid / far LODs: capless 5-sided column + 2 flat clumps (46 tris) · 4-sided column + a flat octahedron (12). */
export function kapokLowGeometry(H: number, lod: 1 | 2): THREE.BufferGeometry {
  const k = H / 55;
  const g = new Geo();
  const rng = new Rng(5507);
  if (lod === 1) {
    g.frustum(5, 0, 1.6 * k, 40 * k, 0.9 * k, new THREE.Color(BARK), null);
    g.blob(0, 44 * k, 0, 13 * k, 3.4 * k, 13 * k, 0, new THREE.Color(LEAF), new THREE.Color(LEAF_DARK), rng, 0.15);
    g.blob(0, 48.5 * k, 0, 8.5 * k, 3.2 * k, 8.5 * k, 0, new THREE.Color(LEAF_HI), new THREE.Color(LEAF), rng, 0.15);
  } else {
    g.frustum(4, 0, 1.4 * k, 42 * k, 0.9 * k, new THREE.Color(BARK), null);
    octa(g, 0, 45.5 * k, 0, 14 * k, 5 * k, LEAF, LEAF_DARK);
  }
  return g.build();
}

export default defineModelBuilder('kapok', (recipe, lod, rand): THREE.BufferGeometry =>
  lod === 0 ? partsGeometry(kapokParts(recipe.height || 55), 0, 'kapok', rand) : kapokLowGeometry(recipe.height || 55, lod),
);
