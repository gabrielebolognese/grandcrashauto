/**
 * FR-0031-b · what a replay does between and on top of the recorded ticks: pure helpers for Player.ts.
 *
 *  - Between ticks: `continuous` decides whether a straight blend from this tick to the next is the thing's own motion
 *    (a pooled slot that was handed to another thing, a teleport, a camera cut are not), `blendMat` blends two world
 *    matrices (place and scale straight, rotation along the shortest arc), `mixPose` a camera, `mixSub` the subject.
 *  - On top: `projectHeat` puts the recorded hot-air sources of a tick on THIS camera's screen (the numbers the heat
 *    pass of fx/blast/HeatHaze.ts takes), so the shimmer over a blast is in every replay camera's picture.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { HEAT_N } from '../../fx/blast/HeatHaze';

const _ma = new THREE.Matrix4();
const _mb = new THREE.Matrix4();
const _pa = new THREE.Vector3();
const _pb = new THREE.Vector3();
const _sa = new THREE.Vector3();
const _sb = new THREE.Vector3();
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _v = new THREE.Vector3();

type Nums = ArrayLike<number>;
type NumsOut = { [i: number]: number };

/**
 * A thing was at p one tick ago, is at c now and at n on the next tick: is c → n its own motion? Yes when the next
 * move is the last move plus what a force could add in one tick (0.3 m, and half the last move for hard braking).
 */
export function continuous(px: number, py: number, pz: number, cx: number, cy: number, cz: number, nx: number, ny: number, nz: number): boolean {
  const dx = cx - px, dy = cy - py, dz = cz - pz;
  const ex = nx - cx - dx, ey = ny - cy - dy, ez = nz - cz - dz;
  const allow = 0.3 + 0.5 * Math.sqrt(dx * dx + dy * dy + dz * dz);
  return ex * ex + ey * ey + ez * ez <= allow * allow;
}

/** A matrix with a collapsed axis (a pooled instance hidden by a zero scale) or not a number: nothing to blend. */
export function degenerate(m: Nums, o: number): boolean {
  const a = m[o] * m[o] + m[o + 1] * m[o + 1] + m[o + 2] * m[o + 2];
  const b = m[o + 4] * m[o + 4] + m[o + 5] * m[o + 5] + m[o + 6] * m[o + 6];
  const c = m[o + 8] * m[o + 8] + m[o + 9] * m[o + 9] + m[o + 10] * m[o + 10];
  return !(a > 1e-10 && b > 1e-10 && c > 1e-10) || !Number.isFinite(a + b + c + m[o + 12] + m[o + 13] + m[o + 14]);
}

/** out = the world matrix k of the way from a to b. False = it could not be blended (out is untouched). */
export function blendMat(a: Nums, ao: number, b: Nums, bo: number, k: number, out: NumsOut, oo: number): boolean {
  let same = true;
  for (let i = 0; i < 12; i++) if (a[ao + i] !== b[bo + i]) {
    same = false;
    break;
  }
  if (same) {
    // it only moved: the usual case (a car on a straight, a falling shard that does not spin)
    for (let i = 0; i < 12; i++) out[oo + i] = a[ao + i];
    out[oo + 12] = a[ao + 12] + (b[bo + 12] - a[ao + 12]) * k;
    out[oo + 13] = a[ao + 13] + (b[bo + 13] - a[ao + 13]) * k;
    out[oo + 14] = a[ao + 14] + (b[bo + 14] - a[ao + 14]) * k;
    out[oo + 15] = a[ao + 15];
    return true;
  }
  _ma.fromArray(a as number[], ao).decompose(_pa, _qa, _sa);
  _mb.fromArray(b as number[], bo).decompose(_pb, _qb, _sb);
  _pa.lerp(_pb, k);
  _qa.slerp(_qb, k);
  _sa.lerp(_sb, k);
  const e = _ma.compose(_pa, _qa, _sa).elements;
  if (!Number.isFinite(e[0] + e[5] + e[10] + e[12] + e[13] + e[14])) return false;
  for (let i = 0; i < 16; i++) out[oo + i] = e[i];
  return true;
}

/**
 * A camera pose (px py pz qx qy qz qw fov near far) k of the way from cur to next, into out. A cut (the place or the
 * aim jumps instead of moving on, the lens snaps) is not blended: out = cur. prev = the pose one tick ago, or null.
 */
