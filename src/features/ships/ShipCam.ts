import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { ShipSpec } from './types';
import type { ShipTemplate } from './models/template';

/**
 * SH02 · the ship camera (feature `shipdrive`, postCamera order −2: it overwrites the rig's car pose, F03 overrides —
 * director, `ship look` — still compose on top in lateUpdate). C cycles chase → bridge → bow → orbit → top-down.
 * Chase sits behind and above at a distance that grows with the hull (13 m behind a jet ski, 340 m behind a tanker),
 * trails the heading with a lag (big ships swing slowly), pulls back + widens with speed and OVERDRIVE; mouse / drag
 * looks around (eases back). Bridge = the helm eye, the horizon rolling with the hull. Bow = on the stem, low, for
 * beachings. Orbit = a slow circle. Top-down = high above, heading-up, the Kelvin wake behind. Times are REAL seconds.
 */

export type ShipCamMode = 'chase' | 'bridge' | 'bow' | 'orbit' | 'top';
export const SHIP_CAMS: readonly ShipCamMode[] = ['chase', 'bridge', 'bow', 'orbit', 'top'];
export const SHIP_CAM_NAMES: Record<ShipCamMode, string> = { chase: 'Chase', bridge: 'Bridge', bow: 'Bow', orbit: 'Orbit', top: 'Top-down' };

const DEG = Math.PI / 180;
const _f = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _look = new THREE.Vector3();

export interface ShipCamTarget {
  root: THREE.Object3D;
  spec: ShipSpec;
  tpl: ShipTemplate;
  /** LOCAL velocity (m/s) */
  vel: THREE.Vector3;
  /** still-water level under the ship (LOCAL y) */
  level: number;
  /** 0 … 1+ speed share of top speed, OVERDRIVE on */
  speedN: number;
  overdrive: boolean;
}

export class ShipCam {
  mode: ShipCamMode = 'chase';
  private yaw = 0;
  private yawOff = 0;
  private pitchOff = 0;
  private idleT = 0;
  private orbitA = 0;
  private fov = 55;
  private trauma = 0;
  private t = 0;
  private snapNext = true;
  private lastYaw = 0;
  private dist = 0;

  constructor(private ctx: GameContext) {}

  snap(): void {
    this.snapNext = true;
  }

  set(m: ShipCamMode): void {
    this.mode = m;
    this.yawOff = this.pitchOff = 0;
    this.snapNext = true;
  }

  cycle(): ShipCamMode {
    const i = SHIP_CAMS.indexOf(this.mode);
    this.set(SHIP_CAMS[(i + 1) % SHIP_CAMS.length]);
    return this.mode;
  }

  /** Trauma shake 0..1 (decays ~1/s). */
  shake(k: number): void {
    this.trauma = Math.min(1, this.trauma + k);
  }

  /** The camera only keeps relative state: nothing to shift. */
  shift(_dx: number, _dz: number): void {}

