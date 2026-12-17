import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { DreadSystem, War } from './Dread';

/**
 * T7-N01 · cameras (F03 overrides, C / pad CAM cancels):
 *  - SHELL CAM: rides the lead round of a salvo over the horizon (its whistle rising), then cuts to a wide side-on
 *    shot of the fall-of-shot area for the landing (all nine shells in one frame), holds 5 s.
 *  - TURRET CAM (G): sits on the roof of the leading main turret, looking down the barrels as she trains / elevates.
 *  - WIDE: a 12 s broadside-on shot of your ship from 1.2 km.
 */

const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _v = new THREE.Vector3();

function look(out: CameraOverridePose, eye: THREE.Vector3, at: THREE.Vector3, fov: number): void {
  out.pos.copy(eye);
  _m.lookAt(eye, at, _up);
  out.quat.setFromRotationMatrix(_m);
  out.fov = fov;
}

export class ShellCam implements CameraOverride {
  readonly owner = 'dreadnought.shell';
  blendIn = 0.35;
  blendOut = 0.6;
  shake = true;
  cancellable = true;
  private seq = -1;
  /** LOCAL impact estimate */
  private readonly aim = new THREE.Vector3();
  private readonly last = new THREE.Vector3();
  private readonly from = new THREE.Vector3();
  private t = 0;
  private tof = 0;
  private wide = false;
  private whistled = false;
  active = false;

  constructor(private ctx: GameContext, private dread: DreadSystem) {}

  start(seq: number, aim: THREE.Vector3, tof: number, from: THREE.Vector3): void {
    const rig = this.ctx.cameraRig;
    if (!rig.setOverride) return;
    this.seq = seq;
    this.aim.copy(aim);
    this.from.copy(from);
    this.tof = Math.max(2, tof);
    this.t = 0;
    this.wide = false;
    this.whistled = false;
    this.active = true;
    rig.setOverride(this);
    this.ctx.ui.setCinematic?.('dreadnought.shell', true);
  }

  stop(): void {
    if (this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, this.blendOut);
    if (this.active) this.ctx.ui.setCinematic?.('dreadnought.shell', false);
    this.active = false;
  }

  shift(dx: number, dz: number): void {
    this.aim.x -= dx;
    this.aim.z -= dz;
    this.last.x -= dx;
    this.last.z -= dz;
    this.from.x -= dx;
    this.from.z -= dz;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    this.t += dt * Math.max(0.05, this.ctx.engine.timeScale ?? 1);
    const sh = this.dread.shells;
    const i = this.seq > 0 ? sh.find(this.seq) : -1;
    const left = this.tof - this.t;
    if (i >= 0) sh.posOf(i, this.last);
    if (!this.wide && (i < 0 || left < 3.2)) {
      this.wide = true;
      this.blendIn = 0;
    }
    if (!this.wide && i >= 0) {
      sh.velOf(i, _v);
      const sp = _v.length() || 1;
      _v.multiplyScalar(1 / sp);
      _a.copy(this.last).addScaledVector(_v, -38).add(_b.set(0, 7, 0));
      _b.copy(this.last).addScaledVector(_v, 260);
      look(out, _a, _b, 58);
      if (!this.whistled && left < 6) {
        this.whistled = true;
        this.dread.sound.whistle(this.aim, Math.max(0.5, left), 1);
      }
      return true;
    }
    // the wide shot: side-on to the line of fire, 900 m off, 240 m up
    _v.copy(this.aim).sub(this.from).setY(0);
    if (_v.lengthSq() < 1) _v.set(0, 0, 1);
    _v.normalize();
    _a.set(-_v.z, 0, _v.x).multiplyScalar(900).add(this.aim).addScaledVector(_v, -250);
    _a.y = this.aim.y + 240;
    _b.copy(this.aim).setY(this.aim.y + 40);
    look(out, _a, _b, 40);
    if (this.t > this.tof + 5.5) {
      if (this.active) this.ctx.ui.setCinematic?.('dreadnought.shell', false);
      this.active = false;
      return false;
    }
    return true;
  }

  onEnd(): void {
    if (this.active) this.ctx.ui.setCinematic?.('dreadnought.shell', false);
    this.active = false;
  }
}

export class TurretCam implements CameraOverride {
  readonly owner = 'dreadnought.turret';
  blendIn = 0.3;
  blendOut = 0.4;
  shake = true;
  cancellable = true;
  active = false;

  constructor(private ctx: GameContext, private dread: DreadSystem) {}

  toggle(): boolean {
    const rig = this.ctx.cameraRig;
    if (this.active) {
      this.active = false;
      if (rig.override === this) rig.setOverride?.(null, this.blendOut);
      return false;
    }
    if (!this.dread.mine || !rig.setOverride) return false;
    this.active = true;
    rig.setOverride(this);
    return true;
  }

  pose(_dt: number, out: CameraOverridePose): boolean {
    const w: War | null = this.dread.mine;
    if (!this.active || !w) {
      this.active = false;
      return false;
    }
    const m = w.mounts.find((x) => x.def.battery === 'main' && x.def.name === 'A') ?? w.mounts[0];
    if (!m) return false;
    const yawW = w.yawS + m.def.rest + m.yaw;
    const sy = Math.sin(yawW);
    const cy = Math.cos(yawW);
    _a.copy(m.local).applyMatrix4(w.M);
    _a.x -= sy * (m.def.hz + 10);
    _a.z -= cy * (m.def.hz + 10);
    _a.y += m.def.hy * 2 + 6;
    const ce = Math.cos(m.elev);
    _b.set(sy * ce, Math.sin(m.elev) * 0.6 - 0.02, cy * ce).multiplyScalar(800).add(_a);
    look(out, _a, _b, 52);
    return true;
  }

  onEnd(): void {
    this.active = false;
  }
}

export class WideCam implements CameraOverride {
  readonly owner = 'dreadnought.wide';
  blendIn = 0.5;
  blendOut = 0.6;
  shake = true;
  cancellable = true;
  private t = 0;

  constructor(private ctx: GameContext, private dread: DreadSystem) {}

  start(): boolean {
    if (!this.dread.mine || !this.ctx.cameraRig.setOverride) return false;
    this.t = 0;
    this.ctx.cameraRig.setOverride(this);
    return true;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    const w = this.dread.mine;
    this.t += dt;
    if (!w || this.t > 12) return false;
    const L = 270;
    const sx = Math.cos(w.yawS);
    const sz = -Math.sin(w.yawS);
    _a.copy(w.pos).addScaledVector(_v.set(sx, 0, sz), L * 4.2).addScaledVector(_b.set(Math.sin(w.yawS), 0, Math.cos(w.yawS)), (this.t - 6) * 25);
    _a.y = w.pos.y + 70 + this.t * 3;
    _b.copy(w.pos).setY(w.pos.y + 25);
    look(out, _a, _b, 36);
    return true;
  }
}
