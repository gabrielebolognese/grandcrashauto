import * as THREE from 'three';
import { CONFIG } from '../config';
import type { CameraOverride, CameraOverridePose, GameContext } from '../game/contracts';
import { camGround } from './camMath';

const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _t = new THREE.Vector3();

/** Tunables the owner passes in (G15 reads CONFIG.features.photomode at use time). */
export interface FreeCamTuning {
  /** Speed range (m/s). */
  speedMin: number;
  speedMax: number;
  /** Pose smoothing time constant (real s). */
  smooth: number;
  /** Clearance over ground / water (m). */
  clear: number;
  /** Fly under the ground / water. */
  underground: boolean;
}

/**
 * G15 · Photo free camera (noclip), plugged into the rig as a CameraOverride (F03) with an exact lens (`rawFov`):
 * the camera flies on REAL time, so it keeps moving when the world is frozen. Target pose (input moves it) + a
 * displayed pose that follows with an exponential smoothing of `smooth` s (position and angles), so mouse / stick
 * moves glide like a camera crane. Dutch roll, FOV 8–120°, speed 2–400 m/s, tweens for the video maker (`moveTo`).
 * LOCAL coordinates: the owner calls `shift()` on origin shifts. Angles: yaw = game convention (0 = +Z), pitch =
 * elevation (+ = up), roll = dutch angle (+ = clockwise on screen).
 */
export class FreeCam implements CameraOverride {
  readonly owner = 'photo';
  blendIn = 0.35;
  blendOut = 0.55;
  shake = false;
  cancellable = false;
  rawFov = true;
  live = false;
  /** Target pose (input writes it). */
  readonly pos = new THREE.Vector3();
  yaw = 0;
  pitch = -0.2;
  roll = 0;
  fov = 55;
  /** Base speed (m/s); boost ×5, slow ×0.2. */
  speed = 14;
  /** Displayed pose (smoothed). */
  readonly shown = new THREE.Vector3();
  private sYaw = 0;
  private sPitch = 0;
  private sRoll = 0;
  private sFov = 55;
  private readonly vel = new THREE.Vector3();
  /** Video-maker tween (move … over S). */
  private readonly twFrom = new THREE.Vector3();
  private readonly twTo = new THREE.Vector3();
  private twT = -1;
  private twDur = 0;

  constructor(private readonly ctx: GameContext, private readonly tune: () => FreeCamTuning) {}

  /** Take over from the camera on screen. */
  start(): void {
    const cam = this.ctx.engine.camera;
    cam.getWorldPosition(this.pos);
    cam.getWorldDirection(_f);
    this.yaw = Math.atan2(_f.x, _f.z);
    this.pitch = Math.asin(Math.max(-1, Math.min(1, _f.y)));
    this.roll = 0;
    // the rig's design FOV → our exact vertical lens (what's on screen now)
    this.fov = THREE.MathUtils.clamp(cam.fov, 8, 120);
    this.snapShown();
    this.vel.set(0, 0, 0);
    this.twT = -1;
    this.live = true;
    this.ctx.cameraRig.setOverride?.(this);
  }

  /** Re-attach after another photo override (sweep) took the rig. */
  resume(blend = 0.5): void {
    this.live = true;
    this.blendIn = blend;
    this.ctx.cameraRig.setOverride?.(this);
    this.blendIn = 0.35;
  }

  stop(blend?: number): void {
    if (!this.live) return;
    this.live = false;
    this.twT = -1;
    if (this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, blend ?? this.blendOut);
  }

  snapShown(): void {
    this.shown.copy(this.pos);
    this.sYaw = this.yaw;
    this.sPitch = this.pitch;
    this.sRoll = this.roll;
    this.sFov = this.fov;
  }

  /** View direction (target pose) into out. */
  forward(out: THREE.Vector3): THREE.Vector3 {
    const cp = Math.cos(this.pitch);
    return out.set(Math.sin(this.yaw) * cp, Math.sin(this.pitch), Math.cos(this.yaw) * cp);
  }

  /** View direction of the displayed pose. */
  shownForward(out: THREE.Vector3): THREE.Vector3 {
    const cp = Math.cos(this.sPitch);
    return out.set(Math.sin(this.sYaw) * cp, Math.sin(this.sPitch), Math.cos(this.sYaw) * cp);
  }

