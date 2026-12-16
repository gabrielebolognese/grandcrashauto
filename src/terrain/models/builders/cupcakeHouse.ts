import * as THREE from 'three';
import { defineModelBuilder } from '../parts';
import { Acc, ball, box, lathe, lin } from '../candyGeo';

/**
 * B18 · cupcake cottage (`builder: 'cupcakeHouse'`): a fluted paper-wrapper house (part 0 colour), a swirled frosting
 * roof in three soft rings (part 1), a cherry chimney, a chocolate door and two lemon windows, sprinkles on the roof
 * (near LOD). Height = the recipe height (≈ 9.6 m at scale 1). Breaks `collapse` (the live module turns it into
 * frosting dollops), else squash.
 */
export default defineModelBuilder('cupcakeHouse', (recipe, lod, rand) => {
  const H = recipe.height;
  const k = H / 9.6;
  const wrap = lin(recipe.parts?.[0]?.color ?? 0x9ee8c8);
  const wrapDark = wrap.clone().multiplyScalar(0.82);
  const frost = lin(recipe.parts?.[1]?.color ?? 0xffb8d8);
  const frostLight = frost.clone().lerp(new THREE.Color(1, 1, 1), 0.35);
  const cherry = lin(0xff3a4a);
  const door = lin(0x6a3a22);
  const win = lin(0xffe88a);
  const acc = new Acc();
  const seg = lod === 0 ? 24 : lod === 1 ? 14 : 8;
  // wrapper: fluted cup (ribs = alternate face shades)
  lathe(acc, [3.4 * k, 0, 3.6 * k, 1.8 * k, 3.9 * k, 3.6 * k], seg, (_y, a01) => (Math.floor(a01 * seg) % 2 ? wrapDark : wrap), 0, 0, 0, lod === 2 ? 0 : 0.03, seg / 2);
  // frosting roof: three swirled rings, smaller and smaller, a soft peak
  const roof = [3.9, 3.6, 4.25, 3.6, 4.45, 4.0, 4.1, 4.7, 3.3, 5.0, 3.6, 5.5, 3.0, 6.1, 2.2, 6.3, 2.5, 6.8, 1.9, 7.4, 1.0, 7.7, 1.15, 8.1, 0.5, 8.6, 0, 8.8].map((v) => v * k);
  lathe(acc, lod === 2 ? [3.9 * k, 3.6 * k, 4.25 * k, 3.6 * k, 4.2 * k, 4.8 * k, 2.6 * k, 6.4 * k, 1.1 * k, 7.9 * k, 0, 8.8 * k] : roof, seg, (y01, a01) => ((Math.floor(y01 * 9) + Math.floor(a01 * 6)) % 3 === 0 ? frostLight : frost));
  ball(acc, 0.15 * k, 9.15 * k, 0, 0.55 * k, cherry, lod === 0 ? 1 : 0);
  // door + windows on the +Z face
  box(acc, 0, 1.15 * k, 3.75 * k, 1.25 * k, 2.3 * k, 0.35 * k, door);
  if (lod < 2) {
    box(acc, -2.2 * k, 2.2 * k, 3.15 * k, 0.9 * k, 0.9 * k, 0.3 * k, win, -0.6);
    box(acc, 2.2 * k, 2.2 * k, 3.15 * k, 0.9 * k, 0.9 * k, 0.3 * k, win, 0.6);
  }
  if (lod === 0) {
    // sprinkles on the roof
    const cols = [0xff4a5a, 0x9fd8ff, 0xffe88a, 0x9ee8c8, 0xc8b0f0, 0xfffafa].map((h) => lin(h));
    for (let i = 0; i < 26; i++) {
      const a = rand() * Math.PI * 2;
      const y = 4.4 + rand() * 3.4;
      const rr = Math.max(0.5, 4.3 - (y - 3.8) * 0.78);
      box(acc, Math.cos(a) * rr * k, y * k, Math.sin(a) * rr * k, 0.12 * k, 0.12 * k, 0.45 * k, cols[i % cols.length], a + rand());
    }
  }
  return acc.geometry();
});
