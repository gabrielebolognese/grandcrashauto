import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len3 } from '../../core/math';
import { BodyInterpolator, G, groups, RAPIER } from '../../core/Physics';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { ShrapnelTuning } from '../../features/shrapnelcam/config';
import { castSolid } from '../Occluder';
import { bodySize, Candidates, groundAt, hitName, type Prediction, SRC_BODY, SRC_RAGDOLL } from './Candidates';

/**
 * T2-N12 · Shrapnel cam: the ride (T2). A `CameraOverride` ('shrapnel', not cancellable: the feature owns the
 * controls) that clings to one flying piece: a Rapier body (interpolated with its own BodyInterpolator, captured on
 * every physics step) or a C03 ragdoll (pointOf / frameOf with the render alpha).
 *  - chase: critically damped spring on the OFFSET from the piece (the piece never drifts out of frame), lens along
 *    the velocity with a lead, roll = a share of the piece's spin about its velocity axis
 *  - bolted: the body's pose × a mount just off the face most perpendicular to the velocity, looking out along it
 *  - side: parallel tracking 8 × size to the side
 *  Safety: one castShape ball 0.4 m from the piece to the lens per frame (static world only) + ground clamp.
 *  Hops: a 0.28 s Bézier whip from the old lens to the new piece's chase point. Everything LOCAL, origin-shift safe.
 */

export type RideMode = 'chase' | 'bolted' | 'side';
export type RideEnd = 'impact' | 'rest' | 'gone' | 'left' | 'input' | 'menu' | 'replaced' | 'time' | 'reset' | 'command';

const SAFE_GROUPS = groups(G.ALL, G.WORLD);
const NEAR_GROUPS = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
const ROT = { x: 0, y: 0, z: 0, w: 1 };
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _bt = { x: 0, y: 0, z: 0 };
const _sv = { x: 0, y: 0, z: 0 };
const _sp = { x: 0, y: 0, z: 0 };
const Y = new THREE.Vector3(0, 1, 0);
const X = new THREE.Vector3(1, 0, 0);
const Z = new THREE.Vector3(0, 0, 1);

/** The live stats of a ride (postcard numbers). */
export interface RideStats {
  kind: string;
  firstKind: string;
  /** Absolute start of the current piece's flight (x, y, z with origin offset). */
  sx: number;
  sy: number;
  sz: number;
  dist: number;
  maxSpeed: number;
  airtime: number;
  spins: number;
  hit: string;
  hops: number;
  chain: number;
  seconds: number;
}

/** The postcard (`shrapnel last`). */
export interface Postcard {
  kind: string;
  distance: number;
  maxKmh: number;
  airtime: number;
  spins: number;
  hit: string;
  hops: number;
  chain: number;
  bolted: boolean;
  seconds: number;
  ended: RideEnd;
  text: string;
}

/** The feature's hooks (sound, DOM). */
export interface RideHooks {
  onImpact(speed: number, freeze: boolean): void;
  onHop(chain: boolean): void;
  onEnd(reason: RideEnd): void;
}

export class Ride implements CameraOverride {
  readonly owner = 'shrapnel';
  blendIn = 0.22;
  blendOut = 0.8;
  shake = true;
  cancellable = false;

  active = false;
  mode: RideMode = 'chase';
  bolted = false;
  /** Ride distance multiplier (wheel). */
  distMul = 1;
  /** Mouse / stick look offsets (rad), spring back. */
  lookYaw = 0;
  lookPitch = 0;
  private lookIdle = 0;

  // ── the piece ──
  src = SRC_BODY;
  handle = -1;
  kind = 'debris';
  size = 1;
  readonly box = new Float32Array(6);
  private readonly interp = new BodyInterpolator();
  private readonly proxy = new THREE.Object3D();
  /** Interpolated pose this frame (LOCAL). */
  readonly pos = new THREE.Vector3();
  readonly quat = new THREE.Quaternion();
  /** Velocity (game m/s) + spin (rad/s about the velocity axis), from the last physics step. */
  readonly vel = new THREE.Vector3();
  private spinV = 0;
  private spinAbs = 0;
  speed = 0;
  /** Smoothed flight direction (unit). */
  private readonly dir = new THREE.Vector3(0, 0, 1);
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly side = new THREE.Vector3(1, 0, 0);
  // per-step velocity (impact detection)
  private readonly pv = new THREE.Vector3();
  private readonly cv = new THREE.Vector3();
  private readonly ragPrev = new THREE.Vector3();
  private ragPrimed = false;
  private stepImpact = -1;
  private readonly stepImpactAt = new THREE.Vector3();

