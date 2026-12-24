import * as THREE from 'three';
import { CONFIG } from '../../config';
import { RAPIER, G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DamageHit } from '../damage/types';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { Cargo } from './cargo/Cargo';
import { BUCKLE_KINDS, TrailerBuckle } from './Buckle';
import { TRUCKS } from './config';
import type { TrailerSpec } from './defs';
import { leakWatch } from '../../core/leakWatch';
import { len2 } from '../../core/math';

/**
 * V03 · One trailer and its hitch. The trailer is a V01 fleet vehicle (body, raycast wheels, batch slot, D01
 * destructible) PINNED by the rig (never frozen / evicted by the fleet budget) with its brakes following the tower's
 * pedal at 70 %. The hitch is a Rapier spherical joint (fifth wheel ↔ kingpin) with contacts between the bodies ON:
 * the colliders clear each other straight ahead, a jackknife crunches the cab. It tears off past 110° at speed, on
 * 80 dp of hits at the kingpin, or when the tower explodes; G re-hitches within 2 m / 2 m/s. Unhitched slowly, the
 * landing legs come down (a support box); torn off at speed, the nose drops and drags on the road in sparks.
 * Floating origin: bodies and the joint move with core; nothing here caches world positions across frames.
 */

/** What pulls a trailer: the player's tractor, an AI tractor (V03-b) or the trailer / dolly ahead (road trains). */
export interface TowLink {
  /** The towing body now (null = gone). */
  body(): RAPIER.RigidBody | null;
  /** Fifth wheel point on it (body-local m, scale included). */
  readonly hitch: THREE.Vector3;
  /** 0..1 service brake now. */
  pedal(): number;
  /** Parking brake held: the trailer's spring brakes lock. */
  handbrake(): boolean;
  /** The tower blew up. */
  dead(): boolean;
  /** Kingpin load (kg at body z) on its springs (PlayerVehicle.setHitchLoad). */
  setLoad?(kg: number, z: number): void;
  /**
   * V05-c: the hitch can move to another body of the same tower (a buckled trailer's rear half carries its pintle):
   * a new `body()` means re-couple in place, not "the tower was replaced, let go".
   */
  readonly follows?: boolean;
}

const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _f = new THREE.Vector3();
const _f2 = new THREE.Vector3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const ZERO = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const DEG = 180 / Math.PI;

export type UnhitchWhy = 'manual' | 'jackknife' | 'torn' | 'blast' | 'gone';

export class TrailerRig {
  joint: RAPIER.ImpulseJoint | null = null;
  /** The tower's body the joint was made with (a respawned tractor is a new body). */
  towBody: RAPIER.RigidBody | null = null;
  hitched = false;
  legsDown = false;
  /** Signed hitch angle (rad, + = trailer swung to the tower's left). */
  angle = 0;
  /** Kingpin (trailer body-local m). */
  readonly kingpin = new THREE.Vector3();
  /** Static kingpin load (kg). */
  readonly kingLoad: number;
  /** The tower's body was disabled (frozen for terrain / parked while flying): re-sync when it comes back. */
  private waiting = false;
  private legs: RAPIER.Collider | null = null;
  private jackArmed = true;
  private overT = 0;
  private hitchDp = 0;
  private sparkT = 0;
  /** Seconds since the trailer was torn loose (sparks / scrape while the nose drags). */
  private looseT = 99;
  /** Called once when the trailer is destroyed (the system runs the tanker blast etc.). */
  onDeath: ((rig: TrailerRig) => void) | null = null;
  /** What it carries (cars, logs, a container), null = nothing (tanker, flatbed, dolly). */
  cargo: Cargo | null = null;
  /** V05-b: container / flatbed / log trailers buckle at the middle (two halves on a revolute joint that snaps), null = can't. */
  buckle: TrailerBuckle | null = null;
  /** FR-0023: a runaway rig ploughs on: hits neither shear the hitch nor break the trailer's back. */
  armored = false;

