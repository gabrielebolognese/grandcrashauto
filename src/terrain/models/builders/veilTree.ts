import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { GLOW, VIOLET } from '../../gen/violet';
import { defineModelBuilder, partsGeometry } from '../recipe';

/**
 * B14 · `builder: 'veilTree'`: the weeping veil tree, 15 m at scale 1: a slender silver trunk under a deep-violet
 * umbrella crown with a domed top, ten pale strands hanging from its rim that glow cyan at night (glow code 2). The
 * strands only exist on the near LOD (≤ 150 m: "no strands beyond 120 m" on low too). 3 LODs: 118 / 24 / 24 triangles
 * (the rule's radius keeps it inside the mid band, so the far LOD is never drawn).
 */
const H0 = 15;

export function veilTreeParts(H: number, lod: 0 | 1 | 2): ModelPart[] {
  const k = H / H0;
  const s = (v: number) => v * k;
  if (lod > 0) {
    return [
      { prim: 'cyl', size: [s(0.22), s(0.4), s(9.6)], color: VIOLET.trunkSilver, seg: 3 },
      { prim: 'cone', size: [s(5.8), s(3.4)], at: [0, s(9.2), 0], color: VIOLET.deep, seg: 6, glow: 0.6, glowCode: GLOW.leaf },
    ];
  }
  const parts: ModelPart[] = [
    { prim: 'cyl', size: [s(0.22), s(0.4), s(10.2)], color: VIOLET.trunkSilver, seg: 5 },
    { prim: 'cone', size: [s(5.6), s(2.8)], at: [0, s(9.2), 0], color: VIOLET.deep, seg: 9, glow: 0.5, glowCode: GLOW.leaf, jitter: 0.1 },
    { prim: 'ico', size: [s(3.6), s(1.5), s(3.6)], at: [0, s(11.5), 0], color: VIOLET.leaf, glow: 0.7, glowCode: GLOW.leaf, jitter: 0.2 },
  ];
  // ten strands hanging from the rim (cones pointing down), a little splayed
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2 + (i % 2) * 0.21;
    const r = s(4.5 + 0.9 * ((i * 7) % 3) * 0.5);
    const len = s(4.6 + 3.0 * (((i * 5) % 7) / 6));
    const lean = 0.06 + 0.05 * (i % 3);
    parts.push({
      prim: 'cone',
      size: [s(0.17), len],
      at: [Math.cos(a) * r, s(9.35), Math.sin(a) * r],
      rot: [Math.PI + Math.sin(a) * lean, 0, -Math.cos(a) * lean],
      color: VIOLET.paleLilac,
      seg: 3,
      glow: 1,
      glowCode: GLOW.cyan,
      minor: true,
    });
  }
  return parts;
}

export default defineModelBuilder('veilTree', (recipe, lod, rand): THREE.BufferGeometry =>
  partsGeometry(veilTreeParts(recipe.height || H0, lod), 0, 'veilTree', rand, true),
);