  // ── prediction ──
  readonly pred: Prediction = { eta: -1, x: 0, y: 0, z: 0, hit: '' };
  private predT = 0;
  /** Game time of the prediction (eta counts down between runs). */
  private predGame = 0;

  // ── timeline ──
  clock = 0;
  game = 0;
  startClock = 0;
  impactAt = -1;
  readonly impactPos = new THREE.Vector3();
  impactSpeed = 0;
  private restT = 0;
  private timeCur = 1;
  /** User slow-mo level (1 = none). */
  level = 0.3;
  readonly stats: RideStats = { kind: '', firstKind: '', sx: 0, sy: 0, sz: 0, dist: 0, maxSpeed: 0, airtime: 0, spins: 0, hit: '', hops: 0, chain: 0, seconds: 0 };
  private endReason: RideEnd | null = null;
  private roll = 0;

  // ── camera state ──
  private readonly off = new THREE.Vector3();
  private readonly offV = new THREE.Vector3();
  private primed = false;
  readonly lastPos = new THREE.Vector3();
  readonly lastQuat = new THREE.Quaternion();
  private lastFov = 60;
  private whipT = -1;
  private readonly whipFrom = new THREE.Vector3();
  private readonly whipQ = new THREE.Quaternion();
  private whipFov = 60;
  /** Bolted mount (body frame). */
  private readonly mountP = new THREE.Vector3();
  private readonly mountQ = new THREE.Quaternion();
  private mountOk = false;
  private ball: RAPIER.Ball | null = null;
  private nearBall: RAPIER.Ball | null = null;
  private nearHit: RAPIER.Collider | null = null;
  private unsubStep: (() => void) | null = null;
  private ragAcc = 0;
  /** Game time the current piece was taken (its first steps may still carry the blast's kick). */
  private takeGame = 0;
  private readonly onNear = (c: RAPIER.Collider): boolean => {
    const p = c.parent();
    if (p && this.src === SRC_BODY && p.handle === this.handle) return true;
    this.nearHit = c;
    return false;
  };

  constructor(
    private readonly ctx: GameContext,
    private readonly cfg: ShrapnelTuning,
    private readonly cands: Candidates,
    private readonly hooks: RideHooks,
  ) {}

  /** Hook the physics step (init: the physics world exists by then). */
  attach(): void {
    this.unsubStep ??= this.ctx.physics.onPostStep((dt) => this.step(dt));
  }

  dispose(): void {
    this.unsubStep?.();
    this.unsubStep = null;
  }

  /** A chain hop is coming: keep riding past the impact linger / rest. */
  keepAlive(): void {
    if (this.endReason === 'impact' || this.endReason === 'rest') this.endReason = null;
  }

