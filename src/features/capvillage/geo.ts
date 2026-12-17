import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * B12-b · procedural geometry (vertex colours, merged). Hut parts share one origin (the hut's base centre, +Y up) so
 * walls + windows and roof + trim are drawn with the same instance matrix each.
 */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _s = new THREE.Vector3(1, 1, 1);
const _p = new THREE.Vector3();
const _c = new THREE.Color();

/** Non-indexed, no uv, transformed, painted (a vertex colour attribute). */
export function paint(g: THREE.BufferGeometry, hex: number, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1): THREE.BufferGeometry {
  const n = g.index ? g.toNonIndexed() : g;
  if (n !== g) g.dispose();
  n.deleteAttribute('uv');
  _e.set(rx, ry, rz, 'YXZ'); // Rz, then Rx, then Ry
  _q.setFromEuler(_e);
  _s.set(sx, sy, sz);
  _p.set(x, y, z);
  n.applyMatrix4(_m.compose(_p, _q, _s));
  const cnt = n.getAttribute('position').count;
  const col = new Float32Array(cnt * 3);
  _c.setHex(hex);
  for (let i = 0; i < cnt; i++) {
    col[i * 3] = _c.r;
    col[i * 3 + 1] = _c.g;
    col[i * 3 + 2] = _c.b;
  }
  n.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return n;
}

export function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts, false) ?? new THREE.BufferGeometry();
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/** Thin box from a to b (ropes, rungs, beams). */
export function beam(a: THREE.Vector3, b: THREE.Vector3, w: number, hex: number): THREE.BufferGeometry {
  const len = a.distanceTo(b);
  const g = new THREE.BoxGeometry(w, w, Math.max(0.01, len));
  const n = paint(g, hex);
  _p.subVectors(b, a).normalize();
  _q.setFromUnitVectors(new THREE.Vector3(0, 0, 1), _p);
  _s.set(1, 1, 1);
  n.applyMatrix4(_m.compose(_p.addVectors(a, b).multiplyScalar(0.5), _q, _s));
  return n;
}

export const HUT = {
  /** Wall drum radius / height (m at scale 1), the drum centre above the base, the roof centre. */
  r: 4.7,
  wallH: 4.2,
  wallY: 2.1,
  roofR: 6.3,
  roofY: 6.1,
  roofH: 4.4,
};

/** Walls: stone footing (sinks into the deck), cream drum, wood band, round door. */
export function hutWalls(): THREE.BufferGeometry {
  return merge([
    paint(new THREE.CylinderGeometry(5.05, 5.4, 4.1, 14), 0x9a8f80, 0, -1.45, 0),
    paint(new THREE.CylinderGeometry(4.55, 4.7, 3.7, 14), 0xefe3cf, 0, 2.45, 0),
    paint(new THREE.CylinderGeometry(4.72, 4.72, 0.38, 14), 0x7a5a40, 0, 4.15, 0),
    paint(new THREE.BoxGeometry(1.7, 2.3, 0.5), 0x6a4a34, 0, 1.75, 4.5),
    paint(new THREE.CylinderGeometry(0.85, 0.85, 0.5, 10, 1, false, 0, Math.PI), 0x6a4a34, 0, 2.9, 4.5, 0, Math.PI / 2, Math.PI / 2),
    paint(new THREE.BoxGeometry(2.3, 0.25, 1.2), 0x8a6a4c, 0, 0.62, 5.1),
  ]);
}

/** Windows (glow pool): four round panes + the door's fanlight. */
export function hutWindows(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (const deg of [62, 128, 205, 292]) {
    const a = (deg * Math.PI) / 180;
    parts.push(paint(new THREE.CylinderGeometry(0.58, 0.58, 0.22, 10), 0xffd890, Math.sin(a) * 4.66, 2.85, Math.cos(a) * 4.66, Math.PI / 2, a, 0));
  }
  parts.push(paint(new THREE.CylinderGeometry(0.55, 0.55, 0.2, 10, 1, false, 0, Math.PI), 0xffc070, 0, 2.95, 4.78, 0, Math.PI / 2, Math.PI / 2));
  return merge(parts);
}

/** Roof: a mushroom-cap dome (white: tinted per hut by the instance colour). */
export function hutRoof(): THREE.BufferGeometry {
  const pts = [
    [0.01, 8.55], [1.6, 8.4], [3.1, 7.85], [4.4, 6.95], [5.5, 5.7], [6.25, 4.35], [6.4, 3.9], [5.6, 3.75], [4.6, 4.05],
  ].map(([r, y]) => new THREE.Vector2(r, y));
  const g = new THREE.LatheGeometry(pts, 16);
  return paint(g, 0xffffff);
}

/** Roof trim: cream spots on the dome, a chimney with a cap, a little weather vane. */
export function hutTrim(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const spots: [number, number, number][] = [[0.3, 2.2, 0.95], [1.9, 4.2, 0.8], [3.7, 3.4, 0.7], [5.2, 2.0, 0.85], [2.6, 5.4, 0.65], [4.4, 5.0, 0.6]];
  for (const [ang, rr, sz] of spots) {
    // on the dome at radius rr: y from the profile (approx)
    const y = 8.55 - 0.085 * rr * rr + 0.05;
    parts.push(paint(new THREE.IcosahedronGeometry(sz, 0), 0xfff6ea, Math.sin(ang) * rr, y, Math.cos(ang) * rr, 0, ang, 0, 1, 0.38, 1));
  }
  parts.push(paint(new THREE.CylinderGeometry(0.42, 0.52, 2.2, 8), 0x8a7a6a, 2.2, 8.2, -1.2));
  parts.push(paint(new THREE.CylinderGeometry(0.7, 0.62, 0.3, 8), 0x5a4a3e, 2.2, 9.35, -1.2));
  parts.push(paint(new THREE.CylinderGeometry(0.06, 0.06, 1.6, 4), 0x4a3a30, 0, 9.3, 0));
  parts.push(paint(new THREE.ConeGeometry(0.28, 0.9, 4), 0xffd060, 0, 9.8, 0.3, Math.PI / 2, 0, 0));
  return merge(parts);
}

