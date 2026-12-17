import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * T8-N02 · the four parade floats: a flatbed truck (cab at +Z, bed 10 × 3.5 m) carrying a papier-mâché volcano, a
 * giant cake, a pirate ship with a confetti cannon, or a giant record player. One merged vertex-colour geometry per
 * kind (+ one emissive lantern-string geometry), origin on the road at the bed's centre. Cached per session.
 */
export type FloatId = 'volcano' | 'cake' | 'pirate' | 'record';
export const FLOAT_IDS: readonly FloatId[] = ['volcano', 'cake', 'pirate', 'record'];
export const FLOAT_NAMES: Record<FloatId, string> = { volcano: 'the volcano float', cake: 'the cake float', pirate: 'the pirate ship float', record: 'the record player float' };
/** Bed top height, the gag's point (crater / cake top / cannon muzzle / record centre) in the float frame. */
export const BED_Y = 1.35;
export const GAG: Record<FloatId, [number, number, number]> = {
  volcano: [0, BED_Y + 5.2, -0.5],
  cake: [0, BED_Y + 4.6, -0.5],
  pirate: [1.9, BED_Y + 2.2, 0.5],
  record: [0, BED_Y + 1.3, -0.8],
};

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _c = new THREE.Color();
const _e = new THREE.Euler();

class Builder {
  parts: THREE.BufferGeometry[] = [];
  add(g: THREE.BufferGeometry, col: number, x: number, y: number, z: number, sx = 1, sy = 1, sz = 1, rx = 0, ry = 0, rz = 0): this {
    _q.setFromEuler(_e.set(rx, ry, rz));
    _m.compose(_p.set(x, y, z), _q, _s.set(sx, sy, sz));
    const geo = (g.index ? g.toNonIndexed() : g.clone()).applyMatrix4(_m);
    geo.deleteAttribute('uv');
    const n = geo.getAttribute('position').count;
    const c = new Float32Array(n * 3);
    _c.setHex(col).convertSRGBToLinear();
    for (let i = 0; i < n; i++) {
      c[i * 3] = _c.r;
      c[i * 3 + 1] = _c.g;
      c[i * 3 + 2] = _c.b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(c, 3));
    this.parts.push(geo);
    return this;
  }
  build(): THREE.BufferGeometry {
    const g = mergeGeometries(this.parts, false)!;
    for (const p of this.parts) p.dispose();
    g.computeBoundingSphere();
    return g;
  }
}

const BOX = new THREE.BoxGeometry(1, 1, 1);
const CYL = new THREE.CylinderGeometry(1, 1, 1, 18);
const CYL8 = new THREE.CylinderGeometry(1, 1, 1, 8);
const CONE = new THREE.ConeGeometry(1, 1, 18);
const BALL = new THREE.SphereGeometry(1, 12, 8);

function truck(b: Builder, skirt: number, trim: number): void {
  // bed + skirt
  b.add(BOX, 0x4a4d57, 0, 0.95, -0.5, 3.5, 0.5, 10);
  b.add(BOX, skirt, 0, 0.65, -0.5, 3.6, 0.9, 10.1);
  for (let i = 0; i < 9; i++) b.add(BOX, i % 2 ? trim : 0xfff4e0, i % 2 ? 1.82 : -1.82, 0.65, -5 + i * 1.12, 0.06, 0.8, 0.9);
  // cab
  b.add(BOX, trim, 0, 1.7, 5.6, 2.5, 2.4, 2.2);
  b.add(BOX, 0x9fd4e6, 0, 2.3, 6.72, 2.1, 0.9, 0.05);
  // wheels
  for (const z of [5.4, -2.2, -4.2]) for (const x of [-1.45, 1.45]) b.add(CYL8, 0x222228, x, 0.45, z, 0.45, 0.35, 0.45, 0, 0, Math.PI / 2);
}