  // ─────────────────────────────── piece selection ───────────────────────────────
  /** Ride candidate slot `i` (fresh ride or a hop). False when the piece is gone already. */
  take(i: number, hop: boolean, chain = false): boolean {
    const c = this.cands;
    if (i < 0 || i >= c.n) return false;
    const { ctx } = this;
    const src = c.src[i];
    const h = c.handle[i];
    if (src === SRC_BODY) {
      const body = ctx.physics.world.getRigidBody(h);
      if (!body) return false;
      this.interp.reset(body);
      this.size = bodySize(body, this.box);
      const lv = body.linvel(_bt);
      this.cv.set(lv.x, lv.y, lv.z);
    } else {
      if (!ctx.ragdolls?.alive(h)) return false;
      this.size = 1.8;
      this.box.set([0.3, 0.9, 0.2, 0, 0, 0]);
      this.cv.set(c.vx[i], c.vy[i], c.vz[i]);
      this.ragPrimed = false;
    }
    if (hop && this.active) {
      // whip from the lens on screen
      this.whipT = 0;
      this.whipFrom.copy(this.lastPos);
      this.whipQ.copy(this.lastQuat);
      this.whipFov = this.lastFov;
      this.stats.hops += chain ? 0 : 1;
      this.hooks.onHop(chain);
    }
    this.src = src;
    this.handle = h;
    this.kind = c.kind[i];
    this.pv.copy(this.cv);
    this.vel.copy(this.cv);
    this.speed = this.cv.length();
    this.stepImpact = -1;
    this.impactAt = -1;
    this.impactSpeed = 0;
    this.restT = 0;
    this.predT = 0;
    this.pred.eta = c.eta[i];
    this.pred.x = c.ix[i];
    this.pred.y = c.iy[i];
    this.pred.z = c.iz[i];
    this.pred.hit = c.hit[i];
    this.predGame = this.game;
    this.takeGame = this.game;
    this.mountOk = false;
    this.sample(1);
    if (this.speed > 0.5) this.dir.copy(this.cv).divideScalar(this.speed);
    const o = ctx.origin.offset;
    this.stats.kind = this.kind;
    if (!this.stats.firstKind) this.stats.firstKind = this.kind;
    this.stats.sx = this.pos.x + o.x;
    this.stats.sy = this.pos.y;
    this.stats.sz = this.pos.z + o.z;
    this.stats.dist = 0;
    this.stats.hit = '';
    this.cands.rode(this.kind);
    // side mode now and then on a hop (novelty), never for the first piece
    this.mode = this.bolted ? 'bolted' : hop && Math.random() < 0.3 ? 'side' : 'chase';
    if (this.mode === 'side') this.pickSide();
    this.primed = false;
    return true;
  }

  /** Start riding (the feature already took a piece). */
  begin(): void {
    const { ctx } = this;
    this.active = true;
    this.endReason = null;
    this.clock = 0;
    this.game = 0;
    this.predGame = 0;
    this.takeGame = 0;
    this.startClock = 0;
    this.timeCur = 1;
    this.whipT = -1;
    this.lookYaw = this.lookPitch = 0;
    this.distMul = 1;
    this.roll = 0;
    const s = this.stats;
    s.hops = 0;
    s.chain = 0;
    s.maxSpeed = 0;
    s.airtime = 0;
    s.spins = 0;
    s.seconds = 0;
    s.firstKind = '';
    s.firstKind = s.kind;
    this.lastPos.copy(ctx.engine.camera.position);
    this.lastQuat.copy(ctx.engine.camera.quaternion);
    this.primed = false;
    ctx.cameraRig.setOverride?.(this);
  }

  /** Stop: release the time hold and the override (blend home). Returns the postcard. */
  finish(reason: RideEnd): Postcard {
    const { ctx } = this;
    const was = this.active;
    this.active = false;
    this.endReason = reason;
    ctx.game.holdTimeScale('shrapnel', null);
    if (was && ctx.cameraRig.override === this) ctx.cameraRig.setOverride?.(null, reason === 'menu' || reason === 'reset' ? 0 : this.blendOut);
    const s = this.stats;
    const o = ctx.origin.offset;
    const dx = this.pos.x + o.x - s.sx, dz = this.pos.z + o.z - s.sz;
    s.dist = len3(dx, this.pos.y - s.sy, dz);
    const hit = s.hit || (reason === 'rest' ? this.pred.hit || 'the ground' : reason === 'gone' ? 'oblivion' : '—');
    const kmh = Math.round(s.maxSpeed * 3.6);
    const name = s.kind ? s.kind[0].toUpperCase() + s.kind.slice(1) : 'Debris';
    let text = `${name} · ${Math.round(s.dist)} m · ${kmh} km/h · ${s.airtime.toFixed(1)} s airtime · hit: ${hit}`;
    const extra: string[] = [];
    if (this.bolted || s.spins >= 3) extra.push(`Spins: ${Math.round(s.spins)}`);
    if (s.hops) extra.push(`hops ${s.hops}`);
    if (s.chain) extra.push(`CHAIN ×${s.chain + 1}`);
    if (extra.length) text += `\n${extra.join(' · ')}`;
    this.hooks.onEnd(reason);
    return {
      kind: s.kind, distance: Math.round(s.dist), maxKmh: kmh, airtime: +s.airtime.toFixed(1), spins: Math.round(s.spins), hit,
      hops: s.hops, chain: s.chain, bolted: this.bolted, seconds: +s.seconds.toFixed(1), ended: reason, text,
    };
  }

