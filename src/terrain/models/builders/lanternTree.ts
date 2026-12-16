import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { GLOW, VIOLET } from '../../gen/violet';
import { LANTERN_BRANCHES, LANTERN_H0, LANTERN_POD_R, LANTERN_PODS, lanternBranchTip } from '../lanternDims';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B14 · `builder: 'lanternTree'`: the spindly lantern tree, 20 m at scale 1: a thin indigo trunk, three crooked silver
 * branches with orchid tufts, and 7 luminous pods hanging from them (gold / pink, glow codes 4 / 5: they vanish when the
 * instance is "spent" after its pods popped). Pod centres and branch dimensions: ../lanternDims.ts (shared with the live
 * pods). 3 LODs: 172 / 74 / 74 triangles (the rule's radius keeps it inside the mid band; the far LOD is never drawn).
 */
export function lanternTreeParts(H: number, lod: 0 | 1 | 2): ModelPart[] {
  const k = H / LANTERN_H0;
  const s = (v: number) => v * k;
  const parts: ModelPart[] = [];
  if (lod > 0) {
    parts.push(
      { prim: 'cyl', size: [s(0.18), s(0.4), s(13.6)], color: VIOLET.trunk, seg: 3 },
      { prim: 'ico', size: [s(2.8), s(2.0), s(2.8)], at: [0, s(13.8), 0], color: VIOLET.orchid, glow: 0.6, glowCode: GLOW.leaf, jitter: 0.2 },
    );
  } else {
    parts.push({ prim: 'cyl', size: [s(0.18), s(0.4), s(14)], color: VIOLET.trunk, seg: 5 });
    for (const b of LANTERN_BRANCHES) {
      parts.push({ prim: 'cyl', size: [s(0.07), s(0.16), s(b.len)], at: [0, s(b.y), 0], rot: [0, -b.a, -b.th], color: VIOLET.trunkSilver, seg: 3 });
      const t = lanternBranchTip(b, 1);
      parts.push({ prim: 'ico', size: [s(1.4), s(1.05), s(1.4)], at: [s(t[0]), s(t[1] + 0.3), s(t[2])], color: VIOLET.orchid, glow: 0.7, glowCode: GLOW.leaf, jitter: 0.25 });
    }
  }
  LANTERN_PODS.forEach((p, i) => {
    const gold = i % 2 === 0;
    parts.push({
      prim: 'sphere',
      size: [s(LANTERN_POD_R * 0.85), s(LANTERN_POD_R * 1.1), s(LANTERN_POD_R * 0.85)],
      at: [s(p[0]), s(p[1]), s(p[2])],
      color: gold ? VIOLET.glowGold : 0xff9ae0,
      seg: lod > 0 ? 3 : 4,
      glow: 1,
      glowCode: gold ? GLOW.podGold : GLOW.podPink,
    });
  });
  return parts;
}

export default defineModelBuilder('lanternTree', (recipe, lod, rand): THREE.BufferGeometry =>
  partsGeometry(lanternTreeParts(recipe.height || LANTERN_H0, lod), 0, 'lanternTree', rand, true),
);