  constructor(
    readonly ctx: GameContext,
    readonly spec: TrailerSpec,
    readonly fv: FleetVehicle,
    public link: TowLink | null,
  ) {
    const s = fv.scale;
    this.kingpin.set(0, spec.kingpin.y * s, spec.kingpin.z * s);
    // static kingpin load: trailer weight × (COM − axles) / (kingpin − axles); the COM sits at body z 0
    let az = 0;
    for (const a of fv.def.axles) az += a.z;
    az = (az / Math.max(1, fv.def.axles.length)) * s;
    this.kingLoad = fv.mass * Math.max(0, Math.min(1, (0 - az) / Math.max(0.5, this.kingpin.z - az)));
    fv.onHitCb = (hit) => this.onHit(hit);
    fv.onDeathCb = () => {
      this.detach('blast');
      this.cargo?.onDeath();
      this.onDeath?.(this);
    };
    this.makeLegs();
    if (BUCKLE_KINDS.includes(spec.kind)) this.buckle = new TrailerBuckle(ctx, this);
  }

  get alive(): boolean {
    return this.fv.alive && !!this.fv.body;
  }

  /** The tower moves us: pinned, free-rolling, light damping. Loose: a parked fleet trailer on its legs. */
  private setOwned(owned: boolean): void {
    const fv = this.fv;
    fv.pinned = owned;
    if (owned) {
      fv.setAi('none');
      fv.body?.setLinearDamping(TRUCKS.hitchedDamping);
    } else {
      fv.brakeOverride = -1;
      fv.body?.setLinearDamping(0.04);
      fv.setAi('parked');
    }
  }

  // ─────────────────────────────── legs ───────────────────────────────
  private makeLegs(): void {
    const b = this.fv.body;
    if (!b) return;
    const s = this.fv.scale;
    const desc = RAPIER.ColliderDesc.cuboid(0.9 * s, 0.55 * s, 0.22 * s)
      .setTranslation(0, 0.55 * s, this.spec.legsZ * s)
      .setDensity(0)
      .setFriction(0.9)
      .setRestitution(0.05)
      .setCollisionGroups(groups(G.PARKED, G.WORLD));
    this.legs = this.ctx.physics.world.createCollider(desc, b);
    this.ctx.physics.tag(this.legs, { kind: 'parkedCar', material: 'metal', data: { fleet: this.fv.id } });
    this.setLegs(true);
  }

  setLegs(down: boolean): void {
    this.legsDown = down;
    const l = this.legs;
    if (l && l.isValid()) l.setEnabled(down);
  }

  // ─────────────────────────────── placement / hitch ───────────────────────────────
  /** Teleport the trailer straight behind the tower (kingpin on the fifth wheel), moving with it. */
  placeBehind(): boolean {
    const tb = this.link?.body();
    const fv = this.fv;
    if (!tb || !fv.body) return false;
    const t = tb.translation(_rt);
    const r = tb.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    // trailer origin = tower origin + R·hitch − R·kingpin (same orientation)
    _p.copy(this.link!.hitch).sub(this.kingpin).applyQuaternion(_q);
    _p.x += t.x;
    _p.y += t.y;
    _p.z += t.z;
    const lv = tb.linvel(_rv);
    _v.set(lv.x, lv.y, lv.z);
    this.wake();
    fv.teleport(_p, _q, _v);
    this.buckle?.resetSense(); // that velocity jump is a placement, not a crash
    this.angle = 0;
    return true;
  }