  /** A hop whip is on screen. */
  get whipping(): boolean {
    return this.whipT >= 0;
  }

  /** Why the ride should end now (null = keep riding). Set by tick / onEnd. */
  get ended(): RideEnd | null {
    return this.endReason;
  }

  // ─────────────────────────────── sampling ───────────────────────────────
  /** Physics step: velocity change = impact (bodies + ragdolls), spin about the velocity axis. */
  private step(dt: number): void {
    if (!this.active || this.endReason) return;
    const { ctx } = this;
    if (this.src === SRC_BODY) {
      const body = ctx.physics.world.getRigidBody(this.handle);
      if (!body) return;
      this.interp.capture(body);
      const lv = body.linvel(_bt);
      this.pv.copy(this.cv);
      this.cv.set(lv.x, lv.y, lv.z);
      const av = body.angvel(_bt);
      const sp = this.cv.length();
      this.spinAbs = len3(av.x, av.y, av.z);
      this.spinV = sp > 0.5 ? (av.x * this.cv.x + av.y * this.cv.y + av.z * this.cv.z) / sp : 0;
    } else {
      const rd = ctx.ragdolls;
      if (!rd || !rd.pointOf(this.handle, 'pelvis', _v, 1)) return;
      if (!this.ragPrimed) {
        this.ragPrev.copy(_v);
        this.ragPrimed = true;
        this.ragAcc = 0;
        return;
      }
      // the verlet solver may not step with Rapier: measure over the time since the pelvis last moved
      this.ragAcc += dt;
      if (_v.distanceToSquared(this.ragPrev) < 1e-10 && this.ragAcc < 0.25) return;
      this.pv.copy(this.cv);
      this.cv.subVectors(_v, this.ragPrev).divideScalar(Math.max(1e-3, this.ragAcc));
      this.ragAcc = 0;
      this.ragPrev.copy(_v);
      this.spinV = 0;
      this.spinAbs = 0;
    }
    // a sudden velocity change = it hit something (once)
    if (this.impactAt < 0 && this.stepImpact < 0 && this.game - this.takeGame > 0.12) {
      const ps = this.pv.length();
      const dvx = this.cv.x - this.pv.x, dvy = this.cv.y - this.pv.y, dvz = this.cv.z - this.pv.z;
      const dv = len3(dvx, dvy, dvz);
      // gravity alone changes v by ~0.16 m/s per step
      if (ps > 5 && dv > Math.max(5, 0.35 * ps)) {
        this.stepImpact = ps;
        if (this.src === SRC_BODY) {
          const b = ctx.physics.world.getRigidBody(this.handle);
          const t = b?.translation(_bt);
          if (t) this.stepImpactAt.set(t.x, t.y, t.z);
        } else this.stepImpactAt.copy(this.ragPrev);
      }
    }
  }

  /** Pose of the piece at render alpha → pos / quat. False when it is gone. */
  private sample(alpha: number): boolean {
    const { ctx } = this;
    if (this.src === SRC_BODY) {
      const body = ctx.physics.world.getRigidBody(this.handle);
      if (!body) return false;
      this.interp.apply(this.proxy, alpha);
      this.pos.copy(this.proxy.position);
      this.quat.copy(this.proxy.quaternion);
      // the box centre (colliders sit off the body origin)
      _v.set(this.box[3], this.box[4], this.box[5]).applyQuaternion(this.quat);
      this.pos.add(_v);
      return Number.isFinite(this.pos.x + this.pos.y + this.pos.z);
    }
    const rd = ctx.ragdolls;
    if (!rd || !rd.frameOf(this.handle, _m, alpha)) return false;
    this.pos.setFromMatrixPosition(_m);
    this.quat.setFromRotationMatrix(_m);
    return Number.isFinite(this.pos.x + this.pos.y + this.pos.z);
  }

