import * as THREE from 'three';
import { CONFIG } from '../config';
import { clamp, lerp, wrapAngle, len2, DEG } from '../core/math';
import { CamPose, expK, noise1, smooth01 } from './camMath';
import type { CarFrame } from './CarFrame';

const _euler = new THREE.Euler(0, 0, 0, 'YXZ');
const _left = new THREE.Vector3();
const _loc = new THREE.Vector3();

/** Smooth max: ≥ max(a, b) everywhere, rounded over a width of ~k. */
const smax = (a: number, b: number, k: number) => (a + b + Math.sqrt((a - b) * (a - b) + k * k)) * 0.5;

/**
 * Hood camera: mounted just above the hood (auto-detected from the car's geometry). Yaw is rigid (the hood never
 * swims in view), pitch is lightly smoothed (head-like), roll is partially horizon-stabilized. Look-back cuts to a
 * tail-mounted camera. Drag = free look that eases back to forward.
 *
 * V05 popped hood (`CarFrame.hoodOpen`): the panel swings up about its rear edge, right through where this eye sits.
 * 1. The eye arcs up and back around the hinge so it always stays `hoodClear` above the panel's swing plane: the
 *    painted hood rises in front of the lens and SLAMS into the frame (never through the near plane, never seen from
 *    its single-sided underside). A fast hit on the stop = `slam` (the rig shakes + punches the lens).
 * 2. After `hoodLeanDelay` s pinned up, the driver leans out of the window: out sideways first (clears the A-pillar),
 *    then back to head height beside the mirror, a slight head tilt + wind buffeting, the raised hood a wall at the
 *    edge of the frame and the road ahead visible again. Back in once the hood drops (or tears off).
 */
export class HoodCam {
  readonly pose = new CamPose();
  /** Strength (0..1) of a hood slam against its stop this frame (0 = none); the rig turns it into shake. */
  slam = 0;
  private pitch = 0;
  private roll = 0;
  private init = false;
  private wasRear = false;
  private lookYaw = 0;
  private lookPitch = 0;
  private lookYawT = 0;
  private lookPitchT = 0;
  private idle = 99;
  private readonly eye = new THREE.Vector3();
  // popped hood
  private lean = 0;
  private leaning = false;
  private upT = 0;
  /** Last frame's hoodOpen, -1 = unknown (after a snap: no fake slam, an already raised hood starts leaned out). */
  private hPrev = -1;
  private slamCool = 0;
  private buffetT = 0;

  shift(dx: number, dz: number): void {
    this.pose.pos.x -= dx;
    this.pose.pos.z -= dz;
  }

  snap(): void {
    this.init = false;
    this.lookYaw = this.lookPitch = this.lookYawT = this.lookPitchT = 0;
    this.idle = 99;
    this.lean = 0;
    this.leaning = false;
    this.upT = 0;
    this.hPrev = -1;
    this.slam = 0;
  }

  /** 0..1 how far the view leans out of the window past a raised hood (agent state / debug). */
  get leanOut(): number {
    return this.lean;
  }

  drag(dx: number, dy: number): void {
    const s = CONFIG.camera.orbitSensitivity;
    // "Grab the world" semantics, like the orbit camera (and Street View).
    this.lookYawT = clamp(this.lookYawT + dx * s, -2.6, 2.6);
    this.lookPitchT = clamp(this.lookPitchT + dy * s, -0.5, 0.6);
    this.idle = 0;
  }

  update(f: CarFrame, dt: number, lookBack: boolean): void {
    const c = CONFIG.camera;
    const rear = lookBack;
    const lw = this.stepHood(f, dt);
    _loc.copy(rear ? f.rearEye : f.hoodEye);
    if (!rear && (f.hoodOpen > 0 || this.lean > 0)) this.hoodEyeLocal(f, lw);
    this.eye.copy(_loc).applyQuaternion(f.quat).add(f.pos);
    this.pose.pos.copy(this.eye);

    const pitchRaw = Math.asin(clamp(f.fwd.y, -1, 1));
    _left.set(1, 0, 0).applyQuaternion(f.quat);
    const rollRaw = -Math.asin(clamp(_left.y, -1, 1)) * (1 - c.hoodStabilize);
    if (!this.init || rear !== this.wasRear) {
      this.pitch = pitchRaw;
      this.roll = rollRaw;
      this.init = true;
    } else {
      this.pitch += (pitchRaw - this.pitch) * expK(c.hoodSmooth, dt);
      this.roll += wrapAngle(rollRaw - this.roll) * expK(c.hoodSmooth * 0.7, dt);
    }
    this.wasRear = rear;

    // Free look eases back after a pause.
    this.idle += dt;
    if (this.idle > c.freeLookReturn) {
      this.lookYawT += (0 - this.lookYawT) * expK(3, dt);
      this.lookPitchT += (0 - this.lookPitchT) * expK(3, dt);
    }
    this.lookYaw += (this.lookYawT - this.lookYaw) * expK(12, dt);
    this.lookPitch += (this.lookPitchT - this.lookPitch) * expK(12, dt);

    // Leaning out of the window: toe in toward the road ahead, head tilted outward, buffeted by the wind.
    let yawL = 0;
    let rollL = 0;
    if (!rear && lw > 0) {
      const side = c.hoodLeanSide < 0 ? -1 : 1;
      yawL = -side * c.hoodLeanYaw * DEG * lw;
      rollL = side * c.hoodLeanRoll * DEG * lw + noise1(this.buffetT * 7, 13) * this.buffet(f, lw) * 0.8;
    }
    const yaw = f.yaw + (rear ? 0 : Math.PI) + this.lookYaw + yawL;
    const pitch = (rear ? -this.pitch : this.pitch) - c.hoodPitch + this.lookPitch;
    _euler.set(pitch, yaw, (rear ? -this.roll : this.roll) + rollL, 'YXZ');
    this.pose.quat.setFromEuler(_euler);
    this.pose.fov = lerp(c.hoodFov, c.hoodFovMax, Math.pow(f.speedN, 1.3)) + f.boost * c.boostFov + (rear ? 0 : c.hoodLeanFov * lw);
  }

