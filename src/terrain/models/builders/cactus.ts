import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { CACTUS } from '../desertDims';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B05 · `builder: 'cactus'`: a pillar cactus, `recipe.height` tall (9 m at scale 1: the rule scales it to 4–12 m),
 * base at y = 0: a ribbed column (alternating rib colours, 10 sides) with a rounded crown, three arms that elbow out
 * and turn up (desertDims CACTUS), a few pink-cream blossoms on top. LOD 1 = 6 sides, LOD 2 = 4 sides and no blossoms.
 */
export function cactusParts(H: number): ModelPart[] {
  const k = H / CACTUS.height;
  const R = CACTUS.radius * k;
  const col = CACTUS.color;
  const dark = 0x5a7440;
  const parts: ModelPart[] = [
    { prim: 'cyl', size: [R, R * 1.08, H * 0.94], color: col, seg: 10 },
    { prim: 'cyl', size: [R * 1.02, R * 1.1, H * 0.5], color: dark, seg: 5, rot: [0, Math.PI / 10, 0], minor: true },
    { prim: 'sphere', size: [R, R * 0.75, R], at: [0, H * 0.94, 0], color: col, seg: 8 },
  ];
  for (const [y, yaw, out, up] of CACTUS.arms) {
    const r = R * 0.68;
    const cx = Math.cos(yaw);
    const cz = -Math.sin(yaw);
    // elbow: out along the yaw direction (cyl along +Y turned onto +X, then yawed)
    parts.push({ prim: 'cyl', size: [r, r, out * k], at: [0, y * k, 0], rot: [0, yaw, -Math.PI / 2], color: col, seg: 7 });
    parts.push({ prim: 'sphere', size: [r * 1.05], at: [cx * out * k, y * k, cz * out * k], color: col, seg: 6 });
    parts.push({ prim: 'cyl', size: [r * 0.92, r, up * k], at: [cx * out * k, y * k, cz * out * k], color: col, seg: 7 });
    parts.push({ prim: 'sphere', size: [r * 0.92, r * 0.7, r * 0.92], at: [cx * out * k, (y + up) * k, cz * out * k], color: col, seg: 6 });
  }
  for (let i = 0; i < 3; i++) {
    const a = i * 2.1 + 0.4;
    parts.push({ prim: 'blob', size: [0.12 * k + 0.05], at: [Math.cos(a) * R * 0.5, H * 0.94 + R * 0.62, Math.sin(a) * R * 0.5], color: i === 1 ? 0xffd8e0 : 0xf6e8c8, minor: true });
  }
  return parts;
}

export default defineModelBuilder('cactus', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(cactusParts(recipe.height || CACTUS.height), lod, 'cactus', rand));