  // ─────────────────────────────── per frame (game side) ───────────────────────────────
  /**
   * Called from the feature's update (dt = game s, rdt = real s, alpha = render interpolation). Advances the clocks,
   * samples the piece, detects impact / rest / gone / left, re-predicts at 4 Hz and drives the time hold.
   */
  tick(dt: number, rdt: number, alpha: number, focus: THREE.Vector3 | null): void {
    if (!this.active || this.endReason) return;
    const { ctx, cfg } = this;
    this.clock += rdt;
    this.game += dt;
    this.stats.seconds = this.clock;
    if (!this.sample(alpha)) {
      this.endReason = 'gone';
      return;
    }
    this.vel.copy(this.cv);
    this.speed = this.vel.length();
    if (this.speed > this.stats.maxSpeed && this.impactAt < 0) this.stats.maxSpeed = this.speed;
    if (this.impactAt < 0) this.stats.airtime += dt;
    this.stats.spins += (this.spinAbs * dt) / (Math.PI * 2);
    // flight direction (kept while the piece is nearly still)
    if (this.speed > 1.5) {
      const k = 1 - Math.exp(-rdt * (this.impactAt < 0 ? 8 : 2));
      _v.copy(this.vel).divideScalar(this.speed);
      this.dir.lerp(_v, k).normalize();
    }
    // up = against the real gravity (T2-N11 tilts it)
    const g = ctx.physics.world.gravity;
    const gl = len3(g.x, g.y, g.z);
    if (gl > 0.1) this.up.set(-g.x / gl, -g.y / gl, -g.z / gl);
    else this.up.copy(Y);
    // roll: a share of the spin about the velocity axis, easing back to level
    this.roll += cfg.rollShare * this.spinV * dt;
    this.roll *= Math.exp(-rdt * 0.35);

    // impact (from the physics step)
    if (this.stepImpact >= 0 && this.impactAt < 0) {
      this.impactAt = this.clock;
      this.impactSpeed = this.stepImpact;
      this.impactPos.copy(this.stepImpactAt);
      this.stats.hit = this.whatHit();
      this.stepImpact = -1;
      this.hooks.onImpact(this.impactSpeed, this.impactSpeed > cfg.impactFreezeSpeed);
    }
    // re-predict at 4 Hz while flying
    if (this.impactAt < 0) {
      this.predT -= rdt;
      if (this.predT <= 0) {
        this.predT = 0.25;
        const steps = ctx.quality.level === 'low' || isPhone() ? cfg.stepsPhone : cfg.steps;
        const body = this.src === SRC_BODY ? ctx.physics.world.getRigidBody(this.handle) : null;
        let damp = 0;
        try {
          damp = body ? body.linearDamping() : 0;
        } catch {
          damp = 0;
        }
        this.cands.predict.run(this.pos.x, this.pos.y, this.pos.z, this.vel.x, this.vel.y, this.vel.z, damp, body, steps, this.pred);
        this.predGame = this.game;
      }
    }
    // rest / out of reach / too long
    if (this.speed < cfg.restSpeed) this.restT += dt;
    else this.restT = 0;
    if (this.impactAt >= 0 && this.clock - this.impactAt >= cfg.impactHold) this.endReason = 'impact';
    else if (this.restT >= cfg.restTime && this.clock > 0.6) this.endReason = 'rest';
    else if (this.clock > cfg.maxSeconds) this.endReason = 'time';
    else if (focus) {
      const dx = this.pos.x - focus.x, dz = this.pos.z - focus.z;
      if (dx * dx + dz * dz > cfg.leaveRange * cfg.leaveRange) this.endReason = 'left';
    }
    this.driveTime(rdt);
  }

  /** Game seconds until the predicted impact (counts down between predictor runs), -1 unknown. */
  get eta(): number {
    if (this.pred.eta < 0) return -1;
    return Math.max(0, this.pred.eta - (this.game - this.predGame));
  }

