import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { SR } from './config';
import { rightAt } from './Mesh';
import { F_BOOST, F_CORK, F_GAP, F_LOOP, nearestSample } from './Path';
import { SEG_OK, type Road } from './Road';

/**
 * T2-N15 · Grip on sky roads (the G08 LoopAssist maths generalised to any deck frame): when a car's chassis is on a
 * deck and moving along it faster than `gripMinSpeed`, it is pressed onto the deck along the deck normal with
 * `assist` × g plus whatever gravity pulls it off (inverted / banked / steep decks), loops top the speed up to
 * √(g r) × `loopTopUp`, steep / inverted decks also hold the car in its lane and turn its roof toward the deck.
 * Too slow = no help: you fall off. Boost strips push along the deck. Traffic uses the same frame maths to steer.
 */

export interface OnDeck {
  road: Road;
  i: number;
  /** Height over the deck, lateral offset (m, + = right), along-velocity (m/s). */
  h: number;
  l: number;
  vt: number;
}

const _rv = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _rq = { x: 0, y: 0, z: 0, w: 1 } as RAPIER_T.Rotation;
const _q = new THREE.Quaternion();
const _R = new THREE.Vector3();
const _U = new THREE.Vector3();
const _T = new THREE.Vector3();
const _V = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _w = new THREE.Vector3();
const OUT: OnDeck = { road: null as unknown as Road, i: 0, h: 0, l: 0, vt: 0 };

/** Hint per body: road id + sample (−1 = scan). */
export interface Hint {
  road: number;
  i: number;
  scan: number;
}

/** Is ABSOLUTE (x, y, z) on a deck? Uses + updates the hint. Returns the shared OUT record or null. */
export function findDeck(roads: readonly Road[], x: number, y: number, z: number, vx: number, vy: number, vz: number, hint: Hint, band: number): OnDeck | null {
  // hinted road first, then any road whose bounds contain the point
  for (let pass = 0; pass < 2; pass++) {
    for (const r of roads) {
      if (pass === 0 ? r.id !== hint.road : r.id === hint.road) continue;
      const path = r.path;
      if (!path || path.n < 2 || !r.committed) continue;
      const m = 30;
      if (x < path.minX - m || x > path.maxX + m || z < path.minZ - m || z > path.maxZ + m || y > path.maxY + m) continue;
      const useHint = r.id === hint.road && hint.i >= 0;
      if (!useHint && hint.scan > 0) continue; // full scans are rationed
      const i = nearestSample(path, x, y, z, useHint ? hint.i : -1, 12);
      if (i < 0) continue;
      const seg = Math.floor(Math.min(i, path.n - 2) / SR.segSamples);
      if (seg >= r.committed || r.segState[seg] !== SEG_OK) continue;
      if (path.f[i] & F_GAP) continue;
      const k = i * 3;
      const dx = x - path.p[k], dy = y - path.p[k + 1], dz = z - path.p[k + 2];
      _U.set(path.u[k], path.u[k + 1], path.u[k + 2]);
      rightAt(path, i, _R);
      _T.set(path.t[k], path.t[k + 1], path.t[k + 2]);
      const h = dx * _U.x + dy * _U.y + dz * _U.z;
      const l = dx * _R.x + dy * _R.y + dz * _R.z;
      const al = dx * _T.x + dy * _T.y + dz * _T.z;
      if (h < -0.8 || h > band || Math.abs(l) > SR.width / 2 + 0.8 || Math.abs(al) > SR.step * 1.5) continue;
      hint.road = r.id;
      hint.i = i;
      OUT.road = r;
      OUT.i = i;
      OUT.h = h;
      OUT.l = l;
      OUT.vt = vx * _T.x + vy * _T.y + vz * _T.z;
      return OUT;
    }
  }
  hint.i = -1;
  return null;
}

/**
 * Press a car body onto the deck it is on (fixed step). Returns true when the grip acted. `boostable` = boost strips
 * push it. Leaves the frame of the sample in _U / _R / _T for the caller.
 */
