import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { BodyInterpolator, G, groups } from '../../core/Physics';
import { thudSound } from '../absurd/sound';
import { CRANES } from './config';

/** Collision bit of crane bodies (bases, houses, mast segments): the hung ball / hook ignore it. */
export const G_CRANE = 1 << 11;

const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _r = new THREE.Vector3();
const _a = new THREE.Vector3();
const _s = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };

type RawJoints = { jointSetLimits?(h: number, axis: number, min: number, max: number): void };

/** Rapier's rope joint keeps its max distance as the LinX limit: change it in place (else rebuild the joint). */
export function setRopeLength(ctx: GameContext, j: RAPIER.ImpulseJoint, len: number, b1: RAPIER.RigidBody, b2: RAPIER.RigidBody, a1: RAPIER.Vector, a2: RAPIER.Vector): RAPIER.ImpulseJoint {
  const raw = (j as unknown as { rawSet?: RawJoints }).rawSet;
  if (raw && typeof raw.jointSetLimits === 'function') {
    raw.jointSetLimits(j.handle, 0, 0, len);
    return j;
  }
  const w = ctx.physics.world;
  if (w.getImpulseJoint(j.handle)) w.removeImpulseJoint(j, true);
  return w.createImpulseJoint(RAPIER.JointData.rope(len, a1, a2), b1, b2, true);
}

const ZERO = { x: 0, y: 0, z: 0 };

/**
 * Y06 · one wrecking ball (6 t steel sphere, CCD) hung by a rope joint from a kinematic sheave body at the boom tip;
 * after the cut it is a free body that rolls on and keeps hitting things. Hits = a step's sudden velocity loss →
 * D01 impact (closing speed × √(mass t)), glass, dust, sparks, shake, thud; when it broke something the ball punches
 * on through with `punch` of its speed (chunk by chunk through a facade). The chain links + hook are drawn along the
 * cable (one rope joint for stability: a 6 t ball on 40 kg links explodes the solver).
 */
export class Ball {
  body: RAPIER.RigidBody | null = null;
  private joint: RAPIER.ImpulseJoint | null = null;
  private anchor: RAPIER.RigidBody | null = null;
  /** Cable length (tip → top of the ball), m. */
  cable: number;
  free = false;
  hits = 0;
  speed = 0;
  maxSpeed = 0;
  /** Max speed since the last `markSwing()` (agent `crane stats.swing`). */
  swing = 0;
  flight = 0;
  freeT = 0;
  restT = 0;
  enabled = true;
  private hitCd = 0;
  private readonly prevV = new THREE.Vector3();
  private hasPrev = false;
  private readonly cutAt = new THREE.Vector3();
  readonly interp = new BodyInterpolator();
  /** Interpolated centre (LOCAL), written by sync(). */
  readonly pos = new THREE.Vector3();
  readonly quat = new THREE.Quaternion();
  readonly R: number;