  /** The 'shrapnel' time hold: entry ramp, long falls faster, bullet-time approach, impact, linger. */
  private driveTime(rdt: number): void {
    const { cfg } = this;
    const base = Math.max(0.02, Math.min(1, this.level));
    let want = base;
    const eta = this.eta;
    if (this.impactAt < 0) {
      if (eta > cfg.longEta) want = Math.max(base, cfg.longScale);
      else if (eta >= 0 && eta <= cfg.approachEta && base < 1) want = Math.min(base, cfg.approachScale);
    }
    const tau = this.clock < cfg.rampIn ? cfg.rampIn / 3 : 0.12;
    this.timeCur += (want - this.timeCur) * (1 - Math.exp(-rdt / Math.max(0.01, tau)));
    this.ctx.game.holdTimeScale('shrapnel', this.timeCur >= 0.999 ? null : this.timeCur);
  }

  /** What the piece hit: the nearest collider that isn't itself, else the prediction's answer. */
  private whatHit(): string {
    const { ctx } = this;
    const world = ctx.physics.world;
    const r = Math.min(6, this.size * 0.5 + 1.2);
    this.nearBall ??= new RAPIER.Ball(1);
    this.nearBall.radius = r;
    this.nearHit = null;
    _v.copy(this.impactPos);
    try {
      world.intersectionsWithShape(_v, ROT, this.nearBall, this.onNear, undefined, NEAR_GROUPS);
    } catch {
      this.nearHit = null;
    }
    if (this.nearHit) return hitName(ctx, this.nearHit);
    const gnd = groundAt(ctx, this.impactPos.x, this.impactPos.z);
    if (this.impactPos.y - gnd < r + 0.5) return gnd <= this.waterLevel() + 0.05 ? 'the water' : 'the ground';
    return this.pred.hit || 'something';
  }

  private waterLevel(): number {
    return CONFIG.world.waterLevel;
  }

  // ─────────────────────────────── controls ───────────────────────────────
  setBolted(on: boolean): void {
    this.bolted = on;
    this.mode = on ? 'bolted' : 'chase';
    this.mountOk = false;
    this.primed = false;
  }

  look(dx: number, dy: number): void {
    this.lookYaw = clamp(this.lookYaw - dx, -2.6, 2.6);
    this.lookPitch = clamp(this.lookPitch - dy, -1.2, 1.2);
    this.lookIdle = 0;
  }

  private pickSide(): void {
    this.side.crossVectors(this.dir, this.up);
    if (this.side.lengthSq() < 1e-4) this.side.set(1, 0, 0);
    this.side.normalize();
    if (Math.random() < 0.5) this.side.negate();
  }

  // ─────────────────────────────── CameraOverride ───────────────────────────────
  pose(dt: number, out: CameraOverridePose): boolean {
    if (!this.active) return false;
    const { cfg } = this;
    const rdt = Math.min(0.1, Math.max(0, dt));
    // look offsets spring back after lookHold s
    this.lookIdle += rdt;
    if (this.lookIdle > cfg.lookHold) {
      const k = Math.exp(-rdt * cfg.lookReturn);
      this.lookYaw *= k;
      this.lookPitch *= k;
    }
    let fov: number;
    if (this.mode === 'bolted') fov = this.poseBolted(out);
    else fov = this.poseChase(rdt, out);
    // look around
    if (this.lookYaw !== 0 || this.lookPitch !== 0) {
      _q.setFromAxisAngle(this.up, this.lookYaw);
      out.quat.premultiply(_q);
      _q.setFromAxisAngle(X, this.lookPitch);
      out.quat.multiply(_q);
    }
    // hop whip: Bézier from the old lens, arcing up
    if (this.whipT >= 0) {
      this.whipT += rdt;
      const w = Math.min(1, this.whipT / Math.max(0.05, cfg.whip));
      const e = w < 0.5 ? 4 * w * w * w : 1 - Math.pow(-2 * w + 2, 3) / 2;
      const d = this.whipFrom.distanceTo(out.pos);
      _a.addVectors(this.whipFrom, out.pos).multiplyScalar(0.5).addScaledVector(this.up, d * 0.25);
      const u = 1 - e;
      _b.copy(this.whipFrom).multiplyScalar(u * u).addScaledVector(_a, 2 * u * e).addScaledVector(out.pos, e * e);
      out.pos.copy(_b);
      _q2.copy(this.whipQ).slerp(out.quat, e);
      out.quat.copy(_q2);
      fov = this.whipFov + (fov + 18 * Math.sin(Math.PI * w) - this.whipFov) * e;
      if (w >= 1) this.whipT = -1;
    }
    out.fov = fov;
    this.lastPos.copy(out.pos);
    this.lastQuat.copy(out.quat);
    this.lastFov = fov;
    return true;
  }

