import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { HP } from './config';
import type { PuppetSlot } from './slot';

/**
 * H05 · PUPPET CAM: a camera override (F03 `cameraRig.setOverride`) that rides the newest puppet.
 *  - chase: behind / above / beside the plane (2.4 L back, 0.7 L up, 0.9 L aside, FOV 58); the offset swings with the
 *    turns, the horizon leans a little with the bank.
 *  - side: 1.5 s (game) before impact a wide side shot next to the aim point (same side as the chase: 180° rule) and
 *    slow motion 0.35 for 1.2 s (real), eased back over 0.5 s.
 *  - hold: 4 s on the fireball (slow push-in, the look rises with it), then the next flying puppet (a cut) or home
 *    (the rig blends back over 0.8 s). C / pad CAM / a camera drag end it (cancellable).
 * Times are real seconds; positions LOCAL (the rig calls shift() on originShift). No allocation per frame.
 */

type Phase = 'chase' | 'side' | 'hold';

/** What the cam asks the puppet system. */
export interface PuppetCamHost {
  /** The next puppet to watch after `after` (the soonest impact first), else null. */
  next(after: PuppetSlot | null): PuppetSlot | null;
  /** Another flying puppet about to hit (eta ≤ the side-shot lead + 0.8 s), else null. */
  soon(after: PuppetSlot): PuppetSlot | null;
}

const UP = new THREE.Vector3(0, 1, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);
const SLOW = 'heroPlanes.puppet';
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();

export class PuppetCam implements CameraOverride {
  readonly owner = 'heroPlanes.puppet';
  blendIn = 0.6;
  blendOut = 0.8;
  readonly shake = true;
  readonly cancellable = true;
  /** Our override is installed on the rig. */
  active = false;
  /** The puppet being watched. */
  slot: PuppetSlot | null = null;
  /** What the camera looks at (LOCAL): the plane, then the impact. */
  readonly focus = new THREE.Vector3();
  private phase: Phase = 'chase';
  private t = 0;
  private readonly off = new THREE.Vector3();
  private offInit = false;
  private readonly pos = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private lookInit = false;
  /** Side / hold camera position (LOCAL) and its distance from the aim (m). */
  private readonly shot = new THREE.Vector3();
  private shotR = 150;
  private fov = 58;
  /** Real seconds since the side-shot slow motion started (−1 = none). */
  private slowT = -1;

  constructor(
    private readonly ctx: GameContext,
    private readonly host: PuppetCamHost,
  ) {}

  /** Watch this puppet (a cut when another one was on screen; a blend / cut from your camera otherwise). */
  start(s: PuppetSlot): void {
    const rig = this.ctx.cameraRig;
    if (!rig.setOverride) return;
    // already riding this one (a re-aim): keep the shot
    if (this.active && this.slot === s && s.flying && this.phase === 'chase') return;
    this.slot = s;
    this.t = 0;
    this.offInit = false;
    this.lookInit = false;
    if (s.flying) this.phase = 'chase';
    else this.enterHold(s, false);
    if (!this.active) {
      const p = s.plane?.visual.root.position ?? s.hitAt;
      const d = this.ctx.engine.camera.position.distanceTo(p);
      this.blendIn = d > HP.cam.cutFar ? 0 : HP.cam.blendIn;
      this.blendOut = HP.cam.blendOut;
      this.active = true;
      rig.setOverride(this);
    }
  }

  /** Back to your camera (blend: seconds, default the config's). */
  stop(blend?: number): void {
    this.releaseSlow();
    const was = this.active;
    this.active = false;
    this.slot = null;
    if (was && this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, blend ?? HP.cam.blendOut);
  }

  /** The system freed the slot we watch: the next flying puppet, else home. */
  slotGone(s: PuppetSlot): void {
    if (this.slot !== s) return;
    const n = this.host.next(s);
    if (n && this.active) this.start(n);
    else this.stop();
  }