  /** Make the joint (both bodies dynamic and enabled). */
  attach(): boolean {
    const link = this.link;
    const tb = link?.body();
    const fv = this.fv;
    const rb = fv.body;
    if (!link || !tb || !rb || !fv.alive || fv.dead || !tb.isEnabled() || !tb.isDynamic()) return false;
    this.dropJoint();
    this.wake();
    if (fv.frozen) return false;
    const h = link.hitch;
    const k = this.kingpin;
    const data = RAPIER.JointData.spherical({ x: h.x, y: h.y, z: h.z }, { x: k.x, y: k.y, z: k.z });
    const j = this.ctx.physics.world.createImpulseJoint(data, tb, rb, true);
    j.setContactsEnabled(true);
    this.joint = j;
    this.towBody = tb;
    this.hitched = true;
    this.setOwned(true);
    this.setLegs(false);
    this.overT = 0;
    this.hitchDp = 0;
    this.jackArmed = true;
    this.looseT = 99;
    link.setLoad?.(this.kingLoad, h.z);
    return true;
  }

  /** Unfreeze the trailer now (the tower stands on loaded ground: no need to wait for the fleet's ground check). */
  private wake(): void {
    const fv = this.fv;
    if (!fv.frozen) return;
    fv.awaitGround = false;
    fv.unfreeze();
  }

  /** Coupled from now on (the joint is made as soon as both bodies can take it). */
  want(): void {
    this.hitched = true;
    this.setOwned(true);
    this.setLegs(false);
  }

  /** Put it behind the tower again and couple (reset, teleport). */
  rehitch(): boolean {
    this.dropJoint();
    if (!this.placeBehind()) return false;
    return this.attach();
  }

  private dropJoint(): void {
    const j = this.joint;
    this.joint = null;
    if (!j) return;
    const w = this.ctx.physics.world;
    // a removed body took its joints with it: only remove a joint that still exists
    if (j.isValid() && w.getImpulseJoint(j.handle)) w.removeImpulseJoint(j, true);
  }

  /** Unhitch (G, a tear, a blast). Slowly = landing legs down; at speed = the nose drops and drags. */
  detach(why: UnhitchWhy): void {
    if (!this.hitched) return;
    this.dropJoint();
    this.hitched = false;
    this.link?.setLoad?.(0, 0);
    const b = this.fv.body;
    const lv = b ? b.linvel(_rv) : ZERO;
    const speed = len2(lv.x, lv.z);
    const slow = speed < TRUCKS.legsSpeed && why === 'manual';
    this.setLegs(slow);
    this.fv.brakeOverride = slow ? -1 : 0;
    if (slow) this.setOwned(false);
    this.looseT = slow ? 99 : 0;
    this.kingWorld(_p);
    this.ctx.events.emit('trucks.unhitch', { position: _p.clone(), why });
    if (why !== 'manual') {
      try {
        this.ctx.fx.sparks(_p, _n, 1.2);
        this.ctx.fx.debrisBurst?.({ position: _p, velocity: _v.set(lv.x, lv.y + 2, lv.z), count: 8, size: 0.25, kind: 'metal' });
      } catch {
        /* fx not ready */
      }
      this.ctx.cameraRig.shake(0.35, 0.4);
      this.ctx.events.emit('vibrate', { pattern: [60, 30, 120] });
    }
  }

  /** No tower any more (the player left in another car, the tractor was despawned): a loose parked trailer. */
  release(): void {
    if (this.hitched) this.detach('gone');
    this.dropJoint();
    this.link?.setLoad?.(0, 0);
    this.link = null;
    this.towBody = null;
    this.waiting = false;
    const b = this.fv.body;
    const lv = b ? b.linvel(_rv) : ZERO;
    if (len2(lv.x, lv.z) < TRUCKS.legsSpeed) this.setLegs(true);
    this.setOwned(false);
  }

  /** Distance (m) between the fifth wheel and the kingpin (∞ without a tower). */
  gap(): number {
    const hw = this.hitchWorld(_p);
    if (!hw) return Infinity;
    return hw.distanceTo(this.kingWorld(_f2));
  }