  /** Chase / side: spring on the offset from the piece, lens along the velocity with a lead. */
  private poseChase(rdt: number, out: CameraOverridePose): number {
    const { cfg } = this;
    const s = this.size;
    if (this.mode === 'side') {
      const d = (cfg.sideSize * s + cfg.sideBase) * this.distMul;
      _a.copy(this.side).multiplyScalar(d).addScaledVector(this.up, 1.2 + 0.3 * s);
    } else {
      const back = (cfg.distSize * s + cfg.distBase) * this.distMul;
      _a.copy(this.dir).multiplyScalar(-back).addScaledVector(this.up, cfg.upSize * s + cfg.upBase);
    }
    if (!this.primed) {
      this.off.copy(_a);
      this.offV.set(0, 0, 0);
      this.primed = true;
    } else {
      // critically damped spring, sub-stepped for stability
      const w = cfg.chaseOmega;
      let left = rdt;
      while (left > 1e-5) {
        const h = Math.min(left, 1 / 120);
        left -= h;
        this.offV.x += (w * w * (_a.x - this.off.x) - 2 * w * this.offV.x) * h;
        this.offV.y += (w * w * (_a.y - this.off.y) - 2 * w * this.offV.y) * h;
        this.offV.z += (w * w * (_a.z - this.off.z) - 2 * w * this.offV.z) * h;
        this.off.addScaledVector(this.offV, h);
      }
    }
    out.pos.copy(this.pos).add(this.off);
    this.safe(out.pos);
    // look target: along the velocity with a lead (game seconds)
    _b.copy(this.pos).addScaledVector(this.vel, this.impactAt < 0 ? cfg.lead : 0);
    if (this.mode === 'side') _b.copy(this.pos);
    lookAt(out.pos, _b, this.up, this.roll, out.quat);
    const eta = this.eta;
    const approach = this.impactAt < 0 && eta >= 0 && eta < 0.6 ? (0.6 - eta) / 0.6 : 0;
    return (this.mode === 'side' ? 50 : 62) - 8 * approach;
  }

  /** Bolted on: rigid, no smoothing: body pose × the mount. */
  private poseBolted(out: CameraOverridePose): number {
    if (!this.mountOk) this.makeMount();
    _v.copy(this.mountP).applyQuaternion(this.quat);
    // pos is the box centre; the mount is relative to it
    out.pos.copy(this.pos).add(_v);
    out.quat.copy(this.quat).multiply(this.mountQ);
    this.safe(out.pos);
    return 82;
  }

  /**
   * The mount (box-centre frame): ragdolls = on the chest looking out; bodies = just off the face most perpendicular
   * to the velocity (the one facing up most when two tie), looking out along the velocity, that face as "down".
   */
  private makeMount(): void {
    this.mountOk = true;
    if (this.src === SRC_RAGDOLL) {
      // frameOf columns: left (x), up toward the head (y), out of the chest (z)
      this.mountP.set(0, 0.35, 0.32);
      // Matrix4.lookAt(eye, target, up) = a camera at eye looking at target
      this.mountQ.setFromRotationMatrix(_m.lookAt(_a.set(0, 0, 0), _b.set(0, 0.55, 1), Y));
      return;
    }
    // velocity in the body frame
    _q.copy(this.quat).invert();
    _v.copy(this.dir).applyQuaternion(_q);
    const ax = Math.abs(_v.x), ay = Math.abs(_v.y), az = Math.abs(_v.z);
    _w.copy(this.up).applyQuaternion(_q); // world up in the body frame (sign choice)
    const n = _a.set(0, 0, 0);
    let h: number;
    if (ax <= ay && ax <= az) {
      n.x = _w.x >= 0 ? 1 : -1;
      h = this.box[0];
    } else if (ay <= az) {
      n.y = _w.y >= 0 ? 1 : -1;
      h = this.box[1];
    } else {
      n.z = _w.z >= 0 ? 1 : -1;
      h = this.box[2];
    }
    this.mountP.copy(n).multiplyScalar(h + 0.14);
    // look out along the velocity, with the face as the floor of the frame
    _b.copy(_v);
    _b.addScaledVector(n, -_b.dot(n));
    if (_b.lengthSq() < 1e-4) _b.set(n.y, n.z, n.x);
    _b.normalize();
    // pull back a little so the piece's own edge is in the frame
    this.mountP.addScaledVector(_b, -Math.min(1.5, Math.max(this.box[0], this.box[1], this.box[2]) * 0.6));
    _m.lookAt(_w.set(0, 0, 0), _b, n);
    this.mountQ.setFromRotationMatrix(_m);
  }

