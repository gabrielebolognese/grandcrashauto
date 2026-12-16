import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { Heli } from './Heli';

/**
 * P05 · the helicopter camera (feature `helicam`, postCamera order −2: it overwrites the rig's car pose; F03 overrides
 * — director — still compose on top in lateUpdate). C cycles chase → cockpit → orbit (Mantis: + gunner on G).
 * Chase trails the heading with a lag, rises a little with the climb, pulls back + widens with speed and the dash,
 * leans with the bank; mouse / drag look orbits around (eases back). Cockpit = the pilot's eye, the horizon rolling
 * with the airframe. Orbit = a slow circle. Gunner = behind the chin turret, along its barrel. A crashed heli: a slow
 * orbit on the burning wreck. Times are REAL seconds. Pad: the right stick X is the pedals, so only its Y looks.
 */

export type HeliCamMode = 'chase' | 'cockpit' | 'orbit' | 'gunner';
export const HELI_CAMS: readonly HeliCamMode[] = ['chase', 'cockpit', 'orbit'];

const DEG = Math.PI / 180;
const _f = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _look = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _z = new THREE.Vector3(0, 0, 1);

function wrap(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export class HeliCam {
  mode: HeliCamMode = 'chase';
  private yaw = 0;
  private yawOff = 0;
  private pitchOff = 0;
  private idleT = 0;
  private orbitA = 0;
  private fov = 60;
  private trauma = 0;
  private t = 0;
  private snapNext = true;
  private dist = 30;
  private lift = 0;
  private roll = 0;

  constructor(private ctx: GameContext) {}

  snap(): void {
    this.snapNext = true;
  }

  set(m: HeliCamMode): void {
    this.mode = m;
    this.yawOff = this.pitchOff = 0;
    this.snapNext = true;
  }

  cycle(): HeliCamMode {
    const i = HELI_CAMS.indexOf(this.mode);
    this.set(HELI_CAMS[(i + 1) % HELI_CAMS.length]);
    return this.mode;
  }

  shake(k: number): void {
    this.trauma = Math.min(1, this.trauma + k);
  }

  /** The look direction offsets (for the turret / searchlight to follow in chase view). */
  get lookYaw(): number {
    return this.yaw + this.yawOff;
  }

  update(realDt: number, h: Heli, sustain: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    const root = h.visual.root;
    const M = h.model;
    const D = h.spec.rotorD;
    _f.set(0, 0, 1).applyQuaternion(root.quaternion);
    const hyaw = Math.abs(_f.y) < 0.97 ? Math.atan2(_f.x, _f.z) : this.yaw;
    // look input (mouse / touch drag; pad: right stick Y only, X = pedals)
    const st = ctx.input.state;
    const pad = ctx.input.lastDevice === 'gamepad';
    const lx = pad ? 0 : st.lookX || 0;
    const ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.yawOff -= lx * 0.0045;
      this.pitchOff = Math.max(-0.6, Math.min(0.9, this.pitchOff + ly * 0.003));
      this.idleT = 0;
    } else {
      this.idleT += dt;
      if (this.idleT > 2.2 && this.mode !== 'orbit') {
        const k = 1 - Math.exp(-dt * 1.4);
        this.yawOff -= wrap(this.yawOff) * k;
        this.pitchOff -= this.pitchOff * k;
      }
    }
    if (this.snapNext) this.yaw = hyaw;
    const vel = h.vel;
    const vH = Math.sqrt(vel.x * vel.x + vel.z * vel.z);
    const sp = Math.min(1.3, vH / (h.spec.topKmh / 3.6));
    // the chase yaw trails the heading (and the flight path when fast)
    const lag = h.spinT >= 0 ? 0.9 : 0.4;
    this.yaw += wrap(hyaw - this.yaw) * (1 - Math.exp(-dt / lag));
    let fovWant = 62;
    const crashed = h.crashed;
    let mode: HeliCamMode = crashed ? 'orbit' : this.mode;
    if (mode === 'gunner' && !M.turret) mode = this.mode = 'chase';
    switch (mode) {
      case 'cockpit': {
        cam.position.copy(M.eye).applyQuaternion(root.quaternion).add(root.position);
        _e.setFromQuaternion(root.quaternion, 'YXZ');
        _e.set(-_e.x * 0.75 - this.pitchOff - 4 * DEG, hyaw + Math.PI + this.yawOff, -_e.z * 0.75, 'YXZ');
        cam.quaternion.setFromEuler(_e);
        fovWant = 70;
        break;
      }
      case 'gunner': {
        const tp = M.turret!;
        _v.set(0, 0.55, -0.9).add(tp.pivot);
        cam.position.copy(_v).applyQuaternion(root.quaternion).add(root.position);
        // along the barrel
        _q.setFromEuler(_e.set(-h.aimPitch, h.aimYaw, 0, 'YXZ'));
        _w.copy(_z).applyQuaternion(_q).applyQuaternion(root.quaternion);
        _look.copy(cam.position).addScaledVector(_w, 50);
        this.lookAt(cam, _look);
        fovWant = 42;
        break;
      }
      case 'orbit': {
        this.orbitA += dt * (crashed ? 0.18 : 0.12);
        const a = this.orbitA + this.yawOff;
        const d = D * 1.6 + 12;
        const hh = D * 0.4 + 3 + this.pitchOff * D;
        cam.position.set(root.position.x + Math.sin(a) * d, root.position.y + hh, root.position.z + Math.cos(a) * d);
        _look.copy(root.position);
        this.lookAt(cam, _look);
        fovWant = 55;
        break;
      }
      default: {
        const base = D * 1.25 + 9;
        const dist = base + D * 0.55 * sp + (h.dashT > 0 ? D * 0.4 : 0);
        this.dist = this.snapNext ? dist : this.dist + (dist - this.dist) * (1 - Math.exp(-dt * 1.6));
        const liftWant = Math.max(-0.6, Math.min(0.6, -vel.y * 0.04));
        this.lift = this.snapNext ? liftWant : this.lift + (liftWant - this.lift) * (1 - Math.exp(-dt * 2));
        const a = this.yaw + Math.PI + this.yawOff;
        const elev = 0.22 + this.pitchOff + this.lift * 0.4;
        const ce = Math.cos(elev);
        cam.position.set(root.position.x + Math.sin(a) * this.dist * ce, root.position.y + Math.sin(elev) * this.dist + 2, root.position.z + Math.cos(a) * this.dist * ce);
        _look.set(root.position.x + Math.sin(this.yaw) * D * 0.35, root.position.y + 1.2, root.position.z + Math.cos(this.yaw) * D * 0.35);
        // lean with the bank (a share of it)
        _e.setFromQuaternion(root.quaternion, 'YXZ');
        const rollWant = Math.max(-0.35, Math.min(0.35, -_e.z * 0.35));
        this.roll = this.snapNext ? rollWant : this.roll + (rollWant - this.roll) * (1 - Math.exp(-dt * 3));
        this.lookAt(cam, _look, this.roll);
        fovWant = 62 + 10 * Math.max(0, sp - 0.4) + (h.dashT > 0 ? 10 : 0);
      }
    }
    // never under the ground / water
    if (mode !== 'cockpit' && mode !== 'gunner') {
      const floor = this.groundAt(cam.position.x, cam.position.z) + 1.2;
      if (cam.position.y < floor) cam.position.y = floor;
    }
    // trauma shake (squared) + the sustained spin-out / dash rumble
    this.trauma = Math.max(0, this.trauma - dt * 0.9);
    const tr = Math.min(1, this.trauma * this.trauma + sustain);
    if (tr > 1e-4) {
      const t = this.t;
      const a = tr * (mode === 'cockpit' ? 0.03 : 0.04);
      _e.set(a * Math.sin(t * 37.1), a * Math.sin(t * 29.3 + 1.7), a * 0.6 * Math.sin(t * 23.9 + 3.1), 'YXZ');
      cam.quaternion.multiply(_q.setFromEuler(_e));
    }
    this.fov = this.snapNext ? fovWant : this.fov + (fovWant - this.fov) * (1 - Math.exp(-dt * 2.5));
    this.snapNext = false;
    this.writeLens(cam, this.fov, Math.max(0, h.agl), mode === 'cockpit' || mode === 'gunner');
  }

  private lookAt(cam: THREE.PerspectiveCamera, at: THREE.Vector3, roll = 0): void {
    _m.lookAt(cam.position, at, _up);
    cam.quaternion.setFromRotationMatrix(_m);
    if (roll) cam.quaternion.multiply(_q.setFromAxisAngle(_z, roll));
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      const w = this.ctx.terrain?.waterAt?.(x, z);
      const gy = Number.isFinite(g) ? g : -1e9;
      return w !== null && w !== undefined && w > gy ? w : gy;
    } catch {
      return -1e9;
    }
  }

  /** FOV (aspect corrected like the rig) + far plane for height. */
  writeLens(cam: THREE.PerspectiveCamera, vfov: number, height: number, close: boolean): void {
    const c = CONFIG.camera;
    const ref = c.aspectRef > 0 ? c.aspectRef : 16 / 9;
    const aspect = cam.aspect > 0 ? cam.aspect : ref;
    const k = aspect > ref ? c.aspectWideK : c.aspectNarrowK;
    const t = Math.tan((vfov * DEG) / 2) * Math.pow(ref / aspect, k);
    const fov = THREE.MathUtils.clamp((2 * Math.atan(t)) / DEG, 12, 110);
    const q = (this.ctx.quality?.current ?? {}) as { terrainViewDistance?: number; viewDistance?: number };
    const view = Math.max(q.terrainViewDistance ?? 0, q.viewDistance ?? 0);
    const far = THREE.MathUtils.clamp(Math.max(c.far, view * 1.2 + Math.max(0, height) * 3.5 + 150), c.far, c.planeFar);
    const near = close ? c.near : Math.max(c.near, Math.min(1.5, this.dist * 0.01));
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
