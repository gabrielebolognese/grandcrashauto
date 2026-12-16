import * as THREE from 'three';
import { defineModelBuilder } from '../parts';
import { Acc, caneStripe, lin, tube } from '../candyGeo';

/**
 * B18 · candy-cane post (`builder: 'candyCane'`): a striped shaft with a hook on top (red / white helical stripes from
 * the recipe's first two part colours). Height = the recipe height. Breaks `shatter` into striped chips.
 */
export default defineModelBuilder('candyCane', (recipe, lod) => {
  const H = recipe.height;
  const r = H * 0.045;
  const hookR = H * 0.16;
  const a = lin(recipe.parts?.[0]?.color ?? 0xff4a5a);
  const b = lin(recipe.parts?.[1]?.color ?? 0xfffafa);
  const acc = new Acc();
  const sides = lod === 0 ? 8 : lod === 1 ? 6 : 4;
  const shaftN = lod === 0 ? 10 : lod === 1 ? 5 : 2;
  const top = H - hookR;
  const turns = 0.55;
  const p0 = new THREE.Vector3();
  const p1 = new THREE.Vector3();
  let s = 0;
  const step = 1 / (shaftN + (lod === 2 ? 3 : 8));
  for (let i = 0; i < shaftN; i++) {
    p0.set(0, -0.3 + ((top + 0.3) * i) / shaftN, 0);
    p1.set(0, -0.3 + ((top + 0.3) * (i + 1)) / shaftN, 0);
    const s0 = s;
    tube(acc, p0, r, p1, r, sides, (u) => caneStripe(u, s0, turns * 4, a, b));
    s += step;
  }
  // the hook: a half circle over the top toward +X
  const hn = lod === 2 ? 3 : 8;
  for (let i = 0; i < hn; i++) {
    const t0 = (i / hn) * Math.PI;
    const t1 = ((i + 1) / hn) * Math.PI;
    p0.set(hookR - Math.cos(t0) * hookR, top + Math.sin(t0) * hookR, 0);
    p1.set(hookR - Math.cos(t1) * hookR, top + Math.sin(t1) * hookR, 0);
    const s0 = s;
    tube(acc, p0, r, p1, r, sides, (u) => caneStripe(u, s0, turns * 4, a, b), i === hn - 1);
    s += step;
  }
  return acc.geometry();
});
