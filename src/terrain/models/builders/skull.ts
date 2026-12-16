import * as THREE from 'three';
import { bezierPath, GeoBuf, lin, skull, tube } from '../boneGeo';
import { defineModelBuilder } from '../parts';

/**
 * B17 · a horned skull half sunk in the ash (`builder: 'skull'`): the unit skull of the bone kit (sockets, teeth) with
 * two curved horns sweeping back, tilted on its side. `recipe.height` = the top of the horns. parts[0] = bone,
 * parts[1] = horn, parts[2] = socket colour.
 */
export default defineModelBuilder('skull', (recipe, lod, rand) => {
  const buf = new GeoBuf();
  const H = recipe.height;
  const L = H * 0.9;
  skull(buf, lod === 0 ? 1 : 0, recipe.parts?.[0]?.color ?? 0xe8dcc4, recipe.parts?.[2]?.color ?? 0x2a2220);
  const g0 = buf.toGeometry();
  g0.scale(L, L * 0.6, L * 0.62);
  const ch = lin(recipe.parts?.[1]?.color ?? 0xa8987a, new THREE.Color());
  const horns = new GeoBuf();
  for (const side of [-1, 1]) {
    const p = [-L * 0.1, L * 0.2, side * L * 0.22, -L * 0.25, L * 0.62, side * L * 0.55, -L * 0.72, L * 0.95, side * L * 0.5, -L * 0.95, H * 0.98, side * L * 0.2];
    tube(horns, bezierPath(p, lod === 0 ? 8 : 4), L * 0.09, L * 0.012, lod === 0 ? 6 : 4, ch, 0.1, true, side);
  }
  const g1 = horns.toGeometry();
  const merged = new GeoBuf();
  for (const g of [g0, g1]) {
    const P = g.getAttribute('position');
    const N = g.getAttribute('normal');
    const C = g.getAttribute('color');
    const base = merged.count;
    for (let i = 0; i < P.count; i++) {
      merged.pos.push(P.getX(i), P.getY(i), P.getZ(i));
      merged.nrm.push(N.getX(i), N.getY(i), N.getZ(i));
      merged.col.push(C.getX(i), C.getY(i), C.getZ(i));
    }
    const I = g.getIndex();
    if (I) for (let i = 0; i < I.count; i++) merged.idx.push(base + I.getX(i));
    g.dispose();
  }
  const g = merged.toGeometry();
  g.rotateX((rand() - 0.5) * 0.7);
  g.rotateZ(-0.15 - rand() * 0.25);
  g.translate(0, L * 0.12, 0);
  return g;
});
