import type * as THREE from 'three';
import { Geo, blobGeo, limbGeo } from '../../titans/mesh';
import { defineModelBuilder } from '../recipe';

/**
 * B16 · `builder: 'titanLimb'`: one titan limb at recipe scale (`recipe.height` = its length along +X), a lofted
 * tapered tube with a slight upward curve and its leaf cluster at the tip. The live module builds every titan's
 * limbs from the pure layout (src/terrain/titans/gen.ts) with the same code.
 */
export default defineModelBuilder('titanLimb', (recipe, lod, rand): THREE.BufferGeometry => {
  const L = recipe.height;
  const r0 = L * 0.035;
  const pitch = 0.2 + 0.2 * rand();
  const limb = {
    y: 0, az: Math.PI / 2, len: L, deck: false, strip: false,
    p0: [0, 0, 0] as [number, number, number],
    p1: [L * 0.5 * Math.cos(pitch), L * 0.5 * Math.sin(pitch), 0] as [number, number, number],
    p2: [L * 0.5 * Math.cos(pitch) + L * 0.5, L * 0.5 * Math.sin(pitch) + L * 0.04, 0] as [number, number, number],
    r0, r1: r0 * 0.66, r2: r0 * 0.3,
  };
  const g = new Geo();
  limbGeo(g, limb, lod === 0 ? 14 : lod === 1 ? 8 : 5, lod === 0 ? 18 : lod === 1 ? 8 : 3, 5);
  blobGeo(g, { x: limb.p2[0], y: limb.p2[1] + L * 0.05, z: 0, r: L * 0.17, limb: 0, sy: 0.65 }, lod === 0 ? 3 : 1, lod === 0 ? 2 : lod === 1 ? 1 : 0, 31);
  return g.toGeometry().toNonIndexed();
});
