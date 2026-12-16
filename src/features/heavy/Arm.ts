import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { emitPuff } from './fxkit';
import { EXCAV, excavTips } from './geo';
import { BoxProbe, TOUCH } from './probe';

const DEG = Math.PI / 180;
/** Collision bit of a machine's tool (the bucket): the excavator carrying it ignores it, everything else is hit. */
export const G_TOOL = 1 << 9;
const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const UPV = new THREE.Vector3(0, 0.5, 0);
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _qi = new THREE.Quaternion();
const _hq = new THREE.Quaternion();
const _hp = new THREE.Vector3();
const _bq = new THREE.Quaternion();
const _rt = { x: 0, y: 0, z: 0 };
const _rt2 = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rp = { x: 0, y: 0, z: 0 };
const _rr = { x: 0, y: 0, z: 0, w: 1 };
const wrap = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};
const step = (v: number, t: number, d: number) => (v < t ? Math.min(t, v + d) : Math.max(t, v - d));

interface Chain {
  house: THREE.Matrix4;
  boom: THREE.Matrix4;
  stick: THREE.Matrix4;
  bucket: THREE.Matrix4;
}

/**
 * V04 · The excavator arm: the house slews 360° toward your aim, a 2-link IK puts the bucket where the crosshair is
 * (boom + stick, elbow up, joint rates 35°/s), FIRE digs (the bucket bites down, curls and drags back toward the cab),
 * ALT curls and lifts it, releasing dumps it. The bucket is a kinematic body (scoop = floor + back + two sides) that
 * shoves cars, props and debris and carries the chunks it scooped; it passes through buildings, which take D01 'crush'
 * every 0.1 s it moves through them (scaled by its speed: a full swing ≈ 200 dp) — facades come off chunk by chunk.
 * `machine dig N` runs N automatic strokes at the aim.
 */
export class Arm {
  slew = 0;
  boom = EXCAV.boom0;
  stick = EXCAV.stick0;
  /** Bucket curl relative to its rest pose (rad, + = closed / curled toward the cab). */
  curl = 0;
  readonly world: Chain = { house: new THREE.Matrix4(), boom: new THREE.Matrix4(), stick: new THREE.Matrix4(), bucket: new THREE.Matrix4() };
  private phys: Chain = { house: new THREE.Matrix4(), boom: new THREE.Matrix4(), stick: new THREE.Matrix4(), bucket: new THREE.Matrix4() };
  private body: RAPIER.RigidBody | null = null;
  private probe: BoxProbe;
  private digT = 0;
  private liftT = 0;
  private holdT = 0;
  private tickT = 0;
  private lastTip = new THREE.Vector3();
  private hasTip = false;
  /** The scoop body has been put at the bucket once (before that, moves are teleports). */
  private placed = false;
  speed = 0;
  hits = 0;
  /** `machine dig N`: strokes left, phase time. */
  autoDig = 0;
  private autoT = 0;
  /** Automatic strokes done: each one bites 0.9 m lower (floor by floor). */
  strokes = 0;
  private boomTip: THREE.Vector3;
  private stickTip: THREE.Vector3;
  private foot = new THREE.Vector3(EXCAV.foot.x, EXCAV.foot.y, EXCAV.foot.z);
  private ring = new THREE.Vector3(0, EXCAV.ring.y, EXCAV.ring.z);
  private houseCol: RAPIER.Collider | null;
  private houseRest = new THREE.Vector3();

  constructor(
    private ctx: GameContext,
    private fv: FleetVehicle,
  ) {
    const t = excavTips();
    this.boomTip = t.boomTip;
    this.stickTip = t.stickTip;
    this.probe = new BoxProbe(ctx, 0.75, 0.8, 0.75);
    this.houseCol = fv.extraColliders[0] ?? null;
    if (this.houseCol) {
      const tr = this.houseCol.translationWrtParent();
      if (tr) this.houseRest.set(tr.x, tr.y, tr.z);
    }
  }

