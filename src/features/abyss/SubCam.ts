import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { SubCamMode } from './types';

/**
 * T7-N04 · the submarine cameras (feature `abysscam`, postCamera): CHASE (behind and above, trails the heading, mouse /
 * drag orbits, never clips through the surface: it stays on the boat's side of the water, snapping across with the
 * boat), PERISCOPE (at the scope head: above the waves at periscope depth, 360° with the mouse, 3 zoom steps),
 * TORPEDO (rides your last torpedo, or the wire-guided one you steer), WRECK (follows the last ship you broke down to
 * the seabed). Times are REAL seconds.
 */

const DEG = Math.PI / 180;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _f = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const UP = new THREE.Vector3(0, 1, 0);

export interface SubCamTarget {
  root: THREE.Object3D;
  L: number;
  D: number;
  /** LOCAL surface level over the boat (NaN = dry) */
  level: number;
  /** boat depth (axis below the surface) */
  depth: number;
  /** scope head in root space */
  scope: THREE.Vector3;
  speedN: number;
  /** torpedo ride: LOCAL position + direction (null = none) */
  torp: { p: THREE.Vector3; d: THREE.Vector3 } | null;
  /** wreck: LOCAL point to look at + its depth (null = none) */
  wreck: THREE.Vector3 | null;
  /** ALT held: periscope zoom step */
  zoom: number;
  ground: (x: number, z: number) => number;
}

export class SubCam {
  mode: SubCamMode = 'chase';
  private yaw = 0;
  private yawOff = 0;
  private pitchOff = 0.15;
  private scopeYaw = 0;
  private scopePitch = 0;
  private idleT = 0;
  private dist = 0;
  private snapNext = true;
  private trauma = 0;
  private t = 0;
  private fov = 55;
  private wreckA = 0;
  /** the camera sits under the water now */
  under = false;

  constructor(private ctx: GameContext) {}

  set(m: SubCamMode): void {
    this.mode = m;
    this.snapNext = true;
    if (m === 'periscope') {
      this.scopeYaw = 0;
      this.scopePitch = 0;
    }
  }

  snap(): void {
    this.snapNext = true;
  }

  shake(k: number): void {
    this.trauma = Math.min(1, this.trauma + k);
  }

  /** Periscope bearing (rad, world yaw) for the HUD. */
  scopeHeading = 0;