function lanterns(b: Builder, n: number, y: number, hw: number, hl: number): void {
  const cols = [0xffe39a, 0xff9ec7, 0x9ee0c8, 0xffb38a, 0xb8a6e8];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const z = -hl + t * hl * 2;
    const sag = Math.sin(t * Math.PI * 4) * 0.15;
    b.add(BALL, cols[i % cols.length], hw, y - Math.abs(sag), z - 0.5, 0.22, 0.28, 0.22);
    b.add(BALL, cols[(i + 2) % cols.length], -hw, y - Math.abs(sag), z - 0.5, 0.22, 0.28, 0.22);
  }
}

const cache = new Map<string, { body: THREE.BufferGeometry; lamps: THREE.BufferGeometry }>();

export function floatGeometry(id: FloatId): { body: THREE.BufferGeometry; lamps: THREE.BufferGeometry } {
  const hit = cache.get(id);
  if (hit) return hit;
  const b = new Builder();
  const L = new Builder();
  const Y = BED_Y;
  switch (id) {
    case 'volcano':
      truck(b, 0xff7a6b, 0xffb38a);
      b.add(CONE, 0x9a6a4a, 0, Y + 2.6, -0.5, 3.3, 5.2, 3.3);
      b.add(CONE, 0x7a4f38, 0.4, Y + 1.4, -2.2, 1.6, 2.8, 1.6);
      b.add(CYL, 0xff5fa2, 0, Y + 5.0, -0.5, 0.95, 0.35, 0.95);
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2;
        b.add(BOX, 0xff5fa2, Math.sin(a) * 1.3, Y + 3.9, -0.5 + Math.cos(a) * 1.3, 0.3, 1.8, 0.3, Math.cos(a) * 0.5, 0, -Math.sin(a) * 0.5);
      }
      b.add(BALL, 0x4f9a5a, -1.2, Y + 0.6, 3.2, 0.9, 0.7, 0.9).add(BALL, 0x4f9a5a, 1.3, Y + 0.5, -4.4, 0.8, 0.6, 0.8);
      lanterns(L, 10, Y + 0.9, 1.85, 4.8);
      break;
    case 'cake':
      truck(b, 0xff9ec7, 0xfff4e0);
      b.add(CYL, 0xfff4e0, 0, Y + 0.75, -0.5, 3, 1.5, 3);
      b.add(CYL, 0xff9ec7, 0, Y + 2.2, -0.5, 2.3, 1.4, 2.3);
      b.add(CYL, 0x9ee0c8, 0, Y + 3.5, -0.5, 1.6, 1.2, 1.6);
      for (let i = 0; i < 14; i++) {
        const a = (i / 14) * Math.PI * 2;
        b.add(BALL, 0xffffff, Math.sin(a) * 3, Y + 1.5, -0.5 + Math.cos(a) * 3, 0.32, 0.25, 0.32);
      }
      b.add(BALL, 0xd9433b, 0, Y + 4.4, -0.5, 0.45, 0.45, 0.45);
      for (let i = 0; i < 5; i++) b.add(CYL8, 0xffe39a, -1 + i * 0.5, Y + 4.4, -0.2, 0.07, 0.7, 0.07);
      lanterns(L, 10, Y + 0.9, 1.85, 4.8);
      break;
    case 'pirate':
      truck(b, 0x5cc8d6, 0x146c94);
      b.add(BOX, 0x7a4f38, 0, Y + 0.9, -0.5, 3.1, 1.8, 8.6);
      b.add(CONE, 0x7a4f38, 0, Y + 0.9, 4.2, 1.55, 1.8, 1.0, Math.PI / 2, 0, 0);
      b.add(BOX, 0xe8b84a, 0, Y + 1.85, -0.5, 3.2, 0.12, 8.7);
      b.add(CYL8, 0x5e3f2a, 0, Y + 4.6, -0.5, 0.18, 7.5, 0.18);
      b.add(BOX, 0xfff4e0, 0, Y + 5.1, -0.3, 0.12, 3.8, 3.4, 0, 0, 0);
      b.add(BOX, 0x2a2a40, 0, Y + 8.5, -0.5, 0.05, 0.8, 1.2);
      b.add(BOX, 0xfff4e0, 0, Y + 8.5, -0.25, 0.06, 0.25, 0.25);
      b.add(CYL, 0x3d3f45, 1.6, Y + 2.2, 0.5, 0.35, 1.6, 0.35, 0, 0, Math.PI / 2);
      b.add(BOX, 0x5e3f2a, 1.2, Y + 1.95, 0.5, 0.6, 0.4, 0.8);
      lanterns(L, 10, Y + 2.2, 1.65, 4.4);
      break;
    case 'record':
      truck(b, 0xb8a6e8, 0x8f7ad8);
      b.add(BOX, 0xb8a6e8, 0, Y + 0.5, -0.8, 3.3, 1.0, 6.4);
      b.add(BOX, 0xe8b84a, 0, Y + 1.02, -0.8, 3.4, 0.06, 6.5);
      b.add(CYL, 0xd9d2c5, 0, Y + 1.1, -0.8, 2.25, 0.12, 2.25);
      b.add(CYL8, 0xd9d2c5, 1.4, Y + 1.6, -3.6, 0.15, 1.0, 0.15);
      b.add(BOX, 0xd9d2c5, 1.0, Y + 2.05, -2.4, 0.12, 0.12, 2.6, 0, 0.35, 0);
      b.add(CONE, 0xe8b84a, -1.2, Y + 2.2, 2.4, 0.9, 2.2, 0.9, -0.5, 0, 0);
      lanterns(L, 10, Y + 1.4, 1.85, 4.8);
      break;
  }
  const out = { body: b.build(), lamps: L.build() };
  cache.set(id, out);
  return out;
}

