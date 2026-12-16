import * as THREE from 'three';
import { bezierPath, GeoBuf, lin, tube, vertebra } from '../boneGeo';
import { defineModelBuilder } from '../parts';

/**
 * B17 · a whole small beast lying in the ash (`builder: 'skeleton'`): a curled spine, a rib cage on its side, four leg
 * bones and a long skull tube, ~`recipe.height` tall where the ribs stand. parts[0] bone, parts[1] shade, parts[2]
 * old bone (legs).
 */
export default defineModelBuilder('skeleton', (recipe, lod, rand) => {
  const buf = new GeoBuf();
  const H = recipe.height;
  const L = H * 3.2;
  const cb = lin(recipe.parts?.[0]?.color ?? 0xe8dcc4, new THREE.Color());
  const co = lin(recipe.parts?.[2]?.color ?? 0xa8987a, new THREE.Color());
  const sides = lod === 0 ? 6 : lod === 1 ? 4 : 3;
  const n = lod === 0 ? 14 : lod === 1 ? 8 : 0;
  const curl = 0.6 + rand() * 0.5;
  const spine = (t: number) => new THREE.Vector3(-L / 2 + t * L, H * 0.12, Math.sin(t * Math.PI * curl) * L * 0.18);
  const tmp = new GeoBuf();
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    tmp.pos.length = tmp.nrm.length = tmp.col.length = tmp.idx.length = 0;
    vertebra(tmp, 0, recipe.parts?.[0]?.color ?? 0xe8dcc4, recipe.parts?.[1]?.color ?? 0xc8b89a);
    const s = H * (0.05 + 0.04 * Math.sin(t * Math.PI));
    const c = spine(t);
    const base = buf.count;
    for (let v = 0; v < tmp.count; v++) {
      // lying on its side: the neural spines point sideways (−Z)
      buf.pos.push(tmp.pos[v * 3] * s + c.x, tmp.pos[v * 3 + 2] * s + c.y, -tmp.pos[v * 3 + 1] * s + c.z);
      buf.nrm.push(tmp.nrm[v * 3], tmp.nrm[v * 3 + 2], -tmp.nrm[v * 3 + 1]);
      buf.col.push(tmp.col[v * 3], tmp.col[v * 3 + 1], tmp.col[v * 3 + 2]);
    }
    for (const ix of tmp.idx) buf.idx.push(base + ix);
  }
  if (n === 0) tube(buf, [spine(0), spine(0.5), spine(1)], H * 0.05, H * 0.04, 3, cb, 0, true);
  // ribs on the upper side: arcs up and over
  for (let i = 0; i < 6; i++) {
    const t = 0.3 + i * 0.07;
    const c = spine(t);
    const h = H * (0.7 + 0.3 * Math.sin((i / 5) * Math.PI));
    const p = [c.x, c.y, c.z, c.x + H * 0.05, c.y + h, c.z + H * 0.2, c.x + H * 0.08, c.y + h * 0.9, c.z + H * 0.7, c.x + H * 0.1, -H * 0.05, c.z + H * 0.75];
    tube(buf, bezierPath(p, lod === 0 ? 8 : 4), H * 0.035, H * 0.02, sides, cb, 0.25, true, i);
  }
  // legs (lying) and the skull
  for (let k = 0; k < 4; k++) {
    const c = spine(k < 2 ? 0.32 : 0.72);
    const a = new THREE.Vector3(c.x, H * 0.08, c.z + H * 0.1);
    const b = new THREE.Vector3(c.x + (rand() - 0.5) * H, H * 0.06, c.z + H * (0.9 + rand() * 0.4) * (k % 2 ? 1 : -1));
    tube(buf, [a, b], H * 0.05, H * 0.04, sides, co, 0.6, true, 10 + k);
  }
  const head = spine(1);
  tube(buf, [head, new THREE.Vector3(head.x + H * 0.8, H * 0.15, head.z + H * 0.1)], H * 0.16, H * 0.06, sides + 1, cb, 0.15, true, 20);
  return buf.toGeometry();
});
