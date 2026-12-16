import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { GLOW, VIOLET } from '../../gen/violet';
import { defineModelBuilder, partsGeometry } from '../recipe';

/**
 * B14 · `builder: 'lanternTree'`: the spindly lantern tree, 20 m at scale 1: a thin indigo trunk, three crooked silver
 * branches with orchid tufts, and 7 luminous pods hanging from them (gold / pink, glow codes 4 / 5: they vanish when the
 * instance is "spent" after its pods popped). `LANTERN_PODS` = the pod centres in model space at scale 1 (pods.ts
 * derives every pod from the tree instances: base + yaw-rotated offset × scale). 3 LODs: 172 / 74 / 74 triangles (the
 * rule's radius keeps it inside the mid band; the far LOD is never drawn).
 */
export const LANTERN_H0 = 20;
/** Pod radius at scale 1 (m). */
export const LANTERN_POD_R = 0.6;

const BRANCH = [
  { a: 0.45, y: 10.2, th: 0.95, len: 4.4 },
  { a: 0.45 + 2.0944, y: 11.6, th: 0.85, len: 3.8 },
  { a: 0.45 + 4.1888, y: 12.8, th: 1.05, len: 3.4 },
];
const tipOf = (b: (typeof BRANCH)[number], f: number): [number, number, number] => [
  Math.sin(b.th) * Math.cos(b.a) * b.len * f,
  b.y + Math.cos(b.th) * b.len * f,
  Math.sin(b.th) * Math.sin(b.a) * b.len * f,
];

/** Pod centres (model space, scale 1): under each branch tip, half-way along each branch, one near branch 0's base. */
export const LANTERN_PODS: readonly (readonly [number, number, number])[] = (() => {
  const out: [number, number, number][] = [];
  for (const b of BRANCH) {
    const t = tipOf(b, 1);
    out.push([t[0], t[1] - 1.5, t[2]]);
    const m = tipOf(b, 0.55);
    out.push([m[0], m[1] - 1.0, m[2]]);
  }
  const s = tipOf(BRANCH[0], 0.25);
  out.push([s[0], s[1] - 0.9, s[2]]);
  return out;
})();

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
    for (const b of BRANCH) {
      parts.push({ prim: 'cyl', size: [s(0.07), s(0.16), s(b.len)], at: [0, s(b.y), 0], rot: [0, -b.a, -b.th], color: VIOLET.trunkSilver, seg: 3 });
      const t = tipOf(b, 1);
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
