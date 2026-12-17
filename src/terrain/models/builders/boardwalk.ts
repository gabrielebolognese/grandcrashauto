import type * as THREE from 'three';
import type { ModelPart } from '../../biomes/types';
import { defineModelBuilder, partsGeometry } from '../parts';

/**
 * B10 · `builder: 'boardwalk'`: a sagging bayou boardwalk / jetty section, 12 m long (along +Z from the base), 2.6 m
 * wide, deck 1.25 m up on posts driven into the mud: loose planks with gaps (a few missing, one tilted), stringers,
 * a rope rail on one side, a mooring cleat. The live village lays the same planks as separate breakable bodies
 * (src/features/biome-swamp/village.ts); the scatter jetties use this static model. ~300 triangles.
 */
export const WALK = {
  plank: 0x8a7a62,
  plankDark: 0x76684f,
  plankLight: 0x9c8b70,
  post: 0x5e5142,
  rope: 0xb8a882,
};

/** Deck height of a walk segment (m above the base) and plank pitch along it. */
export const WALK_DECK = 1.25;
export const WALK_PITCH = 0.42;

/** Sag of the deck at u = 0..1 along a segment (m, ≤ 0): an old walk dips in the middle. */
export function walkSag(u: number, depth = 0.12): number {
  return -depth * Math.sin(Math.PI * u);
}

export function boardwalkParts(L = 12, W = 2.6): ModelPart[] {
  const P: ModelPart[] = [];
  const n = Math.round(L / WALK_PITCH);
  for (let i = 0; i < n; i++) {
    if (i % 11 === 7) continue; // a missing plank
    const z = (i + 0.5) * WALK_PITCH;
    const y = WALK_DECK + walkSag(z / L);
    const tilt = i % 13 === 4 ? 0.18 : 0;
    P.push({ prim: 'box', size: [W, 0.07, WALK_PITCH - 0.06], at: [0, y, z], rot: [tilt, 0, (i % 3 - 1) * 0.02], color: i % 3 === 0 ? WALK.plankDark : i % 3 === 1 ? WALK.plank : WALK.plankLight, minor: i % 2 === 1 });
  }
  // stringers under the planks
  for (const x of [-W / 2 + 0.25, W / 2 - 0.25]) P.push({ prim: 'box', size: [0.14, 0.16, L], at: [x, WALK_DECK - 0.12 - 0.06, L / 2], color: WALK.post });
  // posts every 3 m (into the mud)
  for (let z = 0.3; z <= L; z += 3) {
    for (const x of [-W / 2 + 0.15, W / 2 - 0.15]) P.push({ prim: 'cyl', size: [0.1, 0.12, WALK_DECK + 1.4], at: [x, -1.4, z], color: WALK.post, seg: 4 });
  }
  // a rope rail on the left (+X) side on short posts, a cleat at the end
  for (let z = 1.5; z <= L; z += 3) P.push({ prim: 'cyl', size: [0.05, 0.06, 1.0], at: [W / 2 - 0.12, WALK_DECK, z], color: WALK.post, seg: 3, minor: true });
  P.push({ prim: 'box', size: [0.04, 0.04, L - 2], at: [W / 2 - 0.12, WALK_DECK + 0.92, L / 2 + 0.2], color: WALK.rope, minor: true });
  P.push({ prim: 'box', size: [0.4, 0.12, 0.14], at: [-W / 2 + 0.4, WALK_DECK + 0.1, L - 0.4], color: 0x3a3a3a, minor: true });
  return P;
}

export default defineModelBuilder('boardwalk', (_recipe, lod, rand): THREE.BufferGeometry => partsGeometry(boardwalkParts(12, 2.6), lod, 'boardwalk', rand));