  // ─────────────────────────────── CameraOverride ───────────────────────────────
  pose(dt: number, out: CameraOverridePose): boolean {
    let s = this.slot;
    // gone, or let go / boarded / taken by someone else (no impact to watch): the next puppet, else home
    if (!s || !s.live || (!s.flying && s.hitReal < 0)) {
      const n = this.host.next(s);
      if (!n) return this.finish();
      this.start(n);
      s = n;
    }
    this.t += dt;
    this.stepSlow(dt);
    const C = HP.cam;
    // transitions
    if (this.phase === 'chase') {
      if (!s.flying || !s.plane) this.enterHold(s, false);
      else if (s.eta >= 0 && s.eta <= C.sideEta && s.facing > 0.9) this.enterSide(s);
    } else if (this.phase === 'side' && !s.flying) this.enterHold(s, true);
    // another puppet is about to hit: cut to it (three planes, one tower: each impact gets its own shot)
    if (this.phase === 'chase' || (this.phase === 'hold' && this.t > 1.2)) {
      const o = this.host.soon(s);
      if (o && (this.phase === 'hold' || s.eta < 0 || o.eta < s.eta - 0.5)) {
        this.start(o);
        s = o;
      }
    }
    if (this.phase === 'hold' && this.t > C.hold) {
      const n = this.host.next(s);
      if (!n) return this.finish();
      this.start(n);
      s = n;
    }
    // the pose
    if (this.phase === 'chase') this.chase(s, dt);
    else if (this.phase === 'side') this.side(s, dt);
    else this.hold(s, dt);
    out.pos.copy(this.pos);
    _m.lookAt(this.pos, this.look, UP);
    out.quat.setFromRotationMatrix(_m);
    if (this.phase === 'chase') out.quat.multiply(_q.setFromAxisAngle(AXIS_Z, -s.bank * 0.2));
    out.fov = this.fov;
    return true;
  }

  pivot(): THREE.Vector3 | null {
    return this.active ? this.focus : null;
  }

  onEnd(): void {
    // done / cancelled (C, pad CAM, a drag) / replaced (the director's shot): the puppets fly on, the 🎥 button rides again
    this.active = false;
    this.slot = null;
    this.releaseSlow();
  }