  update(realDt: number, T: ShipCamTarget): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    const root = T.root;
    const spec = T.spec;
    const tpl = T.tpl;
    const L = spec.L;
    const small = L < 20;
    // heading of the bow (horizontal)
    _f.set(0, 0, 1).applyQuaternion(root.quaternion);
    const hyaw = Math.atan2(_f.x, _f.z);
    // look input (mouse with pointer lock / touch drag): orbit offsets that ease back after a while
    const st = ctx.input.state;
    const lx = st.lookX || 0;
    const ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.yawOff -= lx * 0.0045;
      this.pitchOff = Math.max(-0.5, Math.min(0.9, this.pitchOff + ly * 0.003));
      this.idleT = 0;
    } else {
      this.idleT += dt;
      if (this.idleT > 2.5 && this.mode !== 'orbit') {
        const k = 1 - Math.exp(-dt * 1.2);
        this.yawOff -= wrap(this.yawOff) * k;
        this.pitchOff -= this.pitchOff * k;
      }
    }
    if (this.snapNext) {
      this.yaw = hyaw;
      this.lastYaw = hyaw;
    }
    // the chase yaw trails the heading (big ships swing slowly; tight for small boats)
    const lag = small ? 0.35 : 0.9 + Math.min(1.6, L / 250);
    this.yaw += wrap(hyaw - this.yaw) * (1 - Math.exp(-dt / lag));
    const sp = Math.min(1.4, T.speedN);
    let fovWant = 55;
    const piv = _v.copy(root.position);
    piv.y = Math.max(piv.y, T.level - 2);
    let roll = 0;
    switch (this.mode) {
      case 'bridge':
      case 'bow': {
        const eye = this.mode === 'bridge' ? tpl.helm : _w.set(0, tpl.deckY + 2 + L * 0.012, tpl.bowZ - Math.max(1, L * 0.015));
        cam.position.copy(eye).applyQuaternion(root.quaternion).add(root.position);
        // the hull's own pitch / roll (a part of it) with the look offsets. The camera looks down −Z: yaw + π faces the
        // bow; a bow-down hull (+x) tilts the view down (camera −x); the hull's roll about +Z is the camera's −z.
        _e.setFromQuaternion(root.quaternion, 'YXZ');
        const k = this.mode === 'bridge' ? 0.6 : 0.85;
        const tilt = (this.mode === 'bow' ? 6 : 2) * DEG;
        _e.set(-_e.x * k - tilt - this.pitchOff, hyaw + Math.PI + this.yawOff, -_e.z * k, 'YXZ');
        cam.quaternion.setFromEuler(_e);
        fovWant = this.mode === 'bow' ? 68 : 60;
        break;
      }
      case 'orbit': {
        this.orbitA += dt * (0.07 + 5 / (L + 60));
        const a = this.orbitA + this.yawOff;
        const d = L * 1.25 + 30;
        const h = L * 0.28 + spec.airDraft * 0.7 + 8 + this.pitchOff * L;
        cam.position.set(piv.x + Math.sin(a) * d, piv.y + h, piv.z + Math.cos(a) * d);
        _look.copy(piv).setY(piv.y + spec.airDraft * 0.25);
        this.lookAt(cam, _look);
        fovWant = 50;
        break;
      }
      case 'top': {
        const h = Math.max(70, L * 2.3 + 60);
        const back = L * 0.45;
        cam.position.set(piv.x - Math.sin(this.yaw) * back, piv.y + h, piv.z - Math.cos(this.yaw) * back);
        // straight down, heading-up (the bow at the top of the screen)
        _q.setFromAxisAngle(_up, this.yaw + Math.PI + this.yawOff);
        _q2.setFromAxisAngle(_w.set(1, 0, 0), -Math.PI / 2);
        cam.quaternion.copy(_q).multiply(_q2);
        fovWant = 50;
        break;
      }
      default: {
        const base = L * (small ? 1.05 : 1.12) + (small ? 8 : 14);
        const pull = (small ? L * 0.6 : L * 0.12) * sp;
        const dist = base + pull;
        this.dist = this.snapNext ? dist : this.dist + (dist - this.dist) * (1 - Math.exp(-dt * 1.5));
        const h = L * 0.2 + spec.airDraft * 0.45 + (small ? 2.2 : 4) + this.pitchOff * this.dist * 0.8;
        const a = this.yaw + Math.PI + this.yawOff;
        cam.position.set(piv.x + Math.sin(a) * this.dist, piv.y + h, piv.z + Math.cos(a) * this.dist);
        _look.set(piv.x + Math.sin(this.yaw) * L * 0.22, piv.y + spec.airDraft * 0.22 + (small ? 0.8 : 0), piv.z + Math.cos(this.yaw) * L * 0.22);
        // banks a little with the turn
        let dy = wrap(hyaw - this.lastYaw);
        if (dt > 0) dy /= dt;
        roll = Math.max(-0.12, Math.min(0.12, -dy * (small ? 0.06 : 0.4)));
        this.lookAt(cam, _look, roll);
        fovWant = 55 + (small ? 10 : 4) * Math.max(0, sp - 0.5) + (T.overdrive ? 9 : 0);
      }
    }
    this.lastYaw = hyaw;
    // never under the water / ground
    const floor = Math.max(T.level + 1.2, this.groundAt(cam.position.x, cam.position.z) + 1);
    if (this.mode !== 'bridge' && this.mode !== 'bow' && cam.position.y < floor) cam.position.y = floor;
    // trauma shake (squared): engine shudder, impacts, telegraph rings
    this.trauma = Math.max(0, this.trauma - dt);
    const tr = this.trauma * this.trauma;
    if (tr > 1e-4) {
      const t = this.t;
      const a = tr * (this.mode === 'bridge' || this.mode === 'bow' ? 0.02 : 0.035);
      _e.set(a * Math.sin(t * 37.1), a * Math.sin(t * 29.3 + 1.7), a * 0.6 * Math.sin(t * 23.9 + 3.1), 'YXZ');
      cam.quaternion.multiply(_q.setFromEuler(_e));
    }
    this.fov = this.snapNext ? fovWant : this.fov + (fovWant - this.fov) * (1 - Math.exp(-dt * 2.5));
    this.snapNext = false;
    this.writeLens(cam, this.fov, cam.position.y - T.level);
  }

  private lookAt(cam: THREE.PerspectiveCamera, at: THREE.Vector3, roll = 0): void {
    _m.lookAt(cam.position, at, _up);
    cam.quaternion.setFromRotationMatrix(_m);
    if (roll) cam.quaternion.multiply(_q.setFromAxisAngle(_w.set(0, 0, 1), roll));
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : -1e9;
    } catch {
      return -1e9;
    }
  }

  /** FOV (aspect corrected like the rig) + far plane for height. */
  private writeLens(cam: THREE.PerspectiveCamera, vfov: number, height: number): void {
    const c = CONFIG.camera;
    const ref = c.aspectRef > 0 ? c.aspectRef : 16 / 9;
    const aspect = cam.aspect > 0 ? cam.aspect : ref;
    const k = aspect > ref ? c.aspectWideK : c.aspectNarrowK;
    const t = Math.tan((vfov * DEG) / 2) * Math.pow(ref / aspect, k);
    const fov = THREE.MathUtils.clamp((2 * Math.atan(t)) / DEG, 20, 110);
    const q = (this.ctx.quality?.current ?? {}) as { terrainViewDistance?: number; viewDistance?: number };
    const view = Math.max(q.terrainViewDistance ?? 0, q.viewDistance ?? 0);
    const far = THREE.MathUtils.clamp(Math.max(c.far, view * 1.2 + Math.max(0, height) * 3.5 + 150), c.far, c.planeFar);
    const near = this.mode === 'bridge' || this.mode === 'bow' ? c.near : Math.max(c.near, Math.min(2, this.dist * 0.004));
    let dirty = false;
    if (Math.abs(fov - cam.fov) > 1e-3) {
      cam.fov = fov;
      dirty = true;
    }
    if (Math.abs(far - cam.far) > far * 0.02 || Math.abs(cam.near - near) > 1e-4) {
      cam.far = far;
      cam.near = near;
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