  /** Kingpin in world (LOCAL) coordinates. */
  kingWorld(out: THREE.Vector3): THREE.Vector3 {
    const b = this.fv.body;
    if (!b) return out.copy(this.fv.position);
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _q2.set(r.x, r.y, r.z, r.w);
    return out.copy(this.kingpin).applyQuaternion(_q2).add(_p2.set(t.x, t.y, t.z));
  }

  /** The tower's fifth wheel in world (LOCAL) coordinates (null = no tower). */
  hitchWorld(out: THREE.Vector3): THREE.Vector3 | null {
    const tb = this.link?.body();
    if (!tb || !this.link) return null;
    const t = tb.translation(_rt);
    const r = tb.rotation(_rq);
    _q2.set(r.x, r.y, r.z, r.w);
    return out.copy(this.link.hitch).applyQuaternion(_q2).add(_p2.set(t.x, t.y, t.z));
  }

  // ─────────────────────────────── per step ───────────────────────────────
  fixedUpdate(dt: number): void {
    const fv = this.fv;
    if (!this.alive) return;
    this.buckle?.fixedUpdate(dt); // first: a crash folds it before the container's own spill check
    this.cargo?.fixedUpdate(dt);
    const link = this.link;
    if (!link) {
      this.looseT += dt;
      return;
    }
    const tb = link.body();
    if (tb && this.towBody && tb !== this.towBody && link.follows && tb.isValid() && this.hitched) {
      // V05-c: the tower buckled and its rear half carries our hitch now: couple to that half where it is
      this.dropJoint();
      this.towBody = null;
    }
    if (!tb || (this.towBody && tb !== this.towBody) || !tb.isValid()) {
      // the tractor was despawned / replaced: the trailer stays where it is
      this.release();
      return;
    }
    // the tower frozen (teleport / reset waiting for terrain, parked while the player flies) or flipping (kinematic)
    if (!tb.isEnabled() || !tb.isDynamic()) {
      if (!this.waiting) {
        this.waiting = true;
        this.dropJoint();
        fv.freeze();
      }
      return;
    }
    if (this.waiting) {
      this.waiting = false;
      this.wake();
      // came back somewhere else (reset, teleport, a flip): put it straight behind again
      if (this.hitched && this.gap() > 0.4) this.placeBehind();
    }
    if (!this.hitched) {
      this.looseT += dt;
      return;
    }
    // coupled but no joint (re-sync) or pulled apart by a teleport of the tractor: re-place and couple
    if (!this.joint || this.gap() > 3 * fv.scale) {
      if (this.gap() > 0.4) this.placeBehind();
      if (!this.attach()) return;
    }
    if (link.dead()) {
      this.detach('blast');
      return;
    }
    // brakes: 70 % of the tractor's pedal, the parking brake locks them, a stopped rig holds still
    const nW = Math.max(1, fv.def.axles.length * 2);
    const lv = tb.linvel(_rv);
    const towSpeed = len2(lv.x, lv.z);
    let k = link.handbrake() ? 1 : link.pedal() * TRUCKS.trailerBrake;
    if (towSpeed < 0.4 && k < 0.05) k = 0.35;
    fv.brakeOverride = (k * CONFIG.vehicle.brakes.decel * fv.mass * dt) / nW;
    // hitch angle (yaw of the trailer relative to the tower, flattened)
    const r = tb.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    _f.set(0, 0, 1).applyQuaternion(_q);
    const rb = fv.body!;
    const r2 = rb.rotation(_rq);
    _q2.set(r2.x, r2.y, r2.z, r2.w);
    _f2.set(0, 0, 1).applyQuaternion(_q2);
    const l1 = len2(_f.x, _f.z), l2 = len2(_f2.x, _f2.z);
    if (l1 > 0.3 && l2 > 0.3) this.angle = Math.atan2(_f.z * _f2.x - _f.x * _f2.z, _f.x * _f2.x + _f.z * _f2.z);
    const deg = Math.abs(this.angle) * DEG;
    if (this.jackArmed && deg > TRUCKS.jackDeg) {
      this.jackArmed = false;
      this.hitchWorld(_p);
      this.ctx.events.emit('trucks.jackknife', { position: _p.clone(), angle: Math.round(this.angle * DEG) });
    } else if (!this.jackArmed && deg < TRUCKS.jackRearm) this.jackArmed = true;
    // sway assist (trailer stability control): damp the trailer's yaw rate relative to the tower while it runs
    // straight-ish and nobody stands on the brakes (hard braking in a bend still jackknifes)
    const sa = TRUCKS.swayAssist;
    if (sa > 0 && deg < 30 && link.pedal() < 0.5 && !link.handbrake()) {
      const w1 = tb.angvel(_rv).y;
      const w2 = rb.angvel(_rv).y;
      const s = fv.scale;
      const L = fv.def.body.length * s, W = fv.def.body.width * s;
      const I = (fv.mass * (L * L + W * W)) / 12;
      rb.applyTorqueImpulse({ x: 0, y: -(w2 - w1) * sa * I * dt, z: 0 }, true);
    }
    // folded past 110° at speed for 0.3 s: the coupling shears
    this.overT = deg > TRUCKS.unhitchDeg && towSpeed > TRUCKS.unhitchSpeed ? this.overT + dt : 0;
    if (this.overT > TRUCKS.unhitchTime) this.detach('jackknife');
  }

