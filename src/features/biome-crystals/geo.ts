import * as THREE from 'three';
import type { PrismSoup } from '../../terrain/models/crystalPrism';

/**
 * B13-b · tiny triangle-soup builders for the crystal structures (bridge, mine, observatory): flat-shaded, vertex
 * colours (sRGB hex → linear), every primitive through a Matrix4. Output = `PrismSoup` → `soupGeometry` (crystalPrism).
 * Build-time only (allocations are fine here).
 */

const _a = new THREE.Vector3();
const _c = new THREE.Color();

function tri(o: PrismSoup, m: THREE.Matrix4, k: number, ...p: number[]): void {
  for (let i = 0; i < 9; i += 3) {
    _a.set(p[i], p[i + 1], p[i + 2]).applyMatrix4(m);
    o.pos.push(_a.x, _a.y, _a.z);
    o.col.push(_c.r * k, _c.g * k, _c.b * k);
  }
}

/** An oriented box (half extents) through `m`; the top a touch brighter, the sides shaded. */
export function pushBox(o: PrismSoup, m: THREE.Matrix4, hx: number, hy: number, hz: number, color: number, top = color): void {
  const x0 = -hx, x1 = hx, y0 = -hy, y1 = hy, z0 = -hz, z1 = hz;
  _c.set(top);
  tri(o, m, 1.05, x0, y1, z0, x0, y1, z1, x1, y1, z1);
  tri(o, m, 1.05, x0, y1, z0, x1, y1, z1, x1, y1, z0);
  _c.set(color);
  tri(o, m, 0.6, x0, y0, z0, x1, y0, z1, x0, y0, z1);
  tri(o, m, 0.6, x0, y0, z0, x1, y0, z0, x1, y0, z1);
  tri(o, m, 0.9, x0, y0, z1, x1, y0, z1, x1, y1, z1);
  tri(o, m, 0.9, x0, y0, z1, x1, y1, z1, x0, y1, z1);
  tri(o, m, 0.8, x1, y0, z0, x0, y0, z0, x0, y1, z0);
  tri(o, m, 0.8, x1, y0, z0, x0, y1, z0, x1, y1, z0);
  tri(o, m, 0.85, x1, y0, z1, x1, y0, z0, x1, y1, z0);
  tri(o, m, 0.85, x1, y0, z1, x1, y1, z0, x1, y1, z1);
  tri(o, m, 0.75, x0, y0, z0, x0, y0, z1, x0, y1, z1);
  tri(o, m, 0.75, x0, y0, z0, x0, y1, z1, x0, y1, z0);
}

/** A capped cylinder / cone frustum along +Y from y = 0 to h (radii r0 → r1), `seg` sides. */
export function pushCyl(o: PrismSoup, m: THREE.Matrix4, r0: number, r1: number, h: number, seg: number, color: number, cap = true): void {
  _c.set(color);
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * Math.PI * 2;
    const a1 = ((i + 1) / seg) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    const k = 0.72 + 0.28 * Math.cos(a0 - 0.8);
    tri(o, m, k, r0 * s0, 0, r0 * c0, r0 * s1, 0, r0 * c1, r1 * s1, h, r1 * c1);
    tri(o, m, k, r0 * s0, 0, r0 * c0, r1 * s1, h, r1 * c1, r1 * s0, h, r1 * c0);
    if (cap && r1 > 0) tri(o, m, 1.05, 0, h, 0, r1 * s0, h, r1 * c0, r1 * s1, h, r1 * c1);
  }
}

/** A hemisphere dome (radius r, base at y = 0), `seg` around × `rings` up; an open slit of `slit` rad around +Z. */
export function pushDome(o: PrismSoup, m: THREE.Matrix4, r: number, seg: number, rings: number, color: number, slit = 0): void {
  _c.set(color);
  for (let j = 0; j < rings; j++) {
    const p0 = (j / rings) * (Math.PI / 2);
    const p1 = ((j + 1) / rings) * (Math.PI / 2);
    const y0 = Math.sin(p0) * r, y1 = Math.sin(p1) * r;
    const q0 = Math.cos(p0) * r, q1 = Math.cos(p1) * r;
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2;
      const a1 = ((i + 1) / seg) * Math.PI * 2;
      const am = (a0 + a1) / 2;
      if (slit > 0 && Math.abs(Math.atan2(Math.sin(am), Math.cos(am))) < slit / 2) continue;
      const k = 0.78 + 0.22 * Math.cos(am - 0.8) * (1 - j / rings) + 0.12 * (j / rings);
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      tri(o, m, k, q0 * s0, y0, q0 * c0, q0 * s1, y0, q0 * c1, q1 * s1, y1, q1 * c1);
      tri(o, m, k, q0 * s0, y0, q0 * c0, q1 * s1, y1, q1 * c1, q1 * s0, y1, q1 * c0);
    }
  }
}

/** Matrix helper: translate (x, y, z), yaw about Y, pitch about Z (rad), roll about X. */
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
export function mat(out: THREE.Matrix4, x: number, y: number, z: number, yaw = 0, pitchZ = 0, rollX = 0): THREE.Matrix4 {
  _e.set(rollX, yaw, pitchZ, 'YZX');
  return out.compose(_p.set(x, y, z), _q.setFromEuler(_e), _s);
}

/** A matrix whose +Y runs from a to b (cylinders / beams between two points). */
const _up = new THREE.Vector3(0, 1, 0);
const _d = new THREE.Vector3();
export function between(out: THREE.Matrix4, ax: number, ay: number, az: number, bx: number, by: number, bz: number): { m: THREE.Matrix4; len: number } {
  _d.set(bx - ax, by - ay, bz - az);
  const len = _d.length();
  _q.setFromUnitVectors(_up, len > 1e-6 ? _d.multiplyScalar(1 / len) : _up);
  out.compose(_p.set(ax, ay, az), _q, _s);
  return { m: out, len };
}