  /** Kinematic scoop body + the excavator's own colliders ignore it. */
  attach(): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const b = this.fv.body;
    if (b) for (let i = 0; i < b.numColliders(); i++) b.collider(i).setCollisionGroups(groups(G.PARKED, G.ALL & ~G_TOOL));
    const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
    const grp = groups(G_TOOL, G.PROP | G.PARKED | G.DEBRIS | G.NPC);
    const add = (hx: number, hy: number, hz: number, x: number, y: number, z: number, rx = 0) => {
      _q.setFromAxisAngle(X, rx);
      const c = w.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.9).setCollisionGroups(grp),
        body,
      );
      ctx.physics.tag(c, { kind: 'misc', material: 'metal' });
    };
    // in the bucket frame (origin = the stick-tip pin): back plate, floor, two sides
    add(0.55, 0.55, 0.05, 0, -0.6, -0.25, -0.25);
    add(0.55, 0.05, 0.42, 0, -1.2, 0.12, 0.1);
    add(0.04, 0.58, 0.47, 0.55, -0.68, 0.08);
    add(0.04, 0.58, 0.47, -0.55, -0.68, 0.08);
    this.body = body;
    this.hasTip = false;
    this.placed = false;
  }

  detach(): void {
    const b = this.fv.body;
    if (b) for (let i = 0; i < b.numColliders(); i++) b.collider(i).setCollisionGroups(groups(G.PARKED, G.ALL));
    if (this.body) this.ctx.physics.removeBody(this.body);
    this.body = null;
    if (b) this.setHouseCol(0); // (a despawned excavator's colliders are gone with its body)
  }

  private setHouseCol(slew: number): void {
    const c = this.houseCol;
    if (!c) return;
    _q.setFromAxisAngle(Y, slew);
    _p.copy(this.houseRest).sub(this.ring).applyQuaternion(_q).add(this.ring);
    _rp.x = _p.x;
    _rp.y = _p.y;
    _rp.z = _p.z;
    _rr.x = _q.x;
    _rr.y = _q.y;
    _rr.z = _q.z;
    _rr.w = _q.w;
    c.setTranslationWrtParent(_rp);
    c.setRotationWrtParent(_rr);
  }

  /** Joint targets toward `aim` (LOCAL world), FIRE / ALT strokes, rate-limited (game dt). */
  fixedUpdate(dt: number, fire: boolean, alt: boolean, aim: THREE.Vector3 | null): void {
    const fv = this.fv;
    const b = fv.body;
    if (!b || fv.dead) return;
    // automatic strokes (`machine dig N`): reach 1.2 s, dig 1.4 s, lift 0.9 s, dump 0.9 s
    if (this.autoDig > 0) {
      this.autoT += dt;
      const t = this.autoT;
      fire = t > 1.2 && t < 2.6;
      alt = t >= 2.6 && t < 3.5;
      if (t > 4.4) {
        this.autoT = 0;
        this.autoDig--;
        this.strokes++;
      }
    }
    this.digT = fire ? Math.min(2.4, this.digT + dt) : Math.max(0, this.digT - dt * 1.6);
    this.liftT = alt ? Math.min(2, this.liftT + dt) : Math.max(0, this.liftT - dt * 1.2);
    this.holdT = fire || alt ? 0.7 : Math.max(0, this.holdT - dt);
    // the aim point in hull model space
    const s = fv.scale;
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _hp.set(t.x, t.y, t.z);
    _hq.set(r.x, r.y, r.z, r.w);
    let wantSlew = this.slew;
    let reach = 6.2, height = -1.2;
    if (aim) {
      _qi.copy(_hq).invert();
      _p.copy(aim).sub(_hp).applyQuaternion(_qi).multiplyScalar(1 / s);
      const dx = _p.x - this.ring.x, dz = _p.z - this.ring.z;
      if (dx * dx + dz * dz > 1) wantSlew = Math.atan2(dx, dz);
      // into the house frame (at the wanted slew), relative to the boom foot; the pin rides 1.1 m above the teeth
      const hz = dx * Math.sin(wantSlew) + dz * Math.cos(wantSlew); // forward distance along the house
      reach = hz + this.ring.z - this.foot.z - 0.5;
      height = _p.y - this.foot.y + 1.1 - (this.autoDig > 0 ? Math.min(3.5, this.strokes * 0.9) : 0);
    }
    // FIRE: bite down and drag back toward the cab; ALT: curl and lift
    reach -= this.digT * 2.1 + this.liftT * 0.6;
    height -= Math.min(0.9, this.digT * 1.2);
    height += this.liftT * 2.6;
    const Lb = EXCAV.boomLen, Ls = EXCAV.stickLen;
    let D = Math.sqrt(reach * reach + height * height);
    const Dmax = Lb + Ls - 0.08, Dmin = 2.4;
    if (D > Dmax || D < Dmin) {
      const k = (D > Dmax ? Dmax : Dmin) / Math.max(1e-3, D);
      reach *= k;
      height *= k;
      D = D > Dmax ? Dmax : Dmin;
    }
    if (reach < 1.2) reach = 1.2;
    const phi = Math.atan2(height, reach);
    const A = Math.acos(THREE.MathUtils.clamp((Lb * Lb + D * D - Ls * Ls) / (2 * Lb * D), -1, 1));
    const B = Math.acos(THREE.MathUtils.clamp((Lb * Lb + Ls * Ls - D * D) / (2 * Lb * Ls), -1, 1));
    const wantBoom = THREE.MathUtils.clamp(phi + A, -25 * DEG, 72 * DEG);
    const wantStick = THREE.MathUtils.clamp(-(Math.PI - B), -165 * DEG, -25 * DEG);
    const wantCurl = this.digT > 0.05 || this.liftT > 0.05 || this.holdT > 0 ? (this.liftT > 0.05 ? 95 : 75) * DEG : -25 * DEG;
    const rate = 35 * DEG * dt * (this.autoDig > 0 || fire ? 1.6 : 1);
    this.slew = wrap(this.slew + THREE.MathUtils.clamp(wrap(wantSlew - this.slew), -rate, rate));
    this.boom = step(this.boom, wantBoom, rate);
    this.stick = step(this.stick, wantStick, rate * 1.2);
    this.curl = step(this.curl, wantCurl, 70 * DEG * dt);
    this.setHouseCol(this.slew);
    // the scoop body follows the physics pose of the hull
    _m.compose(_hp, _hq, _s.set(s, s, s));
    this.chain(_m, this.phys);
    const body = this.body;
    if (body) {
      this.phys.bucket.decompose(_p, _bq, _v);
      // the body origin is the stick-tip pin (the bucket matrix maps model space: pin = bucket × stickTip)
      _p.copy(this.stickTip).applyMatrix4(this.phys.bucket);
      // first step / a teleport (reset, place, origin shift): put it there (a kinematic move would carry that speed)
      const cur = body.translation(_rt2);
      const jump = !this.placed || (cur.x - _p.x) * (cur.x - _p.x) + (cur.y - _p.y) * (cur.y - _p.y) + (cur.z - _p.z) * (cur.z - _p.z) > 25;
      if (jump) {
        body.setTranslation(_p, false);
        body.setRotation(_bq, false);
        this.placed = true;
        this.hasTip = false;
      } else {
        body.setNextKinematicTranslation(_p);
        body.setNextKinematicRotation(_bq);
      }
      // swept speed of the bucket (teeth region)
      _v.set(0, -0.8, 0.3).applyQuaternion(_bq).add(_p);
      if (this.hasTip) {
        const d = _v.distanceTo(this.lastTip);
        this.speed += ((d > 30 ? 0 : d / dt) - this.speed) * Math.min(1, dt * 12);
      }
      this.lastTip.copy(_v);
      this.hasTip = true;
      this.tickT += dt;
      if (this.tickT >= 0.1) {
        this.tickT = 0;
        this.sweep(_v, _bq, b);
      }
    }
  }

  /** D01 crush where the moving bucket overlaps something solid. */
  private sweep(at: THREE.Vector3, rot: THREE.Quaternion, self: RAPIER.RigidBody): void {
    if (this.speed < 0.9) return;
    const touch = this.probe.test(at, rot, self);
    if (!(touch & (TOUCH.building | TOUCH.prop | TOUCH.vehicle | TOUCH.debris))) return;
    const ctx = this.ctx;
    const imp = Math.min(14, this.speed * 1.3);
    ctx.damage?.apply({ position: at, radius: 1.8, impulse: imp, kind: 'crush', source: 'heavy.bucket', sourceRef: this.fv, push: false });
    this.hits++;
    if (touch & TOUCH.building) {
      emitPuff(ctx, at, UPV, 1, 0.8, 1.8);
      try {
        ctx.fx.dust(at, 0.6, '#cfc6b8');
      } catch {
        /* fx */
      }
    }
  }

  /** house / boom / stick / bucket matrices from a hull matrix (root × scale). */
  private chain(hullM: THREE.Matrix4, out: Chain): void {
    // house = hull × T(ring) × Ry(slew) × T(−ring)
    _q.setFromAxisAngle(Y, this.slew);
    _m2.compose(this.ring, _q, _s.set(1, 1, 1));
    out.house.copy(hullM).multiply(_m2).multiply(_m2.makeTranslation(-this.ring.x, -this.ring.y, -this.ring.z));
    // boom about its foot, stick about the boom tip, bucket about the stick tip (Rx(−Δ) lifts +Z)
    pivot(out.boom, out.house, this.foot, this.boom - EXCAV.boom0);
    pivot(out.stick, out.boom, this.boomTip, this.stick - EXCAV.stick0);
    pivot(out.bucket, out.stick, this.stickTip, -this.curl);
  }

  compose(hullM: THREE.Matrix4): void {
    this.chain(hullM, this.world);
  }

  dispose(): void {
    this.detach();
  }
}

/** out = parent × T(p) × Rx(−a) × T(−p) */
function pivot(out: THREE.Matrix4, parent: THREE.Matrix4, p: THREE.Vector3, a: number): void {
  _q.setFromAxisAngle(X, -a);
  _m2.compose(p, _q, _s.set(1, 1, 1));
  out.copy(parent).multiply(_m2);
  _m2.makeTranslation(-p.x, -p.y, -p.z);
  out.multiply(_m2);
}
