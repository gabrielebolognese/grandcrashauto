import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { Weapons } from '../weapons/Weapons';
import type { BombCamLike } from './Bombs';

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _s = new THREE.Vector3();
const _eye = new THREE.Vector3();
const _look = new THREE.Vector3();

/**
 * P03 BOMB CAM: a camera override (F03 `cameraRig.setOverride`) that rides your newest bomb — just behind and above
 * it, looking down its fall line at the ground rushing up — follows the middle of a cluster carpet once it opens, and
 * holds 1.8 s on the blast (a slow-motion dip at the impact), then the rig blends home. Times are real seconds,
 * positions LOCAL (the rig calls shift()). No allocation per frame.
 */
export class BombCam implements CameraOverride, BombCamLike {
  readonly owner = 'jetweapons.bombcam';
  blendIn = 0.35;
  blendOut = 0.7;
  readonly shake = true;
  readonly cancellable = true;
  active = false;
  /** Ride until it hits (command) instead of only while ALT is held. */
  latched = false;
  riding: { i: number; seq: number } | null = null;
  private ride = { i: -1, seq: -1 };
  private at = new THREE.Vector3();
  private dir = new THREE.Vector3(0, -1, 0);
  private pos = new THREE.Vector3();
  private hold = -1;
  private init = false;
  private fov = 62;

  constructor(private ctx: GameContext, private w: () => Weapons | null) {}

  start(i: number, seq: number, latched: boolean): boolean {
    const rig = this.ctx.cameraRig;
    const w = this.w();
    if (!rig.setOverride || !w || !w.isLive(i, seq)) return false;
    this.ride.i = i;
    this.ride.seq = seq;
    this.riding = this.ride;
    this.latched = latched;
    this.hold = -1;
    this.init = false;
    if (!this.active) {
      this.active = true;
      rig.setOverride(this);
    }
    return true;
  }

  retarget(i: number, seq: number): void {
    this.ride.i = i;
    this.ride.seq = seq;
  }

  stop(): void {
    const was = this.active;
    this.active = false;
    this.riding = null;
    if (was && this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, this.blendOut);
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    const w = this.w();
    const P = w?.pool;
    if (!w || !P) return this.finish();
    const live = w.isLive(this.ride.i, this.ride.seq);
    if (live) {
      const i = this.ride.i;
      this.at.set(P.px[i], P.py[i], P.pz[i]);
      _v.set(P.vx[i], P.vy[i], P.vz[i]);
      if (_v.lengthSq() > 1) {
        _v.normalize();
        if (!this.init) this.dir.copy(_v);
        else this.dir.lerp(_v, 1 - Math.exp(-dt / 0.35)).normalize();
      }
      // behind and above the bomb, a little to the side: the bomb low in frame, the ground rushing up ahead
      _s.crossVectors(this.dir, UP);
      if (_s.lengthSq() < 1e-4) _s.set(1, 0, 0);
      _s.normalize();
      _eye.copy(this.at).addScaledVector(this.dir, -11).addScaledVector(UP, 4.5).addScaledVector(_s, 2.2);
      _look.copy(this.at).addScaledVector(this.dir, 40);
      this.fov = 64;
    } else {
      // it went off: hold on the blast, drifting back and up
      if (this.hold < 0) {
        this.hold = 0;
        this.ctx.game.slowMo(0.35, 0.8);
      }
      this.hold += dt;
      if (this.hold > 1.8) return this.finish();
      _eye.copy(this.pos).addScaledVector(this.dir, -14 * dt).addScaledVector(UP, 6 * dt);
      _look.copy(this.at);
      this.fov = 68;
    }
    if (!this.init) {
      this.pos.copy(_eye);
      this.init = true;
    } else this.pos.lerp(_eye, live ? 1 - Math.exp(-dt / 0.08) : 1);
    out.pos.copy(this.pos);
    _d.copy(_look).sub(this.pos);
    if (_d.lengthSq() < 1e-4) _d.set(0, -1, 0.01);
    _m.lookAt(this.pos, _look, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = this.fov;
    return true;
  }

  private finish(): boolean {
    this.active = false;
    this.riding = null;
    return false;
  }

  onEnd(): void {
    this.active = false;
    this.riding = null;
  }

  shift(dx: number, dz: number): void {
    this.at.x -= dx;
    this.at.z -= dz;
    this.pos.x -= dx;
    this.pos.z -= dz;
  }
}
