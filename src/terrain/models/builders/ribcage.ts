import * as THREE from 'three';
import { bezierPath, GeoBuf, lin, tube, vertebra } from '../boneGeo';
import { defineModelBuilder } from '../parts';

/**
 * B17 · a small rib cage breaking out of the ash (`builder: 'ribcage'`): a sunk spine of 4–6 vertebrae and 4–5 rib pairs
 * arching up out of the ground and back down, the tallest reaching `recipe.height`. Colours: parts[0] bone, parts[1]
 * shade. Far LODs keep only the ribs.
 */
export default defineModelBuilder('ribcage', (recipe, lod, rand) => {
  const buf = new GeoBuf();
  const H = recipe.height;
  const cb = lin(recipe.parts?.[0]?.color ?? 0xe8dcc4, new THREE.Color());
  const sides = lod === 0 ? 6 : lod === 1 ? 4 : 3;
  const n = 4 + Math.floor(rand() * 2);
  const len = H * 1.6;
  const tmp = new GeoBuf();
  if (lod < 2) {
    // the spine, half buried
    for (let i = 0; i < n + 1; i++) {
      tmp.pos.length = tmp.nrm.length = tmp.col.length = tmp.idx.length = 0;
      vertebra(tmp, lod === 0 ? 1 : 0, recipe.parts?.[0]?.color ?? 0xe8dcc4, recipe.parts?.[1]?.color ?? 0xc8b89a);
      const s = H * 0.09;
      const x = -len / 2 + (i / n) * len;
      const base = buf.count;
      for (let v = 0; v < tmp.count; v++) {
        buf.pos.push(tmp.pos[v * 3] * s + x, tmp.pos[v * 3 + 1] * s - s * 0.3, tmp.pos[v * 3 + 2] * s);
        buf.nrm.push(tmp.nrm[v * 3], tmp.nrm[v * 3 + 1], tmp.nrm[v * 3 + 2]);
        buf.col.push(tmp.col[v * 3], tmp.col[v * 3 + 1], tmp.col[v * 3 + 2]);
      }
      for (const ix of tmp.idx) buf.idx.push(base + ix);
    }
  }
  // the ribs: arcs out of the spine line up and over into the ground
  for (let i = 0; i < n; i++) {
    const x = -len / 2 + ((i + 0.5) / n) * len;
    const h = H * (0.55 + 0.45 * Math.sin(((i + 0.5) / n) * Math.PI)) * (0.85 + 0.25 * rand());
    for (const side of [-1, 1]) {
      if (rand() < 0.12) continue;
      const w = h * (0.55 + 0.2 * rand());
      const p = [x, 0, side * H * 0.05, x - H * 0.05, h * 1.15, side * w * 0.25, x - H * 0.1, h * 0.9, side * w * 0.95, x - H * 0.12, -H * 0.1, side * w];
      tube(buf, bezierPath(p, lod === 0 ? 9 : 5), H * 0.045, H * 0.025, sides, cb, 0.3, true, i * 2 + side);
    }
  }
  return buf.toGeometry();
});
