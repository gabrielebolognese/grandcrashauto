import * as THREE from 'three';
import { defineModelBuilder } from '../parts';
import { Acc, LOLLY, lin, swirlDisc, tube } from '../candyGeo';

/**
 * B18 · lollipop tree (`builder: 'lollipop'`): a cream stick and a swirled candy disc (2–4 spiral arms in the recipe's
 * first two part colours, a rounded striped rim) with a ribbon bow at the neck. Disc faces ±Z (instance yaw turns it).
 * Breaks `pop`: the live module (src/features/biome-candy) detaches the disc and rolls it away as a wheel.
 */
export default defineModelBuilder('lollipop', (recipe, lod, rand) => {
  const a = recipe.parts?.[0]?.color ?? 0xff6fae;
  const b = recipe.parts?.[1]?.color ?? 0xfffafa;
  const stick = lin(recipe.parts?.[2]?.color ?? 0xfff4fa);
  const bow = lin(recipe.parts?.[3]?.color ?? 0x9ee8c8);
  const acc = new Acc();
  const sides = lod === 0 ? 6 : lod === 1 ? 5 : 4;
  tube(acc, new THREE.Vector3(0, -0.3, 0), LOLLY.stickR, new THREE.Vector3(0, LOLLY.discY, 0), LOLLY.stickR * 0.9, sides, stick);
  const arms = 2 + Math.floor(rand() * 3);
  const seg = lod === 0 ? 24 : lod === 1 ? 14 : 8;
  const rings = lod === 0 ? 5 : lod === 1 ? 3 : 2;
  acc.g = 0.45; // the disc glows softly at night (glow material)
  swirlDisc(acc, 0, LOLLY.discY, 0, LOLLY.discR, LOLLY.discT, seg, rings, a, b, arms);
  acc.g = 0;
  if (lod === 0) {
    // the ribbon bow just under the disc: two flat loops + a knot
    const y = LOLLY.discY - LOLLY.discR - 0.05;
    tube(acc, new THREE.Vector3(0, y, 0), 0.1, new THREE.Vector3(0.55, y + 0.25, 0.05), 0.28, 4, bow, true);
    tube(acc, new THREE.Vector3(0, y, 0), 0.1, new THREE.Vector3(-0.55, y + 0.25, -0.05), 0.28, 4, bow, true);
    tube(acc, new THREE.Vector3(0, y - 0.12, 0), 0.16, new THREE.Vector3(0, y + 0.12, 0), 0.16, 5, bow, true);
  }
  return acc.geometry();
});