/** Cap profile (model space, scale 1, relative to the cap centre at y 222): r → y of the dome top. */
const PROF = [0, 42, 36, 39, 66, 30, 90, 15, 106, -2];
export function capTop(r: number): number {
  if (r <= 0) return PROF[1];
  for (let i = 2; i < PROF.length; i += 2) {
    if (r <= PROF[i]) {
      const r0 = PROF[i - 2], y0 = PROF[i - 1], r1 = PROF[i], y1 = PROF[i + 1];
      return y0 + ((y1 - y0) * (r - r0)) / (r1 - r0);
    }
  }
  return PROF[PROF.length - 1];
}
export const CAP_CX = 8;
export const CAP_Y = 222;
export const CAP_R = 106;

/**
 * The village deck: wooden rings following the dome (world metres, origin = the dome top at the cap centre), out to
 * `R` m; `scale` = the parasol's. Returns the visual (vc) and the collider soup (positions / indices, same frame).
 */
export function deck(R: number, scale: number, lift: number): { geo: THREE.BufferGeometry; pos: Float32Array; idx: Uint32Array } {
  const RINGS = 9;
  const SEG = 28;
  const top = capTop(0) * scale;
  const ys: number[] = [];
  const rs: number[] = [];
  for (let i = 0; i <= RINGS; i++) {
    const r = (R * i) / RINGS;
    rs.push(r);
    ys.push(capTop(r / scale) * scale - top + lift);
  }
  // collider: shared vertices
  const pos = new Float32Array((1 + RINGS * SEG) * 3);
  pos[0] = 0;
  pos[1] = ys[0];
  pos[2] = 0;
  for (let i = 1; i <= RINGS; i++) {
    for (let k = 0; k < SEG; k++) {
      const a = (k / SEG) * Math.PI * 2;
      const o = (1 + (i - 1) * SEG + k) * 3;
      pos[o] = Math.cos(a) * rs[i];
      pos[o + 1] = ys[i];
      pos[o + 2] = Math.sin(a) * rs[i];
    }
  }
  const idx: number[] = [];
  for (let k = 0; k < SEG; k++) idx.push(0, 1 + ((k + 1) % SEG), 1 + k);
  for (let i = 1; i < RINGS; i++) {
    const a0 = 1 + (i - 1) * SEG, a1 = 1 + i * SEG;
    for (let k = 0; k < SEG; k++) {
      const k1 = (k + 1) % SEG;
      idx.push(a0 + k, a0 + k1, a1 + k1, a0 + k, a1 + k1, a1 + k);
    }
  }
  // visual: the same rings, alternate plank tones, a thick rim + a post-and-rope fence
  const vpos: number[] = [];
  const vcol: number[] = [];
  const tones = [0xb08860, 0x9a7450, 0xa67e58];
  for (let t = 0; t < idx.length; t += 3) {
    const ring = Math.max(...[idx[t], idx[t + 1], idx[t + 2]].map((v) => (v === 0 ? 0 : Math.floor((v - 1) / SEG) + 1)));
    const seg = Math.floor(((idx[t + 1] === 0 ? idx[t + 2] : idx[t + 1]) - 1) % SEG);
    _c.setHex(tones[(ring + (seg % 2)) % 3]);
    for (let j = 0; j < 3; j++) {
      const v = idx[t + j] * 3;
      vpos.push(pos[v], pos[v + 1], pos[v + 2]);
      vcol.push(_c.r, _c.g, _c.b);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(vpos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(vcol, 3));
  g.computeVertexNormals();
  const parts: THREE.BufferGeometry[] = [g];
  const rimY = ys[RINGS];
  parts.push(paint(new THREE.TorusGeometry(R, 0.45, 5, 48), 0x7a5a40, 0, rimY, 0, Math.PI / 2, 0, 0));
  // a skirt down to the dome (the deck floats a little over it)
  parts.push(paint(new THREE.CylinderGeometry(R, R * 1.01, lift + 1.6, 48, 1, true), 0x7a5a40, 0, rimY - (lift + 1.6) / 2, 0));
  const posts = Math.round((Math.PI * 2 * R) / 5);
  for (let k = 0; k < posts; k++) {
    const a = (k / posts) * Math.PI * 2;
    parts.push(paint(new THREE.BoxGeometry(0.3, 1.5, 0.3), 0x6a4a34, Math.cos(a) * R, rimY + 0.75, Math.sin(a) * R));
  }
  parts.push(paint(new THREE.TorusGeometry(R, 0.07, 3, 64), 0xd8c8a0, 0, rimY + 1.35, 0, Math.PI / 2, 0, 0));
  return { geo: merge(parts), pos, idx: new Uint32Array(idx) };
}
