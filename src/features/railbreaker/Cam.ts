import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { RB } from './config';
import { ARM_Z, BOOM_Y } from './geo';
import type { BreakerCam } from './types';

const UP = new THREE.Vector3(0, 1, 0);
const _f = new THREE.Vector3();
const _l = new THREE.Vector3();
const _want = new THREE.Vector3();
const _look = new THREE.Vector3();
const _m = new THREE.Matrix4();

export const CAM_VIEWS: readonly BreakerCam[] = ['chase', 'gantry', 'side', 'tail'];

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/**
 * T6-N04 · Railbreaker camera (postCamera slot, overwrites the rig): CHASE high behind the loco (drag / right stick
 * orbits, eases back), GANTRY on the boom tip looking down the line being laid, SIDE tracking beside the loco, TAIL on
 * the last wagon looking forward along the whole train. Off the end of a CUT line the camera PINS on the lip and
 * watches the wagons go over. C (pad R3) cycles (read as a change of the core rig's mode).
 */
export class BreakerCamera {
  view: BreakerCam = 'chase';
  private yawOff = 0;
  private pitch = 0.3;
  private idle = 0;
  private trauma = 0;
  private snapNext = true;
  private readonly pos = new THREE.Vector3();
  private readonly tgt = new THREE.Vector3();
  private lastRig = '';
  /** LOCAL lip point while pinned (null = follow). */
  pin: THREE.Vector3 | null = null;
  private readonly pinPos = new THREE.Vector3();
  private readonly pinDir = new THREE.Vector3();
  private fov = 60;

  constructor(private ctx: GameContext) {}

  set(v: BreakerCam): void {
    this.view = v;
    this.snapNext = true;
  }

  snap(): void {
    this.snapNext = true;
    this.yawOff = 0;
    this.lastRig = String(this.ctx.cameraRig.mode);
  }

  shake(k: number): void {
    this.trauma = Math.min(1.2, this.trauma + k);
  }

  /** Pin on the lip: LOCAL end point + the line's direction there. */
  pinAt(p: THREE.Vector3, dirX: number, dirZ: number): void {
    this.pin = this.pinPos.copy(p);
    this.pinDir.set(dirX, 0, dirZ).normalize();
    this.snapNext = true;
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.tgt.x -= dx;
    this.tgt.z -= dz;
    if (this.pin) {
      this.pin.x -= dx;
      this.pin.z -= dz;
    }
  }

  /**
   * loco: LOCAL pose of the loco (+Z forward), tail: LOCAL pose of the last wagon on the track (or the loco), speed m/s.
   */
  update(realDt: number, lp: THREE.Vector3, lq: THREE.Quaternion, tp: THREE.Vector3, tq: THREE.Quaternion, speed: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    const rig = String(ctx.cameraRig.mode);
    if (rig !== this.lastRig) {
      if (this.lastRig) this.set(CAM_VIEWS[(CAM_VIEWS.indexOf(this.view) + 1) % CAM_VIEWS.length]);
      this.lastRig = rig;
    }
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    const looking = Math.abs(lx) + Math.abs(ly) > 0.01;
    if (looking) {
      this.yawOff = wrap(this.yawOff - lx * RB.cam.sens);
      this.pitch = THREE.MathUtils.clamp(this.pitch + ly * RB.cam.sens * 0.8, -0.1, 1.2);
      this.idle = 0;
    } else {
      this.idle += dt;
      if (this.idle > 2.5) this.yawOff *= Math.exp(-dt * 1.5);
    }
    _f.set(0, 0, 1).applyQuaternion(lq);
    _f.y = 0;
    if (_f.lengthSq() < 1e-6) _f.set(0, 0, 1);
    _f.normalize();
    _l.set(_f.z, 0, -_f.x); // left
    const heading = Math.atan2(_f.x, _f.z);
    let fovWant = RB.cam.fov + Math.min(14, speed * 0.12);
    let k = 1 - Math.exp(-dt * 6);
    if (this.pin) {
      // on the lip: beside the end of the line, a little back and up, looking over the edge
      const p = this.pin;
      _want.copy(p).addScaledVector(this.pinDir, -16).addScaledVector(_l.set(this.pinDir.z, 0, -this.pinDir.x), 22);
      _want.y = p.y + 7;
      _look.copy(p).addScaledVector(this.pinDir, 18);
      _look.y = p.y - 14;
      // drift the look toward the loco while it falls (stays framed)
      _look.lerp(lp, 0.35);
      fovWant = 64;
      k = 1 - Math.exp(-dt * 2.5);
    } else if (this.view === 'gantry') {
      _want.set(0, BOOM_Y + 1.6, ARM_Z - 3).applyQuaternion(lq).add(lp);
      _look.set(0, 0, ARM_Z + 22).applyQuaternion(lq).add(lp);
      fovWant = 70;
      k = 1;
    } else if (this.view === 'side') {
      const yaw = heading + this.yawOff;
      const sx = Math.cos(yaw), sz = -Math.sin(yaw);
      _want.copy(lp).addScaledVector(_f, -6);
      _want.x += sx * 20;
      _want.z += sz * 20;
      _want.y = lp.y + 2.6 + this.pitch * 6;
      _look.copy(lp).addScaledVector(_f, 4);
      _look.y += 2.5;
      k = 1 - Math.exp(-dt * 10);
    } else if (this.view === 'tail') {
      _f.set(0, 0, 1).applyQuaternion(tq);
      _want.copy(tp).addScaledVector(_f, -16);
      _want.y = tp.y + 6.5;
      _look.copy(lp);
      _look.y += 3;
      fovWant = 52;
      k = 1 - Math.exp(-dt * 8);
    } else {
      const yaw = heading + this.yawOff;
      const cp = Math.cos(this.pitch * 0.6);
      const d = RB.cam.dist;
      _want.set(lp.x - Math.sin(yaw) * d * cp, lp.y + RB.cam.height + this.pitch * 10, lp.z - Math.cos(yaw) * d * cp);
      _look.copy(lp).addScaledVector(_f, 10);
      _look.y += 2.5;
      k = 1 - Math.exp(-dt * 5);
    }
    // never under the ground
    try {
      const g = ctx.world.groundHeightAt(_want.x, _want.z);
      if (Number.isFinite(g) && _want.y < g + 1.6) _want.y = g + 1.6;
    } catch {
      /* none */
    }
    if (this.snapNext) {
      this.pos.copy(_want);
      this.tgt.copy(_look);
      this.snapNext = false;
    } else {
      this.pos.lerp(_want, k);
      this.tgt.lerp(_look, Math.min(1, k * 1.4));
    }
    cam.position.copy(this.pos);
    if (this.trauma > 0.001) {
      const a = this.trauma * this.trauma;
      cam.position.x += (Math.random() - 0.5) * a * 1.6;
      cam.position.y += (Math.random() - 0.5) * a * 1.2;
      cam.position.z += (Math.random() - 0.5) * a * 1.6;
      this.trauma = Math.max(0, this.trauma - dt * 1.4);
    }
    // a little speed rumble
    if (speed > 30 && !this.pin) cam.position.y += Math.sin(performance.now() * 0.05) * Math.min(0.08, (speed - 30) * 0.002);
    _m.lookAt(cam.position, this.tgt, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    this.fov += (fovWant - this.fov) * Math.min(1, dt * 3);
    if (Math.abs(cam.fov - this.fov) > 0.05 || cam.far < CONFIG.camera.far) {
      cam.fov = this.fov;
      cam.far = Math.max(cam.far, CONFIG.camera.far);
      cam.updateProjectionMatrix();
    }
  }
}
