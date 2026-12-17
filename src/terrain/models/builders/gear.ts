import { Acc, lin } from '../candyGeo';
import { defineModelBuilder } from '../parts';

/**
 * B20 · a small cog lying in the dust (`builder: 'gear'`): a toothed brass disc with a hub and four lightening holes
 * (cut as dark recesses), `recipe.height` thick, radius ≈ 2.5 × height at scale 1. LOD 0: 16 teeth with bevelled
 * tips; LOD 1: 12 teeth; LOD 2: an octagon. The live module draws the giant mechanisms itself.
 */
export default defineModelBuilder('gear', (recipe, lod, rand) => {
  const T = recipe.height;
  const R = T * 2.5;
  const brass = lin(recipe.parts?.[0]?.color ?? 0xc8a04a);
  const dark = brass.clone().multiplyScalar(0.55);
  const side = brass.clone().multiplyScalar(0.8);
  const acc = new Acc();
  const teeth = lod === 0 ? 16 : lod === 1 ? 12 : 0;
  const pts: number[] = [];
  if (teeth) {
    const add = (Math.PI / teeth) * 0.62;
    const tip = R * (1 + add);
    const root = R * (1 - add * 1.1);
    for (let k = 0; k < teeth; k++) {
      const a0 = (k / teeth) * Math.PI * 2;
      const w = (Math.PI * 2) / teeth;
      for (const [f, r] of [
        [0, root],
        [0.18, root],
        [0.3, tip],
        [0.7, tip],
        [0.82, root],
      ] as [number, number][]) {
        const a = a0 + f * w;
        pts.push(Math.cos(a) * r, Math.sin(a) * r);
      }
    }
  } else {
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      pts.push(Math.cos(a) * R, Math.sin(a) * R);
    }
  }
  const n = pts.length / 2;
  const jit = 0.9 + rand() * 0.2;
  const top = T * jit;
  // top face (fan from the hub), the hub boss, side walls
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = pts[i * 2];
    const az = pts[i * 2 + 1];
    const bx = pts[j * 2];
    const bz = pts[j * 2 + 1];
    acc.tri(0, top, 0, bx, top, bz, ax, top, az, brass.r, brass.g, brass.b);
    acc.tri(ax, 0, az, bx, top, bz, bx, 0, bz, side.r, side.g, side.b);
    acc.tri(ax, 0, az, ax, top, az, bx, top, bz, side.r, side.g, side.b);
  }
  if (lod < 2) {
    // hub boss and four dark recesses
    const hr = R * 0.24;
    const seg = 10;
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2;
      const a1 = ((i + 1) / seg) * Math.PI * 2;
      const x0 = Math.cos(a0) * hr;
      const z0 = Math.sin(a0) * hr;
      const x1 = Math.cos(a1) * hr;
      const z1 = Math.sin(a1) * hr;
      const h = top + T * 0.35;
      acc.tri(0, h, 0, x1, h, z1, x0, h, z0, brass.r, brass.g, brass.b);
      acc.tri(x0, top, z0, x1, h, z1, x1, top, z1, side.r, side.g, side.b);
      acc.tri(x0, top, z0, x0, h, z0, x1, h, z1, side.r, side.g, side.b);
    }
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
      const cx = Math.cos(a) * R * 0.58;
      const cz = Math.sin(a) * R * 0.58;
      const r = R * 0.16;
      const y = top + 0.02;
      for (let i = 0; i < 6; i++) {
        const a0 = (i / 6) * Math.PI * 2;
        const a1 = ((i + 1) / 6) * Math.PI * 2;
        acc.tri(cx, y, cz, cx + Math.cos(a1) * r, y, cz + Math.sin(a1) * r, cx + Math.cos(a0) * r, y, cz + Math.sin(a0) * r, dark.r, dark.g, dark.b);
      }
    }
  }
  return acc.geometry();
});
