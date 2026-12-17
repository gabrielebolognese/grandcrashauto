import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../game/contracts';
import { camGround } from './camMath';

const DEG = Math.PI / 180;
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _eye = new THREE.Vector3();
const _at = new THREE.Vector3();

/** Tunables the owner passes in (T2-N18 reads CONFIG.features.wartable at use time). */
export interface TacticalTuning {
  hMin: number;
  hMax: number;
  /** Pitch (deg below the horizon) at hMin and at hMax. */
  pitchNear: number;
  pitchFar: number;
  fov: number;
  /** Idle orbital drift (rad/s). */
  drift: number;
}

/**
 * T2-N18 · the war table's tactical camera: a CameraOverride (owner 'wartable', exact lens) looking down at a LOCAL
 * look point from `height` m, tilted from 50° (zoomed in) to 75° (zoomed out), FOV 35°, eased height / yaw / look,
 * a slow orbital drift while idle and a tiny parallax sway. A second view, `impact`, is the ground anticipation shot
 * (low lens beside a target, looking back at what is coming) the table cuts to for a synchronised arrival.
 * REAL seconds; the owner calls `shift()` on origin shifts.
 */
export class TacticalRig implements CameraOverride {
  readonly owner = 'wartable';
  blendIn = 1.1;
  blendOut = 1.2;
  shake = true;
  cancellable = false;
  rawFov = true;
  /** Target look point (LOCAL ground) / height / yaw: input writes them. */
  readonly look = new THREE.Vector3();
  height = 900;
  yaw = 0;
  /** Extra pitch (rad) from the right stick / Q-E tilt. */
  tilt = 0;
  /** Seconds since the last input (the drift starts after 4 s). */
  idle = 0;
  /** The rig ended it (another override replaced it, a cancel): the owner leaves the table. */
  onEnd?: (reason: 'done' | 'cancel' | 'replaced') => void;
  /** Live: false ends the override (the rig blends home). */
  live = true;
  /** Ground shot: eye + look-at (LOCAL), or off. */
  impact = false;
  readonly impactEye = new THREE.Vector3();
  readonly impactAt = new THREE.Vector3();
  private readonly sLook = new THREE.Vector3();
  private sHeight = 900;
  private sYaw = 0;
  private sTilt = 0;
  private t = 0;
  private snapNext = true;
  private readonly ePos = new THREE.Vector3();
  private readonly eAt = new THREE.Vector3();
  private impactBlend = 0;

  constructor(private readonly ctx: GameContext, private readonly tune: () => TacticalTuning) {}

  snap(): void {
    this.snapNext = true;
  }

  shift(dx: number, dz: number): void {
    this.look.x -= dx;
    this.look.z -= dz;
    this.sLook.x -= dx;
    this.sLook.z -= dz;
    this.impactEye.x -= dx;
    this.impactEye.z -= dz;
    this.impactAt.x -= dx;
    this.impactAt.z -= dz;
    this.ePos.x -= dx;
    this.ePos.z -= dz;
    this.eAt.x -= dx;
    this.eAt.z -= dz;
  }

  /** Pitch (rad below the horizon) for a height. */
  pitchFor(h: number): number {
    const T = this.tune();
    const k = THREE.MathUtils.clamp(Math.log(h / T.hMin) / Math.log(T.hMax / T.hMin), 0, 1);
    return THREE.MathUtils.clamp((T.pitchNear + (T.pitchFar - T.pitchNear) * k) * DEG + this.sTilt, 25 * DEG, 89 * DEG);
  }

  /** Pan by (right, forward) metres in the yaw frame. */
  pan(right: number, fwd: number): void {
    const s = Math.sin(this.yaw), c = Math.cos(this.yaw);
    this.look.x += s * fwd - c * right;
    this.look.z += c * fwd + s * right;
    this.idle = 0;
  }

  zoom(factor: number): void {
    const T = this.tune();
    this.height = THREE.MathUtils.clamp(this.height * factor, T.hMin, T.hMax);
    this.idle = 0;
  }

  /** Displayed (smoothed) height (picking / ring sizes). */
  get shownHeight(): number {
    return this.sHeight;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    if (!this.live) return false;
    const T = this.tune();
    this.t += dt;
    this.idle += dt;
    if (this.idle > 4 && T.drift > 0) this.yaw += T.drift * dt * Math.min(1, (this.idle - 4) / 3);
    this.height = THREE.MathUtils.clamp(this.height, T.hMin, T.hMax);
    if (this.snapNext) {
      this.sLook.copy(this.look);
      this.sHeight = this.height;
      this.sYaw = this.yaw;
      this.sTilt = this.tilt;
      this.snapNext = false;
    } else {
      const k = 1 - Math.exp(-dt * 3.2);
      this.sLook.x += (this.look.x - this.sLook.x) * k;
      this.sLook.z += (this.look.z - this.sLook.z) * k;
      this.sHeight += (this.height - this.sHeight) * (1 - Math.exp(-dt * 4));
      let dy = this.yaw - this.sYaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      this.sYaw += dy * (1 - Math.exp(-dt * 5));
      this.sTilt += (this.tilt - this.sTilt) * (1 - Math.exp(-dt * 5));
    }
    const pitch = this.pitchFor(this.sHeight);
    const H = this.sHeight;
    const back = H / Math.tan(pitch);
    // ground under the look point: the table floats over hills
    const gy = camGround(this.ctx, this.sLook.x, this.sLook.z);
    if (Number.isFinite(gy)) this.sLook.y += (gy - this.sLook.y) * Math.min(1, dt * 2);
    const fx = Math.sin(this.sYaw), fz = Math.cos(this.sYaw);
    // a slow parallax sway (a model under warm light, the camera breathing)
    const sway = H * 0.012;
    _eye.set(
      this.sLook.x - fx * back + Math.sin(this.t * 0.21) * sway,
      this.sLook.y + H + Math.sin(this.t * 0.17 + 1.1) * sway * 0.5,
      this.sLook.z - fz * back + Math.cos(this.t * 0.19) * sway,
    );
    _at.copy(this.sLook);
    // the ground anticipation shot blends in / out over ~0.5 s
    this.impactBlend = THREE.MathUtils.clamp(this.impactBlend + (this.impact ? dt : -dt) * 2.2, 0, 1);
    if (this.impactBlend > 0) {
      const b = this.impactBlend * this.impactBlend * (3 - 2 * this.impactBlend);
      _eye.lerp(this.impactEye, b);
      _at.lerp(this.impactAt, b);
    }
    const gEye = camGround(this.ctx, _eye.x, _eye.z);
    if (Number.isFinite(gEye) && _eye.y < gEye + 3) _eye.y = gEye + 3;
    this.ePos.copy(_eye);
    this.eAt.copy(_at);
    out.pos.copy(_eye);
    _m.lookAt(_eye, _at, _up);
    out.quat.setFromRotationMatrix(_m);
    out.fov = this.impactBlend > 0.5 ? 50 : T.fov;
    return true;
  }

  /** Last eye position written (LOCAL). */
  get eye(): THREE.Vector3 {
    return this.ePos;
  }

  pivot(): THREE.Vector3 | null {
    return this.eAt;
  }
}