  /** Lean state + slam detection (every frame, also during look-back). Returns the eased "out of the window" weight. */
  private stepHood(f: CarFrame, dt: number): number {
    const c = CONFIG.camera;
    const h = f.hoodOpen;
    this.slam = 0;
    if (this.hPrev < 0) {
      // first look (view switched to the hood cam / car reset): a hood already pinned up = already leaning out
      if (h >= c.hoodLeanOn) {
        this.leaning = true;
        this.lean = 1;
        this.upT = c.hoodLeanDelay;
      }
      this.hPrev = h;
    } else if (dt > 0) {
      const v = (h - this.hPrev) / dt;
      this.slamCool = Math.max(0, this.slamCool - dt);
      if (h >= 0.95 && v > c.hoodSlamRate && this.slamCool <= 0) {
        this.slam = clamp(v / (c.hoodSlamRate * 5), 0.25, 1);
        this.slamCool = 0.15;
      }
      this.hPrev = h;
    }
    this.buffetT += dt;
    if (h >= c.hoodLeanOn) this.upT += dt;
    else this.upT = 0;
    if (!this.leaning && h >= c.hoodLeanOn && this.upT >= c.hoodLeanDelay) this.leaning = true;
    else if (this.leaning && h <= c.hoodLeanOff) this.leaning = false;
    const step = this.leaning ? 1 / Math.max(0.05, c.hoodLeanTime) : -1 / Math.max(0.05, c.hoodBackTime);
    this.lean = clamp(this.lean + step * dt, 0, 1);
    return smooth01((this.lean - 0.3) / 0.7);
  }

  /** Wind buffet amplitude (m) while leaning out: grows with speed. */
  private buffet(f: CarFrame, lw: number): number {
    return CONFIG.camera.hoodLeanBuffet * lw * clamp(f.hSpeed / 40, 0, 1.5);
  }

  /**
   * Rewrites `_loc` (car space, holding the normal hood eye) for a raised hood. Arc: keep the eye's angle around the
   * hinge at least `hoodClear` (as an angle at its radius) above the panel's angle θ. Every point of the hood lies on
   * or under the plane through the pivot at θ (the pivot is the panel's TOP rear edge), so that clearance is exact.
   */
  private hoodEyeLocal(f: CarFrame, lw: number): void {
    const c = CONFIG.camera;
    const P = f.hoodPivot;
    let dz = _loc.z - P.z;
    let dy = _loc.y - P.y;
    const maxDeg = CONFIG.vehicle?.damage2?.hoodMax ?? 78;
    const th = f.hoodOpen * maxDeg * DEG;
    if (th > 0 && dy > 0.03 && Math.abs(_loc.x - P.x) < f.hoodHalfW + 0.25) {
      const r = len2(dz, dy);
      const beta = Math.asin(Math.min(0.9, c.hoodClear / Math.max(0.05, r)));
      const phi0 = Math.atan2(dy, dz);
      const phi = smax(phi0, th + beta, 0.08);
      if (phi > phi0 + 1e-5) {
        dz = r * Math.cos(phi);
        dy = r * Math.sin(phi);
      }
    }
    const ax = _loc.x;
    const ay = P.y + dy;
    const az = P.z + dz;
    if (this.lean <= 0) {
      _loc.set(ax, ay, az);
      return;
    }
    // Out of the driver's window: x first (0 → 0.6 of the lean), then back + down to the head (lw = 0.3 → 1).
    const side = c.hoodLeanSide < 0 ? -1 : 1;
    const lx = side > 0 ? Math.max(f.bmax.x, P.x + f.hoodHalfW) + c.hoodLeanX : Math.min(f.bmin.x, P.x - f.hoodHalfW) - c.hoodLeanX;
    const lz = Math.max(f.bmin.z + 0.6, P.z - c.hoodLeanBack);
    const ly = P.y + c.hoodLeanUp;
    const wx = smooth01(this.lean / 0.6);
    const b = this.buffet(f, lw);
    _loc.set(
      lerp(ax, lx, wx) + (b > 0 ? noise1(this.buffetT * 9, 11) * b : 0),
      lerp(ay, ly, lw) + c.hoodLeanArc * Math.sin(Math.PI * this.lean) + (b > 0 ? noise1(this.buffetT * 11, 12) * b : 0),
      lerp(az, lz, lw),
    );
  }
}