export function mixPose(prev: Nums | null, cur: Nums, next: Nums, k: number, out: number[]): number[] {
  const p = prev ?? cur;
  out.length = cur.length;
  for (let i = 0; i < cur.length; i++) out[i] = cur[i];
  if (!continuous(p[0], p[1], p[2], cur[0], cur[1], cur[2], next[0], next[1], next[2])) return out;
  _qa.set(cur[3], cur[4], cur[5], cur[6]);
  _qb.set(next[3], next[4], next[5], next[6]);
  const turn = _qa.angleTo(_qb);
  if (turn > 0.2) {
    // a pan this fast is fine when the camera was already panning (a whip, a roll): compare with the last tick's turn
    _qb.set(p[3], p[4], p[5], p[6]);
    if (turn > 0.2 + 2 * _qb.angleTo(_qa)) return out;
    _qb.set(next[3], next[4], next[5], next[6]);
  }
  if (cur.length > 7 && Math.abs(next[7] - cur[7]) > 6 + 2 * Math.abs(cur[7] - p[7])) return out;
  out[0] = cur[0] + (next[0] - cur[0]) * k;
  out[1] = cur[1] + (next[1] - cur[1]) * k;
  out[2] = cur[2] + (next[2] - cur[2]) * k;
  _qa.slerp(_qb, k);
  out[3] = _qa.x;
  out[4] = _qa.y;
  out[5] = _qa.z;
  out[6] = _qa.w;
  if (cur.length > 7) out[7] = cur[7] + (next[7] - cur[7]) * k;
  return out;
}

/** The subject (x y z vx vy vz yaw) k of the way to its next tick; a teleport / another vehicle is not blended. */
export function mixSub(prev: Nums | null, cur: Nums, next: Nums, k: number, out: number[]): number[] {
  const p = prev ?? cur;
  out.length = cur.length;
  for (let i = 0; i < cur.length; i++) out[i] = cur[i];
  if (!continuous(p[0], p[1], p[2], cur[0], cur[1], cur[2], next[0], next[1], next[2])) return out;
  for (let i = 0; i < 6; i++) out[i] = cur[i] + (next[i] - cur[i]) * k;
  const d = next[6] - cur[6];
  out[6] = cur[6] + Math.atan2(Math.sin(d), Math.cos(d)) * k;
  return out;
}

/** The design lens (16:9) → the lens for this frame's shape (the camera rig's rule, as in multicam). */
export function aspectFov(vfov: number, aspect: number): number {
  const c = CONFIG.camera;
  if (!(aspect > 0)) return vfov;
  const ref = c.aspectRef > 0 ? c.aspectRef : 16 / 9;
  const k = aspect > ref ? c.aspectWideK : c.aspectNarrowK;
  const rad = Math.PI / 180;
  return Math.min(100, Math.max(20, (2 * Math.atan(Math.tan((vfov * rad) / 2) * Math.pow(ref / aspect, k))) / rad));
}

/**
 * The recorded hot air of a tick (`h` = chroma, clock, then x y z radius weight per source, LOCAL space) on this
 * camera's screen → `U` (HEAT_N × uv centre, radius in uv-y units, strength; < 0 = a shock ring), as HeatHaze.update
 * does it for the game camera. Returns how many are in the picture. The camera's matrices must be up to date.
 */
export function projectHeat(h: Nums, cam: THREE.PerspectiveCamera, U: Float32Array): number {
  const tanH = Math.tan((cam.fov * Math.PI) / 360) / Math.max(0.01, cam.zoom || 1);
  const aspect = cam.aspect || 1;
  let n = 0;
  for (let o = 2; o + 4 < h.length && n < HEAT_N; o += 5) {
    const R = h[o + 3];
    const wgt = h[o + 4];
    if (!(R > 0)) continue;
    _v.set(h[o], h[o + 1], h[o + 2]).applyMatrix4(cam.matrixWorldInverse);
    const depth = -_v.z;
    let u = 0.5, w = 0.45, rr = 1.3;
    if (wgt < 0) {
      // a shock shell: its silhouette, skipped from inside the shell or when tiny
      if (_v.length() < R * 1.05 || depth < R * 0.35) continue;
      rr = Math.min(1.6, R / (2 * tanH * depth));
      if (rr < 0.01) continue;
      u = (_v.x / depth / (tanH * aspect)) * 0.5 + 0.5;
      w = (_v.y / depth / tanH) * 0.5 + 0.5;
      const rx = rr / aspect;
      if (u < -rx || u > 1 + rx || w < -rr || w > 1 + rr) continue;
    } else if (depth < R * 0.9) {
      // the camera stands in the hot air: the whole view shimmers
      if (_v.length() > R * 1.2) continue;
    } else {
      u = (_v.x / depth / (tanH * aspect)) * 0.5 + 0.5;
      w = (_v.y / depth / tanH) * 0.5 + 0.5;
      rr = Math.min(1.4, R / (2 * tanH * depth));
      if (rr < 0.004) continue;
      const rx = (rr / aspect) * 1.2;
      if (u < -rx || u > 1 + rx || w < -rr * 0.8 || w > 1 + rr * 2.2) continue;
    }
    const b = n * 4;
    U[b] = u;
    U[b + 1] = w;
    U[b + 2] = rr;
    U[b + 3] = wgt;
    n++;
  }
  return n;
}