  /** Look in pixels (+x = turn right, +y = look down); the sensitivity narrows with the lens (telephoto = finer). */
  look(dx: number, dy: number, sens: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const k = sens * Math.max(0.12, this.fov / 60);
    this.yaw -= dx * k;
    this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch - dy * k));
  }

  /** Dutch roll (radians, clamped ±maxRoll). */
  addRoll(d: number, maxRoll: number): void {
    if (Number.isFinite(d)) this.roll = Math.max(-maxRoll, Math.min(maxRoll, this.roll + d));
  }

  setFov(f: number): void {
    if (Number.isFinite(f)) this.fov = THREE.MathUtils.clamp(f, 8, 120);
  }

  /** Floor under (x, z): ground or water surface (LOCAL), finite. */
  floor(x: number, z: number): number {
    let g = 0;
    try {
      g = camGround(this.ctx, x, z);
    } catch {
      g = 0;
    }
    if (!Number.isFinite(g)) g = 0;
    return Math.max(g, CONFIG.world.waterLevel);
  }

  /**
   * Fly one frame (dt = REAL seconds): mx / my = strafe right / forward (-1..1, along the view), up = rise − fall
   * (-1..1, world up), mul = speed multiplier (boost ×5, slow ×0.2).
   */
  fly(dt: number, mx: number, my: number, up: number, mul: number): void {
    if (!this.live || !(dt > 0)) return;
    const t = this.tune();
    if (this.twT >= 0) {
      // video-maker tween: input is ignored until it lands
      this.twT += dt;
      const k = this.twDur > 0 ? Math.min(1, this.twT / this.twDur) : 1;
      const s = k * k * (3 - 2 * k);
      this.pos.lerpVectors(this.twFrom, this.twTo, s);
      if (k >= 1) this.twT = -1;
    } else {
      const v = THREE.MathUtils.clamp(this.speed, t.speedMin, t.speedMax) * mul;
      this.forward(_f);
      _r.set(-Math.cos(this.yaw), 0, Math.sin(this.yaw));
      _t.set(0, 0, 0).addScaledVector(_f, my).addScaledVector(_r, mx);
      _t.y += up;
      const n = _t.length();
      if (n > 1) _t.multiplyScalar(1 / n);
      _t.multiplyScalar(v);
      // a short accel / brake so starts and stops are not instant (on top of the pose smoothing)
      this.vel.lerp(_t, 1 - Math.exp(-dt * 10));
      this.pos.addScaledVector(this.vel, dt);
    }
    if (!t.underground) {
      const g = this.floor(this.pos.x, this.pos.z) + t.clear;
      if (this.pos.y < g) {
        this.pos.y = g;
        if (this.vel.y < 0) this.vel.y = 0;
      }
    }
    // displayed pose follows the target (frame-rate independent)
    const a = t.smooth > 0 ? 1 - Math.exp(-dt / t.smooth) : 1;
    this.shown.lerp(this.pos, a);
    this.sYaw += wrapPi(this.yaw - this.sYaw) * a;
    this.sPitch += (this.pitch - this.sPitch) * a;
    this.sRoll += (this.roll - this.sRoll) * a;
    this.sFov += (this.fov - this.sFov) * a;
    if (!t.underground) {
      const g = this.floor(this.shown.x, this.shown.z) + t.clear;
      if (this.shown.y < g) this.shown.y = g;
    }
  }

  /** Place the camera (LOCAL) looking at `look` (LOCAL, optional); `snap` = no smoothing. */
  place(p: THREE.Vector3, look: THREE.Vector3 | null, snap: boolean): void {
    this.pos.copy(p);
    if (look) this.lookAt(look);
    this.twT = -1;
    this.vel.set(0, 0, 0);
    if (snap) this.snapShown();
  }

  /** Tween to `to` (LOCAL) over `seconds` real seconds (smoothstep). */
  moveTo(to: THREE.Vector3, seconds: number): void {
    this.twFrom.copy(this.pos);
    this.twTo.copy(to);
    this.twDur = Math.max(0, seconds);
    this.twT = 0;
  }

  get tweening(): boolean {
    return this.twT >= 0;
  }

  lookAt(p: THREE.Vector3): void {
    _t.subVectors(p, this.pos);
    if (_t.lengthSq() < 1e-6) return;
    _t.normalize();
    this.yaw = Math.atan2(_t.x, _t.z);
    this.pitch = Math.asin(Math.max(-1, Math.min(1, _t.y)));
    // the displayed yaw takes the short way round
    this.sYaw = this.yaw - wrapPi(this.yaw - this.sYaw);
  }

  /** Metres per screen pixel at distance d (touch pans). */
  metersPerPixel(d: number): number {
    const h = this.ctx.engine.renderer.domElement.clientHeight || 720;
    return (2 * Math.max(1, d) * Math.tan((this.fov * Math.PI) / 360)) / h;
  }

  pose(_dt: number, out: CameraOverridePose): boolean {
    if (!this.live) return false;
    out.pos.copy(this.shown);
    _e.set(this.sPitch, this.sYaw + Math.PI, -this.sRoll, 'YXZ');
    out.quat.setFromEuler(_e);
    out.fov = this.sFov;
    return true;
  }

  /** The rig ended it (another override replaced it): the owner cleans up. */
  onEndCb: ((reason: 'done' | 'cancel' | 'replaced') => void) | null = null;

  onEnd(reason: 'done' | 'cancel' | 'replaced'): void {
    this.live = false;
    this.onEndCb?.(reason);
  }

  /** Floating origin (the owner calls it; not the rig's `shift`, so it never runs twice). */
  originShift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.shown.x -= dx;
    this.shown.z -= dz;
    this.twFrom.x -= dx;
    this.twFrom.z -= dz;
    this.twTo.x -= dx;
    this.twTo.z -= dz;
  }
}

function wrapPi(a: number): number {
  a = (a + Math.PI) % (Math.PI * 2);
  if (a < 0) a += Math.PI * 2;
  return a - Math.PI;
}