  /** V05-b: the buckled rear half's interpolation sample. */
  postStep(): void {
    this.buckle?.postStep();
  }

  /** Render-rate effects: cargo locked to the trailer, a dropped nose dragging in sparks for a while. */
  update(dt: number, alpha: number): void {
    this.buckle?.update(dt, alpha);
    if (this.alive) this.cargo?.update(dt, alpha);
    if (this.hitched || this.legsDown || !this.alive || this.fv.dead || this.looseT > 12) return;
    this.sparkT -= dt;
    if (this.sparkT > 0) return;
    this.sparkT = 0.06;
    const b = this.fv.body!;
    const lv = b.linvel(_rv);
    const speed = len2(lv.x, lv.z);
    if (speed < TRUCKS.dragSparkSpeed) return;
    // the nose: front underside of the body
    const s = this.fv.scale;
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    _p.set(0, this.spec.kingpin.y * s, (this.spec.kingpin.z + 0.8) * s).applyQuaternion(_q).add(_p2.set(t.x, t.y, t.z));
    let gy = _p.y - 10;
    try {
      gy = this.ctx.world.groundHeightAt(_p.x, _p.z);
    } catch {
      /* world not ready */
    }
    if (_p.y - gy > 0.45 * s) return;
    _p.y = gy + 0.05;
    const k = Math.min(1, 0.35 + speed / 25);
    try {
      this.ctx.fx.sparks(_p, _v.set(-lv.x, 2, -lv.z).normalize(), k);
    } catch {
      /* fx */
    }
    this.ctx.events.emit('scrape', { position: _p, intensity: k * 0.8 });
  }

  private onHit(hit: DamageHit): void {
    if (this.armored) return;
    if (this.alive) this.buckle?.onHit(hit);
    if (!this.hitched || !this.alive) return;
    this.kingWorld(_p);
    if (_p.distanceTo(hit.point) > TRUCKS.hitchRadius * this.fv.scale) return;
    this.hitchDp += hit.amount;
    if (this.hitchDp >= TRUCKS.hitchDp) this.detach('torn');
  }

  /** The rig is over (trailer despawned): drop the joint and the tractor's load. */
  dispose(): void {
    leakWatch.released(this);
    this.buckle?.dispose();
    this.buckle = null;
    this.cargo?.dispose();
    this.cargo = null;
    this.dropJoint();
    if (this.hitched) this.link?.setLoad?.(0, 0);
    this.hitched = false;
    this.fv.onHitCb = null;
    this.fv.onDeathCb = null;
    this.link = null;
  }
}
