import * as THREE from 'three';
import { defineModelBuilder } from '../parts';
import { Acc, lathe, lin } from '../candyGeo';

/**
 * B18 · gumdrop bush (`builder: 'gumdrop'`): a sugared dome (flat base, rounded shoulders, a soft peak) whose faces
 * sparkle with sugar crystals (a share of the faces lighter). White-ish by default: the rule's instance tints colour
 * it. Height 1 at scale 1 × the recipe height. Breaks `squash`.
 */
export default defineModelBuilder('gumdrop', (recipe, lod, rand) => {
  const H = recipe.height;
  const R = H * 0.95;
  const base = lin(recipe.parts?.[0]?.color ?? 0xfff0f6);
  const sugar = base.clone().lerp(new THREE.Color(1, 1, 1), 0.55);
  const shade = base.clone().multiplyScalar(0.86);
  const acc = new Acc();
  const seg = lod === 0 ? 14 : lod === 1 ? 9 : 6;
  const prof = lod === 2 ? [0, 0, R, 0, R * 0.9, H * 0.45, R * 0.45, H * 0.9, 0, H] : [0, 0, R, 0, R * 1.0, H * 0.18, R * 0.92, H * 0.45, R * 0.7, H * 0.72, R * 0.38, H * 0.92, 0, H];
  const pick: number[] = [];
  for (let i = 0; i < 64; i++) pick.push(rand());
  let f = 0;
  lathe(acc, prof, seg, (y01) => {
    const r = pick[f++ & 63];
    return r < 0.2 ? sugar : r < 0.32 && y01 < 0.5 ? shade : base;
  });
  return acc.geometry();
});
