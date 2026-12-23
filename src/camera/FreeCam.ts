import * as THREE from 'three';
import { CONFIG } from '../config';
import { len2 } from '../core/math';
import type { CameraOverride, CameraOverridePose, GameContext } from '../game/contracts';
import { camGround, critStep, smoothDampAngle, type SpringState } from './camMath';
import { castSolid } from './Occluder';

const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _t = new THREE.Vector3();
const _at = new THREE.Vector3();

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
  /**
   * FR-0001 tracking shot: the camera rides a rig on a moving subject. Rig frame = (right, up, forward) of the subject's
   * smoothed heading, around its aim point (chest). `off` = target offset, `sOff` = displayed one. The rig follows with
   * inertia (critically damped, no steady lag): it eases into his starts and stops and then sits exactly at the offset.
   */
  tracking = false;
  /** What the lens does while tracking: stay on him · stay on a fixed point · keep the framing you gave it. */
  aim: 'subject' | 'point' | 'free' = 'subject';
  private readonly off = new THREE.Vector3();
  private readonly sOff = new THREE.Vector3();
  private readonly aimPt = new THREE.Vector3();
  private readonly tkPos = new THREE.Vector3();
  private readonly tkVel = new THREE.Vector3();
  private readonly tkErr = new THREE.Vector3();
  private readonly tkErrV = new THREE.Vector3();
  private tkFirst = true;
  private tkSmooth = 0.3;
  private tkTurn = 0.9;
  private hdg = 0;
  private readonly hdgV: SpringState = { v: 0 };
  /** Wall in between: fraction of the offset the camera sits at (1 = all of it). */
  private pull = 1;
  /** The offset tween swings around the subject (angle / radius / height) instead of cutting through it. */
  private twPolar = false;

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
    this.tracking = false;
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
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return;
    if (this.tracking) this.aim = 'free';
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

  // ─────────────────────────────── tracking shot ───────────────────────────────
  /**
   * Ride on a subject: `target` = its aim point (LOCAL), `heading` = its yaw, `off` = offset in the rig frame
   * (x right, y up, z forward, from the aim point). `over` > 0 = swing there from where the camera is, else a cut.
   */
  startTrack(target: THREE.Vector3, heading: number, off: THREE.Vector3, smooth: number, turn: number, over: number): void {
    const was = this.tracking;
    this.tracking = true;
    this.aim = 'subject';
    this.tkSmooth = smooth;
    this.tkTurn = turn;
    this.vel.set(0, 0, 0);
    this.twT = -1;
    if (!was) {
      this.tkPos.copy(target);
      this.tkFirst = true;
      this.tkVel.set(0, 0, 0);
      this.tkErr.set(0, 0, 0);
      this.tkErrV.set(0, 0, 0);
      this.hdg = heading;
      this.hdgV.v = 0;
      this.pull = 1;
    }
    if (over > 0) {
      if (!was) {
        this.rotate(_t.subVectors(this.shown, this.tkPos), this.off);
        this.sOff.copy(this.off);
      }
      this.twFrom.copy(this.off);
      this.twTo.copy(off);
      this.twPolar = true;
      this.twDur = over;
      this.twT = 0;
      return;
    }
    this.off.copy(off);
    this.sOff.copy(off);
    this.pull = 1;
    this.ride(0);
    this.snapShown();
  }

  /** Let go of the subject: the camera stays where it is (a fixed shot). */
  stopTrack(): void {
    if (!this.tracking) return;
    this.tracking = false;
    this.pos.copy(this.shown);
    this.vel.set(0, 0, 0);
    this.twT = -1;
  }

  /** Horizontal distance / height over the aim point of the tracking offset. */
  get trackDist(): number {
    return len2(this.off.x, this.off.z);
  }
  get trackUp(): number {
    return this.off.y;
  }

  /** Closer / farther along the offset (k < 1 = closer). */
  dolly(k: number): void {
    const d = this.trackDist * k;
    if (d > 0.8 && d < 300) this.off.multiplyScalar(k);
  }

  /** Aim: at a fixed LOCAL point (kept while tracking), or null = back on the subject. */
  aimAt(p: THREE.Vector3 | null): void {
    if (!this.tracking) {
      if (p) this.lookAt(p);
      return;
    }
    this.aim = p ? 'point' : 'subject';
    if (p) this.aimPt.copy(p);
  }

  /**
   * One tracking frame (dt = REAL s, before anything reads the pose): the subject's aim point + heading now (null =
   * out of sight: the rig coasts to a stop), `up` = manual rise (m/s).
   */
  follow(dt: number, target: THREE.Vector3 | null, heading: number, up: number): void {
    if (!this.live || !this.tracking || !(dt > 0)) return;
    let cut = false;
    if (target) {
      _t.subVectors(target, this.tkPos);
      const d = _t.length();
      if (d > 25 && d > 3 * dt * this.tkVel.length()) {
        // teleport / respawn: cut with him, no swoop across the map
        cut = true;
        this.tkFirst = true;
        this.tkErr.set(0, 0, 0);
        this.tkErrV.set(0, 0, 0);
        this.tkVel.set(0, 0, 0);
        this.hdg = heading;
        this.hdgV.v = 0;
      } else {
        // inertia: a change of his velocity kicks the rig the other way, then it rings out (no steady lag)
        _t.multiplyScalar(1 / dt);
        if (!this.tkFirst) this.tkErrV.sub(_t).add(this.tkVel);
        this.tkFirst = false;
        this.tkVel.copy(_t);
      }
      this.tkPos.copy(target);
      const h0 = this.hdg;
      this.hdg = smoothDampAngle(h0, heading, this.hdgV, Math.max(0.02, this.tkTurn), dt);
      // the framing turns with the rig (a fixed aim point does not)
      if (this.aim !== 'point') {
        this.yaw += this.hdg - h0;
        this.sYaw += this.hdg - h0;
      }
    }
    if (this.tkSmooth > 0.01) critStep(this.tkErr, this.tkErrV, 2 / this.tkSmooth, dt);
    else {
      this.tkErr.set(0, 0, 0);
      this.tkErrV.set(0, 0, 0);
    }
    if (this.twT >= 0) {
      this.twT += dt;
      const k = this.twDur > 0 ? Math.min(1, this.twT / this.twDur) : 1;
      const s = k * k * (3 - 2 * k);
      if (this.twPolar) {
        const a = this.twFrom;
        const b = this.twTo;
        const a0 = Math.atan2(a.x, a.z);
        const an = a0 + wrapPi(Math.atan2(b.x, b.z) - a0) * s;
        const r0 = len2(a.x, a.z);
        const r = r0 + (len2(b.x, b.z) - r0) * s;
        this.off.set(Math.sin(an) * r, a.y + (b.y - a.y) * s, Math.cos(an) * r);
      } else this.off.lerpVectors(this.twFrom, this.twTo, s);
      if (k >= 1) this.twT = -1;
    }
    this.off.y += up * dt;
    const sm = this.tune().smooth;
    const a = sm > 0 ? 1 - Math.exp(-dt / sm) : 1;
    this.sOff.lerp(this.off, a);
    this.ride(dt);
    this.sYaw += wrapPi(this.yaw - this.sYaw) * a;
    this.sPitch += (this.pitch - this.sPitch) * a;
    this.sRoll += (this.roll - this.sRoll) * a;
    this.sFov += (this.fov - this.sFov) * a;
    if (cut) this.snapShown();
  }

  /** Rig → target + displayed positions (wall pull-in, ground clearance) and the aim. */
  private ride(dt: number): void {
    const t = this.tune();
    _at.addVectors(this.tkPos, this.tkErr);
    this.rotate(this.sOff, _f);
    const len = _f.length();
    if (len > 0.3) {
      _r.copy(_f).multiplyScalar(1 / len);
      const hit = castSolid(this.ctx, _at, _r, len + 0.3);
      const want = hit === null ? 1 : Math.max(Math.min(1, 0.8 / len), Math.min(1, (hit - 0.3) / len));
      if (dt <= 0) this.pull = want;
      else this.pull += (want - this.pull) * (1 - Math.exp(-dt * (want < this.pull ? 14 : 2.2)));
    }
    this.shown.copy(_at).addScaledVector(_f, this.pull);
    this.rotate(this.off, _f);
    this.pos.copy(_at).addScaledVector(_f, this.pull);
    if (!t.underground) {
      let g = this.floor(this.pos.x, this.pos.z) + t.clear;
      if (this.pos.y < g) this.pos.y = g;
      g = this.floor(this.shown.x, this.shown.z) + t.clear;
      if (this.shown.y < g) this.shown.y = g;
    }
    if (this.aim === 'subject') this.lookAt(_at);
    else if (this.aim === 'point') this.lookAt(this.aimPt);
  }

  /** Rig frame (x right, y up, z forward) ⇄ LOCAL direction (its own inverse). `out` must not be `v`. */
  private rotate(v: THREE.Vector3, out: THREE.Vector3): void {
    const s = Math.sin(this.hdg);
    const c = Math.cos(this.hdg);
    out.set(-c * v.x + s * v.z, v.y, s * v.x + c * v.z);
  }

  /** Place the camera (LOCAL) looking at `look` (LOCAL, optional); `snap` = no smoothing. */
  place(p: THREE.Vector3, look: THREE.Vector3 | null, snap: boolean): void {
    this.tracking = false;
    this.pos.copy(p);
    if (look) this.lookAt(look);
    this.twT = -1;
    this.vel.set(0, 0, 0);
    if (snap) this.snapShown();
  }

  /** Tween to `to` (LOCAL) over `seconds` real seconds (smoothstep). Tracking: the offset moves by as much. */
  moveTo(to: THREE.Vector3, seconds: number): void {
    if (this.tracking) {
      this.rotate(_t.subVectors(to, this.pos), _r);
      this.twFrom.copy(this.off);
      this.twTo.copy(this.off).add(_r);
      this.twPolar = false;
      this.twDur = Math.max(0, seconds);
      this.twT = 0;
      return;
    }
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
    this.tkPos.x -= dx;
    this.tkPos.z -= dz;
    this.aimPt.x -= dx;
    this.aimPt.z -= dz;
    if (this.tracking) return; // the tween is in the rig frame then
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