  constructor(private ctx: GameContext, x: number, y: number, z: number, anchor: RAPIER.RigidBody | null, cable: number) {
    const B = CRANES.ball;
    this.R = B.radius;
    this.cable = cable;
    const world = ctx.physics.world;
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z).setLinearDamping(0.01).setAngularDamping(0.4).setCcdEnabled(true).setCanSleep(true)
        .setAdditionalSolverIterations(4),
    );
    const c = world.createCollider(
      RAPIER.ColliderDesc.ball(this.R).setMass(B.mass).setFriction(B.friction).setRestitution(0.12).setCollisionGroups(groups(G.DEBRIS, G.ALL & ~G_CRANE)),
      body,
    );
    ctx.physics.tag(c, { kind: 'debris', material: 'metal', data: { cranes: 'ball' } });
    this.body = body;
    if (anchor) this.hang(anchor);
    else this.free = true;
    this.interp.reset(body);
    this.pos.set(x, y, z);
  }

  hang(anchor: RAPIER.RigidBody): void {
    const b = this.body;
    if (!b) return;
    this.anchor = anchor;
    this.free = false;
    this.joint = this.ctx.physics.world.createImpulseJoint(RAPIER.JointData.rope(this.cable + this.R, ZERO, ZERO), anchor, b, true);
  }

  get attached(): boolean {
    return !!this.body && !this.free;
  }

  setCable(len: number): void {
    const B = CRANES.ball;
    len = THREE.MathUtils.clamp(len, B.cableMin, B.cableMax);
    if (Math.abs(len - this.cable) < 1e-4) return;
    this.cable = len;
    if (this.joint && this.anchor && this.body) {
      this.joint = setRopeLength(this.ctx, this.joint, len + this.R, this.anchor, this.body, ZERO, ZERO);
      this.body.wakeUp();
    }
  }

  /** Teleport the hung ball right under its anchor at the cable length, at rest. */
  settleUnder(x: number, y: number, z: number): void {
    const b = this.body;
    if (!b) return;
    b.setTranslation({ x, y: y - this.cable - this.R, z }, true);
    b.setLinvel(ZERO, true);
    b.setAngvel(ZERO, true);
    this.interp.reset(b);
    this.hasPrev = false;
  }

  markSwing(): void {
    this.swing = 0;
  }

  /** Shift held: a tangential force toward the aim (horizontal), ⟂ to the cable, in the direction of the swing. */
  pump(aim: THREE.Vector3, dt: number): void {
    const b = this.body, a = this.anchor;
    if (!b || !a || this.free) return;
    const B = CRANES.ball;
    const at = a.translation(_rt);
    _a.set(at.x, at.y, at.z);
    const bt = b.translation(_rt);
    _r.set(bt.x - _a.x, bt.y - _a.y, bt.z - _a.z);
    const rl = _r.length();
    if (rl < 1e-3) return;
    _r.multiplyScalar(1 / rl);
    _d.copy(aim).addScaledVector(_r, -aim.dot(_r));
    if (_d.lengthSq() < 1e-6) return;
    _d.normalize();
    const lv = b.linvel(_rv);
    const av = a.linvel(_rt);
    _v.set(lv.x - av.x, lv.y - av.y, lv.z - av.z);
    const s = _v.dot(_d);
    // push along the swing; at a standstill / a turning point wind up backwards first (a wall is often right ahead)
    const sign = s > 0.25 ? 1 : -1;
    if (Math.abs(s) >= B.maxSwing) return;
    const j = B.pumpN * dt;
    _imp.x = _d.x * sign * j;
    _imp.y = _d.y * sign * j;
    _imp.z = _d.z * sign * j;
    b.applyImpulse(_imp, true);
  }

  /** Remove the joint: the ball flies on with its momentum. */
  cut(): boolean {
    const b = this.body;
    if (!b || this.free) return false;
    const w = this.ctx.physics.world;
    if (this.joint && w.getImpulseJoint(this.joint.handle)) w.removeImpulseJoint(this.joint, true);
    this.joint = null;
    this.anchor = null;
    this.free = true;
    this.freeT = 0;
    this.restT = 0;
    this.flight = 0;
    const t = b.translation(_rt);
    this.cutAt.set(t.x, t.y, t.z);
    b.setAngularDamping(0.25);
    b.setLinearDamping(0.02);
    b.wakeUp();
    return true;
  }

  setEnabled(on: boolean): void {
    if (this.enabled === on || !this.body) return;
    this.enabled = on;
    if (this.ctx.physics.world.getRigidBody(this.body.handle)) this.body.setEnabled(on);
    this.hasPrev = false;
  }

  originShift(dx: number, dz: number): void {
    this.cutAt.x -= dx;
    this.cutAt.z -= dz;
    this.pos.x -= dx;
    this.pos.z -= dz;
  }

  /** false = the body is gone (despawned by someone else). */
  fixedUpdate(dt: number): boolean {
    const b = this.body;
    if (!b) return false;
    if (!this.ctx.physics.world.getRigidBody(b.handle)) {
      this.body = null;
      return false;
    }
    if (!this.enabled) return true;
    const B = CRANES.ball;
    const lv = b.linvel(_rv);
    _v.set(lv.x, lv.y, lv.z);
    if (!(_v.x === _v.x && _v.y === _v.y && _v.z === _v.z)) {
      b.setLinvel(ZERO, true);
      _v.set(0, 0, 0);
    }
    // while hung: speed relative to the tip capped (the solver stays sane)
    if (!this.free && this.anchor) {
      const av = this.anchor.linvel(_rt);
      const rx = _v.x - av.x, ry = _v.y - av.y, rz = _v.z - av.z;
      const rel = Math.sqrt(rx * rx + ry * ry + rz * rz);
      if (rel > B.maxHung) {
        const k = B.maxHung / rel;
        _v.set(av.x + rx * k, av.y + ry * k, av.z + rz * k);
        b.setLinvel({ x: _v.x, y: _v.y, z: _v.z }, true);
      }
    }
    const sp = _v.length();
    this.speed = sp;
    if (sp > this.maxSpeed) this.maxSpeed = sp;
    if (sp > this.swing) this.swing = sp;
    if (this.free) {
      this.freeT += dt;
      const t = b.translation(_rt);
      const fl = Math.sqrt((t.x - this.cutAt.x) ** 2 + (t.z - this.cutAt.z) ** 2);
      if (fl > this.flight) this.flight = fl;
      this.restT = sp < 1 ? this.restT + dt : 0;
    }
    if (this.hitCd > 0) this.hitCd -= dt;
    if (this.hasPrev && this.hitCd <= 0) {
      const pv = this.prevV;
      const loss = _a.copy(pv).sub(_v);
      const dv = loss.length();
      const pre = pv.length();
      if (dv > B.hitLoss && pre > B.hitMin) {
        this.hitCd = B.hitCd;
        this.hit(b, pv, loss.multiplyScalar(1 / dv), dv, pre);
      }
    }
    this.prevV.copy(_v);
    this.hasPrev = true;
    return true;
  }

  private hit(b: RAPIER.RigidBody, pv: THREE.Vector3, dir: THREE.Vector3, dv: number, pre: number): void {
    const ctx = this.ctx;
    const B = CRANES.ball;
    const t = b.translation(_rt);
    const at = new THREE.Vector3(t.x, t.y, t.z).addScaledVector(dir, this.R);
    const closing = Math.min(pre, dv * 1.6);
    const impulse = Math.min(B.hitCap, closing * Math.sqrt(B.mass / 1000) * B.hitK);
    this.hits++;
    let reached = 0;
    try {
      reached = ctx.damage?.apply({ position: at, radius: this.R + 1.8, impulse, kind: 'impact', source: 'cranes.ball', sourceRef: this, velocity: pv.clone(), falloff: 'smooth' }) ?? 0;
    } catch {
      reached = 0;
    }
    try {
      ctx.glass?.shatterAt(at, this.R + 2.5);
    } catch {
      /* glass optional */
    }
    ctx.fx.dust(at, Math.min(3, 0.6 + closing / 8), 0xd9d2c5);
    ctx.fx.sparks(at, _s.copy(dir).negate(), Math.min(2, closing / 10));
    thudSound(ctx, Math.min(1, closing / 22));
    const cam = ctx.engine.camera.position;
    const d = cam.distanceTo(at);
    if (d < 120) ctx.cameraRig.shake(Math.min(1, impulse / 110) * (1 - d / 120), 0.4);
    ctx.events.emit('cranes.hit', { position: at, speed: closing, impulse });
    if (closing > 14) ctx.events.emit('bigMoment', { position: at, score: Math.min(2, closing / 14), kind: 'wreckingBall', radius: 18 });
    // punch through what broke: keep `punch` of the speed
    if (reached > 0 && pre > 8 && _v.length() < pre * B.punch) {
      const k = B.punch;
      b.setLinvel({ x: pv.x * k, y: pv.y * k, z: pv.z * k }, true);
      _v.copy(pv).multiplyScalar(k);
    }
  }

  postStep(): void {
    if (this.body && this.enabled) this.interp.capture(this.body);
  }

  /** Interpolated pose → pos / quat. */
  sync(alpha: number, tmp: THREE.Object3D): void {
    if (!this.body) return;
    this.interp.apply(tmp, alpha);
    this.pos.copy(tmp.position);
    this.quat.copy(tmp.quaternion);
  }

  remove(): void {
    const w = this.ctx.physics.world;
    if (this.joint && w.getImpulseJoint(this.joint.handle)) w.removeImpulseJoint(this.joint, true);
    this.joint = null;
    this.anchor = null;
    if (this.body && w.getRigidBody(this.body.handle)) this.ctx.physics.removeBody(this.body);
    this.body = null;
  }
}