/** The record (4 m Ø, rolls away as a wheel): a disc along +Y, label in the middle. */
let recordGeo: THREE.BufferGeometry | null = null;
export function recordGeometry(): THREE.BufferGeometry {
  if (recordGeo) return recordGeo;
  const b = new Builder();
  b.add(CYL, 0x1c1c22, 0, 0, 0, 2, 0.12, 2);
  b.add(CYL, 0xff7a6b, 0, 0.005, 0, 0.7, 0.125, 0.7);
  for (let i = 1; i < 5; i++) b.add(CYL, 0x2f3038, 0, 0.002, 0, 0.8 + i * 0.28, 0.122, 0.8 + i * 0.28);
  recordGeo = b.build();
  return recordGeo;
}

/** Street furniture: one confetti cannon (barrel + base) and one barrier (sawhorse), merged later per parade. */
export function cannonParts(b2: { add: (g: THREE.BufferGeometry) => void }, x: number, y: number, z: number, yaw: number): void {
  const b = new Builder();
  b.add(CYL8, 0x3d3f45, 0, 0.5, 0, 0.6, 1, 0.6);
  b.add(CYL, 0xff7a6b, 0, 1.6, 0.4, 0.45, 2.2, 0.45, 0.5, 0, 0);
  b.add(CYL, 0xffe39a, 0, 2.5, 0.9, 0.5, 0.2, 0.5, 0.5, 0, 0);
  const g = b.build();
  g.applyMatrix4(_m.makeRotationY(yaw).setPosition(x, y, z));
  b2.add(g);
}

export function barrierParts(b2: { add: (g: THREE.BufferGeometry) => void }, x: number, y: number, z: number, yaw: number, w: number): void {
  const b = new Builder();
  const n = Math.max(1, Math.round(w / 0.8));
  for (let i = 0; i < n; i++) b.add(BOX, i % 2 ? 0xffffff : 0xff5a5a, -w / 2 + (i + 0.5) * (w / n), 1.0, 0, w / n, 0.3, 0.12);
  b.add(BOX, 0x3d3f45, -w / 2 + 0.1, 0.5, 0, 0.12, 1.0, 0.8).add(BOX, 0x3d3f45, w / 2 - 0.1, 0.5, 0, 0.12, 1.0, 0.8);
  const g = b.build();
  g.applyMatrix4(_m.makeRotationY(yaw).setPosition(x, y, z));
  b2.add(g);
}

/** Merge pre-placed street pieces into one geometry (non-indexed, vertex colours). */
export function mergeStreet(parts: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  if (!parts.length) return null;
  const g = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (!g) return null;
  g.computeBoundingSphere();
  return g;
}