  /** Never inside a building: a ball from the piece to the lens, pulled in on a hit; never under the ground. */
  private safe(p: THREE.Vector3): void {
    const { ctx } = this;
    const world = ctx.physics?.world;
    _w.subVectors(p, this.pos);
    const len = _w.length();
    if (world && len > 0.3) {
      _w.divideScalar(len);
      this.ball ??= new RAPIER.Ball(0.4);
      _sp.x = this.pos.x;
      _sp.y = this.pos.y;
      _sp.z = this.pos.z;
      _sv.x = _w.x;
      _sv.y = _w.y;
      _sv.z = _w.z;
      let hit: RAPIER.ColliderShapeCastHit | null = null;
      try {
        const body = this.src === SRC_BODY ? world.getRigidBody(this.handle) : null;
        hit = world.castShape(_sp, ROT, _sv, this.ball, 0, len, false, RAPIER.QueryFilterFlags.ONLY_FIXED, SAFE_GROUPS, undefined, body ?? undefined);
      } catch {
        hit = null;
      }
      if (hit) {
        const t = Math.max(0.15, hit.time_of_impact - 0.05);
        p.copy(this.pos).addScaledVector(_w, t);
      }
    }
    const gnd = groundAt(ctx, p.x, p.z);
    if (p.y < gnd + 0.35) p.y = gnd + 0.35;
  }

  /** Doppler pass check: is there a wall within r m beside the lens (left or right)? */
  passBy(r: number): boolean {
    _w.crossVectors(this.dir, this.up);
    if (_w.lengthSq() < 1e-4) return false;
    _w.normalize();
    if (castSolid(this.ctx, this.lastPos, _w, r) !== null) return true;
    _w.negate();
    return castSolid(this.ctx, this.lastPos, _w, r) !== null;
  }

  onEnd(reason: 'done' | 'cancel' | 'replaced'): void {
    // someone else took the camera (a teleport ride, free cam, a menu's showcase): the ride is over
    if (this.active && !this.endReason) this.endReason = reason === 'replaced' ? 'replaced' : 'menu';
  }

  pivot(): THREE.Vector3 | null {
    return this.active ? this.pos : null;
  }

  shift(dx: number, dz: number): void {
    for (const v of [this.pos, this.lastPos, this.whipFrom, this.impactPos, this.stepImpactAt, this.ragPrev]) {
      v.x -= dx;
      v.z -= dz;
    }
    this.pred.x -= dx;
    this.pred.z -= dz;
  }
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

/** Camera quaternion looking from eye to target with `up`, rolled by `roll` about the view axis. */
function lookAt(eye: THREE.Vector3, target: THREE.Vector3, up: THREE.Vector3, roll: number, out: THREE.Quaternion): void {
  _v.subVectors(target, eye);
  if (_v.lengthSq() < 1e-6) return;
  _v.normalize();
  // straight up / down: borrow a horizontal up so the basis stays defined
  if (Math.abs(_v.dot(up)) > 0.985) _w.set(_v.y > 0 ? -1 : 1, 0, 0).applyQuaternion(_q2.setFromUnitVectors(Y, up));
  else _w.copy(up);
  _m.lookAt(eye, target, _w);
  out.setFromRotationMatrix(_m);
  if (roll) out.multiply(_q2.setFromAxisAngle(Z, roll));
}

let _isPhone: boolean | null = null;
function isPhone(): boolean {
  if (_isPhone === null) _isPhone = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  return _isPhone;
}