export function grip(body: RAPIER_T.RigidBody, d: OnDeck, dt: number, boostable: boolean): boolean {
  const path = d.road.path;
  const k = d.i * 3;
  _U.set(path.u[k], path.u[k + 1], path.u[k + 2]);
  rightAt(path, d.i, _R);
  _T.set(path.t[k], path.t[k + 1], path.t[k + 2]);
  const lv = body.linvel(_rv);
  _V.set(lv.x, lv.y, lv.z);
  let vt = _V.dot(_T);
  const sgn = vt >= 0 ? 1 : -1;
  const f = path.f[d.i];
  const g = Math.max(0.5, -CONFIG.physics.gravity);
  let acted = false;
  if (boostable && f & F_BOOST && Math.abs(vt) > 2 && Math.abs(vt) < SR.boostCap) {
    _V.addScaledVector(_T, sgn * SR.boostAccel * dt);
    acted = true;
  }
  vt = _V.dot(_T);
  const fast = Math.abs(vt) >= SR.gripMinSpeed;
  const steep = _U.y < 0.85 || (f & (F_LOOP | F_CORK)) !== 0;
  if (fast && steep) {
    // loops: top the speed up to what the top needs
    if (f & F_LOOP) {
      const need = Math.sqrt(g * Math.max(8, path.lr[d.i])) * SR.loopTopUp;
      if (Math.abs(vt) < need) _V.addScaledVector(_T, sgn * (need - Math.abs(vt)) * Math.min(1, 3 * dt));
    }
    // press along −U: assist × g + what gravity pulls off the deck
    const press = g * (SR.assist + Math.max(0, -_U.y));
    _V.addScaledVector(_U, -press * dt);
    // sideways: gravity slides you off a vertical / inverted deck: hold the lane
    if (_U.y < 0.5) {
      const vl = _V.dot(_R);
      _V.addScaledVector(_R, (-d.l * 1.2 - vl) * Math.min(1, 3 * dt));
    }
    // roof toward the deck
    const rq = body.rotation(_rq);
    _q.set(rq.x, rq.y, rq.z, rq.w);
    _a.set(0, 1, 0).applyQuaternion(_q);
    _b.crossVectors(_a, _U);
    const av = body.angvel(_rv);
    _w.set(av.x, av.y, av.z).addScaledVector(_b, 5 * dt);
    body.setAngvel({ x: _w.x, y: _w.y, z: _w.z }, true);
    acted = true;
  }
  if (acted) body.setLinvel({ x: _V.x, y: _V.y, z: _V.z }, true);
  return acted;
}

/**
 * Traffic steering (fixed step): velocity along the tangent at `speed`, a lateral spring to the centre, the press of
 * `grip` on steep decks, nose + roof turned to the deck frame. Only called while on the deck.
 */
export function steer(body: RAPIER_T.RigidBody, d: OnDeck, dt: number, speed: number): void {
  const path = d.road.path;
  // look 2 samples ahead so curves are followed, not cut
  const j = Math.min(path.n - 1, d.i + 2);
  const k = j * 3;
  _U.set(path.u[k], path.u[k + 1], path.u[k + 2]);
  rightAt(path, j, _R);
  _T.set(path.t[k], path.t[k + 1], path.t[k + 2]);
  const lv = body.linvel(_rv);
  _V.set(lv.x, lv.y, lv.z);
  const vt = _V.dot(_T);
  const vu = _V.dot(_U);
  const vl = _V.dot(_R);
  const nvt = vt + (speed - vt) * Math.min(1, 1.5 * dt);
  const nvl = vl + (-d.l * 1.5 - vl) * Math.min(1, 4 * dt);
  const g = Math.max(0.5, -CONFIG.physics.gravity);
  let nvu = vu;
  if (_U.y < 0.85 || path.f[d.i] & (F_LOOP | F_CORK)) nvu -= g * (SR.assist + Math.max(0, -_U.y)) * dt;
  let vtt = nvt;
  if (path.f[d.i] & F_LOOP) vtt = Math.max(vtt, Math.sqrt(g * Math.max(8, path.lr[d.i])) * SR.loopTopUp);
  _V.set(0, 0, 0).addScaledVector(_T, vtt).addScaledVector(_U, nvu).addScaledVector(_R, nvl);
  body.setLinvel({ x: _V.x, y: _V.y, z: _V.z }, true);
  // orientation: nose → T, roof → U
  const rq = body.rotation(_rq);
  _q.set(rq.x, rq.y, rq.z, rq.w);
  _a.set(0, 0, 1).applyQuaternion(_q);
  _b.set(0, 1, 0).applyQuaternion(_q);
  _w.crossVectors(_a, _T).multiplyScalar(5).add(_a.crossVectors(_b, _U).multiplyScalar(5));
  body.setAngvel({ x: _w.x, y: _w.y, z: _w.z }, true);
}
