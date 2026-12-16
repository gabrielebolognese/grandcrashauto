import * as THREE from 'three';
import { defineModelBuilder } from '../parts';
import { Acc, ball, box, lathe, lin } from '../candyGeo';

/**
 * B18 · gumball machine (`builder: 'gumballGlobe'`): the village-sized cousin of the Gumball Globe landmark. A red
 * stand (part 0) with a coin box and a crank, a globe packed with bright gumballs (shell of balls: it reads full
 * from every side; one speckled ball on the far LOD) and a red cap. Height = the recipe height (≈ 4 m at scale 1).
 */
const BALLS = [0xff4a5a, 0xffe88a, 0x9ee8c8, 0x9fd8ff, 0xc8b0f0, 0xffa0b8, 0xff8a3a, 0x7ad87a, 0xfffafa, 0xe870c8];

export default defineModelBuilder('gumballGlobe', (recipe, lod, rand) => {
  const k = recipe.height / 4;
  const red = lin(recipe.parts?.[0]?.color ?? 0xff3a4a);
  const redDark = red.clone().multiplyScalar(0.75);
  const metal = lin(0xe8e4f0);
  const acc = new Acc();
  const seg = lod === 0 ? 16 : lod === 1 ? 10 : 6;
  lathe(acc, [1.05 * k, 0, 1.0 * k, 0.25 * k, 0.7 * k, 0.5 * k, 0.62 * k, 1.5 * k, 0.8 * k, 1.75 * k, 0.75 * k, 1.85 * k], seg, (y01) => (y01 > 0.85 || y01 < 0.12 ? redDark : red));
  box(acc, 0, 1.05 * k, 0.66 * k, 0.5 * k, 0.45 * k, 0.12 * k, metal);
  if (lod < 2) box(acc, 0.32 * k, 1.05 * k, 0.78 * k, 0.08 * k, 0.08 * k, 0.3 * k, metal);
  const gy = 2.7 * k;
  const gr = 1.0 * k;
  const cols = BALLS.map((h) => lin(h));
  if (lod === 2) {
    ball(acc, 0, gy, 0, gr, cols[Math.floor(rand() * cols.length)]);
  } else {
    // a fibonacci shell of balls just inside the glass radius
    const n = lod === 0 ? 70 : 30;
    const br = gr * (lod === 0 ? 0.26 : 0.36);
    for (let i = 0; i < n; i++) {
      const y = 1 - (2 * (i + 0.5)) / n;
      const r = Math.sqrt(1 - y * y);
      const a = i * 2.39996;
      ball(acc, Math.cos(a) * r * (gr - br), gy + y * (gr - br), Math.sin(a) * r * (gr - br), br, cols[Math.floor(rand() * cols.length)]);
    }
  }
  lathe(acc, [0.55 * k, gy + gr * 0.86, 0.5 * k, gy + gr * 1.05, 0.3 * k, gy + gr * 1.18, 0, gy + gr * 1.22], seg, () => red);
  return acc.geometry();
});
