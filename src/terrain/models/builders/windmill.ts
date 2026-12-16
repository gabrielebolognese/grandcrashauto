import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { WINDMILL_HEIGHT } from '../farmDims';
import { defineModelBuilder, partsGeometry } from '../recipe';

/**
 * B02 · `builder: 'windmill'`: an old smock mill at recipe scale (the cap top at `recipe.height`, 19.5 m at scale 1):
 * stone plinth, a TAPERED OCTAGON body of cream boards, the reefing gallery, windows and the door facing +Z, a
 * slate cap with the windshaft housing pointing at the hub (farmDims `WINDMILL_HUB`, where the sails attach). The sails are a
 * separate model (`builder: 'windmillSails'`, `mat: 'rotor'`): they spin in the vertex shader.
 */
export function windmillParts(k: number): ModelPart[] {
  const s = (v: number) => v * k;
  return [
    { prim: 'cyl', size: [s(4.0), s(4.4), s(3.2)], color: 0xd8cbb4, seg: 8, jitter: 0.04 },
    { prim: 'cyl', size: [s(2.3), s(3.6), s(13.6)], at: [0, s(3.15), 0], color: 0xefe5cf, seg: 8 },
    { prim: 'cyl', size: [s(4.7), s(4.7), s(0.35)], at: [0, s(6.0), 0], color: 0x8a6a48, seg: 8 },
    { prim: 'torus', size: [s(4.55), s(0.07)], at: [0, s(7.1), 0], rot: [Math.PI / 2, 0, 0], color: 0x6b4f35, seg: 8, minor: true },
    { prim: 'box', size: [s(1.3), s(2.3), s(0.25)], at: [0, s(1.15), s(4.2)], color: 0x6b4f35 },
    { prim: 'box', size: [s(0.8), s(1.0), s(0.2)], at: [0, s(9.2), s(2.95)], rot: [-0.08, 0, 0], color: 0x4a4d57, minor: true },
    { prim: 'box', size: [s(0.7), s(0.9), s(0.2)], at: [0, s(12.6), s(2.62)], rot: [-0.08, 0, 0], color: 0x4a4d57, minor: true },
    { prim: 'box', size: [s(0.7), s(0.9), s(0.2)], at: [s(2.7), s(10.8), 0], rot: [0, Math.PI / 2, -0.08], color: 0x4a4d57, minor: true },
    { prim: 'sphere', size: [s(2.85), s(2.3), s(3.25)], at: [0, s(16.9), 0], color: 0x5e6273, seg: 10 },
    { prim: 'box', size: [s(1.15), s(1.15), s(2.4)], at: [0, s(17.6), s(2.5)], rot: [-0.1, 0, 0], color: 0x6b4f35 },
    { prim: 'cone', size: [s(0.3), s(1.4)], at: [0, s(19.0), 0], color: 0x6b4f35, seg: 5, minor: true },
  ];
}

/** The four sails (centred on the hub = the origin, in the XY plane, facing +Z): stocks, canvas, lattice bars. */
export function sailsParts(k: number): ModelPart[] {
  const parts: ModelPart[] = [{ prim: 'ico', size: [0.6 * k], at: [0, 0, 0.15 * k], color: 0x5a4330 }];
  for (let a = 0; a < 4; a++) {
    const ang = a * (Math.PI / 2) + 0.35;
    const dx = Math.cos(ang);
    const dy = Math.sin(ang);
    const px = -dy;
    const py = dx;
    const rot: [number, number, number] = [0, 0, ang - Math.PI / 2];
    parts.push(
      { prim: 'box', size: [0.34 * k, 10.4 * k, 0.32 * k], at: [dx * 5.4 * k, dy * 5.4 * k, 0.05 * k], rot, color: 0x6b4f35 },
      { prim: 'box', size: [1.95 * k, 8.0 * k, 0.08 * k], at: [(dx * 6.3 + px * 1.12) * k, (dy * 6.3 + py * 1.12) * k, -0.06 * k], rot, color: 0xf1e6d2 },
    );
    for (let b = 0; b < 3; b++) {
      const r = (3.2 + b * 2.9) * k;
      parts.push({ prim: 'box', size: [2.2 * k, 0.09 * k, 0.12 * k], at: [dx * r + px * 1.12 * k, dy * r + py * 1.12 * k, 0.02 * k], rot, color: 0x8a6a48, minor: true });
    }
  }
  return parts;
}

export default defineModelBuilder('windmill', (recipe, lod, rand): THREE.BufferGeometry => partsGeometry(windmillParts((recipe.height || WINDMILL_HEIGHT) / WINDMILL_HEIGHT), lod, 'windmill', rand));
