import * as THREE from 'three';
import { defineModelBuilder } from '../recipe';

/**
 * W03 example builder: a cluster of 5–7 leaning hexagonal crystal shards with pointed tips (`builder: 'shardCluster'`).
 * Colour: the recipe's first part colour (default pale cyan); the tallest shard is `recipe.height` tall. Builders get the
 * recipe, the LOD (0 full · 1 · 2 far) and a deterministic random source; return any geometry with position (+ color).
 */
export default defineModelBuilder('shardCluster', (recipe, lod, rand) => {
  const base = new THREE.Color(recipe.parts?.[0]?.color ?? 0x9fe8ff);
  const tip = base.clone().lerp(new THREE.Color(0xffffff), 0.55);
  const H = recipe.height;
  const n = lod === 2 ? 3 : lod === 1 ? 5 : 7;
  const seg = lod === 2 ? 4 : 6;
  const pos: number[] = [];
  const col: number[] = [];
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const e = new THREE.Euler();
  const push = (v: THREE.Vector3, k: THREE.Color) => {
    pos.push(v.x, v.y, v.z);
    col.push(k.r, k.g, k.b);
  };
  for (let s = 0; s < n; s++) {
    const h = H * (s === 0 ? 1 : 0.35 + 0.5 * rand());
    const r = h * (0.09 + 0.04 * rand());
    const lean = s === 0 ? 0.05 : 0.25 + 0.45 * rand();
    const yaw = rand() * Math.PI * 2;
    const off = s === 0 ? 0 : r * (1.2 + 1.6 * rand());
    e.set(lean, yaw, 0, 'YXZ');
    q.setFromEuler(e);
    m.compose(new THREE.Vector3(Math.cos(yaw) * off, -0.2, Math.sin(yaw) * off), q, new THREE.Vector3(1, 1, 1));
    const body = h * 0.78;
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2;
      const a1 = ((i + 1) / seg) * Math.PI * 2;
      const shade = 0.82 + 0.18 * Math.cos(a0 - 0.8);
      const kb = base.clone().multiplyScalar(shade);
      const kt = tip.clone().multiplyScalar(shade);
      // prism side (two triangles)
      a.set(Math.cos(a0) * r, 0, Math.sin(a0) * r).applyMatrix4(m);
      b.set(Math.cos(a1) * r, 0, Math.sin(a1) * r).applyMatrix4(m);
      c.set(Math.cos(a1) * r, body, Math.sin(a1) * r).applyMatrix4(m);
      push(a, kb), push(c, kb), push(b, kb);
      b.set(Math.cos(a0) * r, body, Math.sin(a0) * r).applyMatrix4(m);
      push(a, kb), push(b, kb), push(c, kb);
      // pointed tip
      a.set(Math.cos(a0) * r, body, Math.sin(a0) * r).applyMatrix4(m);
      b.set(Math.cos(a1) * r, body, Math.sin(a1) * r).applyMatrix4(m);
      c.set(0, h, 0).applyMatrix4(m);
      push(a, kt), push(c, kt), push(b, kt);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeVertexNormals();
  return g;
});
