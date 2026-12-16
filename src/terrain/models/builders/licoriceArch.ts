import * as THREE from 'three';
import { defineModelBuilder } from '../parts';
import { Acc, ball, lin, tube } from '../candyGeo';

/**
 * B18 · licorice arch (`builder: 'licoriceArch'`): three licorice strands twisted round each other into a tall arch
 * (span ≈ 1.4 × the height), red with a darker groove strand (part 0 / part 1 colours), standing on two sugar-crystal
 * feet. Height = the recipe height. Fly or drive through it; it shatters into candy chips.
 */
export default defineModelBuilder('licoriceArch', (recipe, lod, rand) => {
  const H = recipe.height;
  const S = H * 1.4;
  const a = lin(recipe.parts?.[0]?.color ?? 0xe02838);
  const b = lin(recipe.parts?.[1]?.color ?? 0x8a1020);
  const foot = lin(recipe.parts?.[2]?.color ?? 0xfff4fa);
  const acc = new Acc();
  const N = lod === 0 ? 36 : lod === 1 ? 18 : 10;
  const sides = lod === 0 ? 6 : lod === 1 ? 5 : 4;
  const strands = lod === 2 ? 2 : 3;
  const rs = H * 0.045;
  const tw = H * 0.05;
  const turns = 7 + Math.floor(rand() * 3);
  // centreline: a tall parabola-ish arch in the XY plane (feet at x = ±S/2)
  const C = (t: number, out: THREE.Vector3) => {
    const x = (t - 0.5) * S;
    const u = (2 * t - 1);
    return out.set(x, H * (1 - Math.pow(Math.abs(u), 2.4)) * 0.94, 0);
  };
  const c0 = new THREE.Vector3();
  const c1 = new THREE.Vector3();
  const tg = new THREE.Vector3();
  const nrm = new THREE.Vector3();
  const z = new THREE.Vector3(0, 0, 1);
  const p0 = new THREE.Vector3();
  const p1 = new THREE.Vector3();
  const off = (t: number, k: number, out: THREE.Vector3) => {
    C(t, c0);
    C(Math.min(1, t + 0.01), c1);
    tg.subVectors(c1, c0).normalize();
    if (t >= 0.99) {
      C(t - 0.01, c1);
      tg.subVectors(c0, c1).normalize();
    }
    nrm.crossVectors(tg, z).normalize();
    const ang = t * turns * Math.PI * 2 + (k / strands) * Math.PI * 2;
    return out.copy(c0).addScaledVector(nrm, Math.cos(ang) * tw).addScaledVector(z, Math.sin(ang) * tw);
  };
  for (let k = 0; k < strands; k++) {
    const col = k === strands - 1 ? b : a;
    for (let i = 0; i < N; i++) {
      off(i / N, k, p0);
      off((i + 1) / N, k, p1);
      tube(acc, p0.clone(), rs, p1.clone(), rs, sides, col);
    }
  }
  // sugar-crystal feet
  ball(acc, -S / 2, H * 0.02, 0, H * 0.1, foot, lod === 0 ? 1 : 0);
  ball(acc, S / 2, H * 0.02, 0, H * 0.1, foot, lod === 0 ? 1 : 0);
  return acc.geometry();
});