  update(realDt: number, T: SubCamTarget): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    const root = T.root;
    _f.set(0, 0, 1).applyQuaternion(root.quaternion);
    const hyaw = Math.atan2(_f.x, _f.z);
    const st = ctx.input.state;
    const lx = st.lookX || 0;
    const ly = st.lookY || 0;
    const looking = Math.abs(lx) + Math.abs(ly) > 0.01;
    if (this.snapNext) this.yaw = hyaw;
    this.yaw += wrap(hyaw - this.yaw) * (1 - Math.exp(-dt / 1.1));
    let fovWant = 55;
    const lvl = T.level === T.level ? T.level : -1e6;
    let mode = this.mode;
    if (mode === 'torpedo' && !T.torp) mode = 'chase';
    if (mode === 'wreck' && !T.wreck) mode = 'chase';
    switch (mode) {
      case 'periscope': {
        this.scopeYaw -= lx * 0.0035 / (1 + T.zoom * 1.5);
        this.scopePitch = THREE.MathUtils.clamp(this.scopePitch - ly * 0.0025 / (1 + T.zoom * 1.5), -0.35, 0.4);
        cam.position.copy(T.scope).applyQuaternion(root.quaternion).add(root.position);
        // the mast reaches the surface down to periscope depth (+3 m)
        if (lvl > -1e5 && cam.position.y < lvl + 1.4 && T.depth < 20) cam.position.y = lvl + 1.4 + Math.sin(this.t * 0.9) * 0.25;
        const y = hyaw + Math.PI + this.scopeYaw;
        this.scopeHeading = hyaw + this.scopeYaw;
        _e.set(this.scopePitch, y, 0, 'YXZ');
        cam.quaternion.setFromEuler(_e);
        fovWant = T.zoom >= 2 ? 9 : T.zoom >= 1 ? 22 : 45;
        break;
      }
      case 'torpedo': {
        const tp = T.torp!;
        _w.copy(tp.d);
        _w.y = 0;
        if (_w.lengthSq() < 1e-6) _w.set(0, 0, 1);
        _w.normalize();
        cam.position.copy(tp.p).addScaledVector(_w, -14).addScaledVector(UP, 3.5);
        _v.copy(tp.p).addScaledVector(_w, 30);
        this.lookAt(cam, _v);
        fovWant = 62;
        break;
      }
      case 'wreck': {
        const p = T.wreck!;
        this.wreckA += dt * 0.12;
        const a = this.wreckA + this.yawOff;
        const d = 90;
        cam.position.set(p.x + Math.sin(a) * d, p.y + 25 + this.pitchOff * 40, p.z + Math.cos(a) * d);
        this.lookAt(cam, p);
        fovWant = 58;
        break;
      }
      default: {
        if (looking) {
          this.yawOff -= lx * 0.0045;
          this.pitchOff = THREE.MathUtils.clamp(this.pitchOff + ly * 0.003, -0.6, 0.9);
          this.idleT = 0;
        } else {
          this.idleT += dt;
          if (this.idleT > 3) {
            const k = 1 - Math.exp(-dt * 0.9);
            this.yawOff -= wrap(this.yawOff) * k;
            this.pitchOff += (0.15 - this.pitchOff) * k;
          }
        }
        const want = T.L * 0.85 + 22 + T.L * 0.15 * Math.min(1.2, T.speedN);
        this.dist = this.snapNext ? want : this.dist + (want - this.dist) * (1 - Math.exp(-dt * 1.5));
        const a = this.yaw + Math.PI + this.yawOff;
        const h = T.D * 1.1 + Math.sin(this.pitchOff) * this.dist;
        const piv = _v.copy(root.position);
        cam.position.set(piv.x + Math.sin(a) * this.dist * Math.cos(this.pitchOff), piv.y + h, piv.z + Math.cos(a) * this.dist * Math.cos(this.pitchOff));
        _w.copy(piv).addScaledVector(_f, T.L * 0.15);
        _w.y += T.D * 0.4;
        this.lookAt(cam, _w);
        fovWant = 55 + 6 * Math.max(0, T.speedN - 0.6);
      }
    }
    // ── the surface: the chase camera stays on the boat's side of it ──
    if (mode === 'chase' && lvl > -1e5) {
      const boatUnder = T.depth > T.D * 0.95;
      if (boatUnder) cam.position.y = Math.min(cam.position.y, lvl - 1.6);
      else cam.position.y = Math.max(cam.position.y, lvl + 2.2);
    }
    // never inside the seabed / ground
    const g = T.ground(cam.position.x, cam.position.z);
    if (g > -1e3 && cam.position.y < g + 2) cam.position.y = g + 2;
    this.under = lvl > -1e5 && cam.position.y < lvl;
    // trauma shake (depth charges, the keel break, the crush)
    this.trauma = Math.max(0, this.trauma - dt * 0.9);
    const tr = this.trauma * this.trauma;
    if (tr > 1e-4) {
      const t = this.t;
      const a = tr * 0.04;
      _e.set(a * Math.sin(t * 37.1), a * Math.sin(t * 29.3 + 1.7), a * 0.6 * Math.sin(t * 23.9 + 3.1), 'YXZ');
      cam.quaternion.multiply(_q.setFromEuler(_e));
    }
    this.fov = this.snapNext ? fovWant : this.fov + (fovWant - this.fov) * (1 - Math.exp(-dt * (mode === 'periscope' ? 8 : 2.5)));
    this.snapNext = false;
    this.writeLens(cam, this.fov);
  }

  private lookAt(cam: THREE.PerspectiveCamera, at: THREE.Vector3): void {
    _m.lookAt(cam.position, at, UP);
    cam.quaternion.setFromRotationMatrix(_m);
  }

  private writeLens(cam: THREE.PerspectiveCamera, fov: number): void {
    const c = CONFIG.camera;
    const far = Math.max(c.far, 4000);
    let dirty = false;
    if (Math.abs(fov - cam.fov) > 1e-3) {
      cam.fov = fov;
      dirty = true;
    }
    if (Math.abs(far - cam.far) > far * 0.02 || Math.abs(cam.near - c.near) > 1e-4) {
      cam.far = far;
      cam.near = c.near;
      dirty = true;
    }
    if (dirty) cam.updateProjectionMatrix();
  }
}

function wrap(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export const SUBCAM_DEG = DEG;