  shift(dx: number, dz: number): void {
    for (const v of [this.pos, this.look, this.shot, this.focus]) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  // ─────────────────────────────── shots ───────────────────────────────
  private chase(s: PuppetSlot, dt: number): void {
    const C = HP.cam;
    const p = s.plane;
    if (!p) return;
    const P = p.visual.root.position;
    const F = s.dir;
    const L = s.length;
    const rx = -Math.cos(s.yaw), rz = Math.sin(s.yaw);
    _v.set(-F.x * C.back * L + rx * C.side * L, -F.y * C.back * L + C.up * L, -F.z * C.back * L + rz * C.side * L);
    if (!this.offInit) {
      this.off.copy(_v);
      this.offInit = true;
    } else this.off.lerp(_v, 1 - Math.exp(-Math.max(0.1, C.swing) * dt));
    this.pos.copy(P).add(this.off);
    const g = this.floor(this.pos.x, this.pos.z);
    if (this.pos.y < g + 3) this.pos.y = g + 3;
    this.look.copy(P).addScaledVector(F, 0.6 * L);
    this.focus.copy(P);
    this.fov = C.fov;
  }

  private enterSide(s: PuppetSlot): void {
    const p = s.plane;
    if (!p) return;
    const P = p.visual.root.position;
    let ax = s.aim.x - P.x, az = s.aim.z - P.z;
    let l = Math.sqrt(ax * ax + az * az);
    if (l < 1) {
      ax = s.dir.x;
      az = s.dir.z;
      l = Math.sqrt(ax * ax + az * az) || 1;
    }
    ax /= l;
    az /= l;
    // the side the chase camera was on (180° rule)
    const rx = -az, rz = ax;
    const sgn = (this.pos.x - P.x) * rx + (this.pos.z - P.z) * rz >= 0 ? 1 : -1;
    const S = Math.max(110, 2.6 * s.length);
    this.shotR = S;
    this.shot.set(s.aim.x + rx * S * sgn - ax * 0.25 * S, s.aim.y + 0.3 * S, s.aim.z + rz * S * sgn - az * 0.25 * S);
    const g = this.floor(this.shot.x, this.shot.z);
    if (this.shot.y < g + 4) this.shot.y = g + 4;
    this.phase = 'side';
    this.t = 0;
    this.lookInit = false;
    this.startSlow();
  }

  private side(s: PuppetSlot, dt: number): void {
    const P = s.plane?.visual.root.position ?? s.hitAt;
    this.pos.copy(this.shot);
    _v.copy(s.aim).lerp(P, 0.45);
    this.smoothLook(_v, dt, 10);
    this.focus.copy(P);
    this.fov = HP.cam.sideFov;
  }

  /** After the impact: keep the side camera (keepShot), else pull back from where the camera is to frame the fireball. */
  private enterHold(s: PuppetSlot, keepShot: boolean): void {
    this.phase = 'hold';
    this.t = 0;
    if (keepShot) return;
    const S = Math.max(120, 3 * s.length);
    this.shotR = S;
    const from = this.offInit || this.lookInit ? this.pos : this.ctx.engine.camera.position;
    _v.copy(from).sub(s.hitAt);
    _v.y = Math.max(_v.y, 0.25 * _v.length());
    if (_v.lengthSq() < 1) _v.set(0, 0.4, 1);
    _v.normalize();
    this.shot.copy(s.hitAt).addScaledVector(_v, S);
    const g = this.floor(this.shot.x, this.shot.z);
    if (this.shot.y < g + 4) this.shot.y = g + 4;
    this.pos.copy(this.shot);
    this.look.copy(s.hitAt);
    this.lookInit = true;
  }

  private hold(s: PuppetSlot, dt: number): void {
    const C = HP.cam;
    const k = Math.min(1, this.t / Math.max(0.1, C.hold));
    // a slow push-in; the look rises with the fireball
    this.pos.copy(this.shot).lerp(s.hitAt, 0.08 * k);
    _v.copy(s.hitAt);
    _v.y += Math.min(0.3 * this.shotR, this.t * 18);
    this.smoothLook(_v, dt, 6);
    this.focus.copy(s.hitAt);
    this.fov = C.sideFov - 6 * k;
  }

  private smoothLook(target: THREE.Vector3, dt: number, rate: number): void {
    if (!this.lookInit) {
      this.look.copy(target);
      this.lookInit = true;
    } else this.look.lerp(target, 1 - Math.exp(-rate * dt));
  }

  private finish(): false {
    this.active = false;
    this.slot = null;
    this.releaseSlow();
    return false;
  }

  // ─────────────────────────────── slow motion (Z00 time hold) ───────────────────────────────
  private startSlow(): void {
    this.slowT = 0;
    this.ctx.game.holdTimeScale(SLOW, HP.cam.slowScale);
  }

  private stepSlow(dt: number): void {
    if (this.slowT < 0) return;
    this.slowT += dt;
    const C = HP.cam;
    if (this.slowT < C.slowHold) this.ctx.game.holdTimeScale(SLOW, C.slowScale);
    else if (this.slowT < C.slowHold + C.slowOut) {
      const k = (this.slowT - C.slowHold) / Math.max(0.05, C.slowOut);
      this.ctx.game.holdTimeScale(SLOW, C.slowScale + (1 - C.slowScale) * k * k);
    } else this.releaseSlow();
  }

  private releaseSlow(): void {
    if (this.slowT < 0) return;
    this.slowT = -1;
    this.ctx.game.holdTimeScale(SLOW, null);
  }

  private floor(x: number, z: number): number {
    let g = 0;
    try {
      const h = this.ctx.world.groundHeightAt(x, z);
      if (Number.isFinite(h)) g = h;
    } catch {
      /* no ground */
    }
    try {
      const w = this.ctx.terrain?.waterAt?.(x, z);
      if (w !== null && w !== undefined && Number.isFinite(w) && w > g) g = w;
    } catch {
      /* no water */
    }
    return g;
  }
}
