import * as THREE from 'three';
import { defineModelBuilder } from '../recipe';

/**
 * B03 · `builder: 'fern'`: a low fan of arching fronds (1.1 m at scale 1): six kites, each rising from the centre and
 * drooping at the tip, both faces (≈ 48 triangles: thousands of them carpet the forest floor near the camera).
 */
const _c = new THREE.Color();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _n = new THREE.Vector3();

export function fernGeometry(H = 1.1, rand: () => number = Math.random): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  const k = H / 1.1;
  const tri = (p: number[], q: number[], r: number[], hex: number, shade: number) => {
    _a.set(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
    _b.set(r[0] - p[0], r[1] - p[1], r[2] - p[2]);
    _n.crossVectors(_a, _b).normalize();
    _c.set(hex);
    for (const v of [p, q, r]) {
      pos.push(v[0], v[1], v[2]);
      nor.push(_n.x, _n.y, _n.z);
      col.push(_c.r * shade, _c.g * shade, _c.b * shade);
    }
  };
  const N = 6;
  for (let f = 0; f < N; f++) {
    const a = (f / N) * Math.PI * 2 + (rand() - 0.5) * 0.5;
    const L = (1.0 + 0.35 * rand()) * k;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const w = 0.2 * k;
    // centre → mid (rising) → tip (drooping); the frond's half-width across (−sa, ca)
    const base = [0, 0.05 * k, 0];
    const mx = ca * L * 0.55, mz = sa * L * 0.55, my = 0.75 * k;
    const tx = ca * L, tz = sa * L, ty = 0.42 * k;
    const ml = [mx - sa * w, my, mz + ca * w];
    const mr = [mx + sa * w, my, mz - ca * w];
    const tip = [tx, ty, tz];
    const hex = f % 2 ? 0x4f8a45 : 0x5f9c50;
    const sh = 0.9 + 0.2 * rand();
    // upper faces (normals up)
    tri(base, ml, mr, hex, sh);
    tri(ml, tip, mr, hex, sh * 1.05);
    // undersides (darker)
    tri(base, mr, ml, hex, sh * 0.7);
    tri(ml, mr, tip, hex, sh * 0.72);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return g;
}

export default defineModelBuilder('fern', (recipe, _lod, rand): THREE.BufferGeometry => fernGeometry(recipe.height || 1.1, rand));
