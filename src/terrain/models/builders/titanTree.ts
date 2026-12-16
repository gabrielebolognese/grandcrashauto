import type * as THREE from 'three';
import { TITAN } from '../../titans/lattice';
import { Geo, blobGeo, trunkGeo } from '../../titans/mesh';
import { defineModelBuilder } from '../recipe';

/**
 * B16 · `builder: 'titanTree'`: a whole titan at recipe scale (`recipe.height` tall, base radius 4.5 % of it), trunk
 * with flare + bark ridges + buttress lobes, rounded into a crown cap (TODO(W04): giants can draw titans from this
 * recipe; the live module src/features/biome-titans builds per-titan limbs / cities from the pure layout instead).
 * LOD 0 full · 1 · 2 far silhouette (≤ 600 triangles).
 */
export default defineModelBuilder('titanTree', (recipe, lod, rand): THREE.BufferGeometry => {
  const H = recipe.height;
  const R0 = TITAN.rK * H;
  const roots: number[] = [];
  const n = lod === 2 ? 0 : 7;
  for (let k = 0; k < n; k++) roots.push((k / n) * Math.PI * 2 + rand() * 0.3);
  const g = new Geo();
  const sides = lod === 0 ? 40 : lod === 1 ? 16 : 7;
  const rings = lod === 0 ? 36 : lod === 1 ? 14 : 6;
  trunkGeo(g, H, R0, roots, sides, rings, Math.floor(rand() * 1e6));
  const top = H * 0.94;
  blobGeo(g, { x: 0, y: top + H * 0.02, z: 0, r: H * 0.07, limb: -1, sy: 0.7 }, lod === 0 ? 4 : 1, lod === 0 ? 2 : lod === 1 ? 1 : 0, 77);
  return g.toGeometry().toNonIndexed();
});
