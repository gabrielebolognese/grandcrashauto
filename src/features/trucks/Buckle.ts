import * as THREE from 'three';
import { RAPIER, G, groups, BodyInterpolator } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { len2, len3 } from '../../core/math';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import type { FleetSystem } from '../fleet/FleetSystem';
import { PART } from '../fleet/types';
import { sfxTear } from '../../vehicle/sfx';
import { TRUCKS } from './config';
import { BUCKLE, CONTAINER, FLATBED, LOGS } from './geo';
import type { TrailerRig } from './TrailerRig';

/**
 * V05-b · A container / flatbed / log trailer buckles at the middle (T6). One monster hit (a rocket, a blast, a
 * T-bone near the middle) or a hard crash at speed (the rig slams into something, the trailer's own momentum folds it)
 * breaks its back:
 *  - the trailer's body keeps the FRONT half (FleetVehicle.cutBoxes: the def boxes clipped at the fold, half the
 *    mass, the rear wheels dead and hidden, its D01 handle shrunk to the front half), still on the kingpin;
 *  - the REAR half becomes its own dynamic body (clipped def boxes + the container's rear half + one ball per wheel,
 *    low friction so it rolls, a lateral tyre grip while upright) drawn as a show-only instance of the SAME batch
 *    (geo.ts tags every piece behind the fold with BUCKLE bits: 0 new draw calls) with its OWN D01 handle (V05-c:
 *    shots dent it, enough of them char it and blow it up);
 *  - a REVOLUTE joint at the fold (hinged on the inside of the bend, so the gap opens on the outside: up-fold = the
 *    roof tears open and the cargo erupts out of it; logs leap out of the stakes, steel coils are flung and roll)
 *    holds them for `buckleHold` s while they fold into a Λ (or a sideways V for a side hit), then it snaps: the
 *    halves part, both torn ends drop and drag in sparks. A road train coupled behind a buckled flatbed stays on its
 *    rear half (TrailerRig re-couples to `rearBody`).
 * Slow-mo beat for the player's rig, director bigMoment, metal tear sounds, sparks, cardboard boxes.
 * Floating origin: bodies + the interpolator are shifted by core; the batch slot is rewritten every frame from the
 * interpolated body, the rear handle re-posed from it; nothing world-space is cached across frames.
 */

const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _o = new THREE.Object3D();
const _col = new THREE.Color();
const _m = new THREE.Matrix4();
const _half = new THREE.Vector3();
const _at = new THREE.Vector3();
const _vel0 = new THREE.Vector3();
const _lost = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);
const CARDBOARD = [0xb08850, 0xc29a62, 0x9c7646, 0xd6b47e];
/** Chassis floor (model m: the frame's top under the load) of the trailers that can buckle. */
const FLOOR: Record<string, number> = { container: CONTAINER.floor, flatbed: FLATBED.floor, logs: LOGS.floor };
/** The trailer kinds with the BUCKLE geometry (geo.ts). */
export const BUCKLE_KINDS: readonly string[] = ['container', 'flatbed', 'logs'];

export type BucklePhase = 'whole' | 'folding' | 'torn';

declare module '../../core/events' {
  interface GameEvents {
    /** V05-b: a container trailer broke its back (phase 'fold') / the fold's joint snapped (phase 'tear'). LOCAL. */
    'trucks.buckle': { position: THREE.Vector3; phase: 'fold' | 'tear' };
  }
}

export class TrailerBuckle {
  phase: BucklePhase = 'whole';
  private rear: RAPIER.RigidBody | null = null;
  private joint: RAPIER.ImpulseJoint | null = null;
  private readonly interp = new BodyInterpolator();
  private slot = -1;
  /** Wheels (batch wheel bits) that left with the rear half. */
  private rearW = 0;
  /** The fold: hinge point (body-local, scaled; the same in both bodies at the moment of the buckle). */
  private readonly hinge = new THREE.Vector3();
  private t = 0;
  private sparkT = 0;
  private slowT = 0;
  private loaded = false;
  /** The rear half's mass (kg). */
  private rearMass = 0;
  // jolt sensing (per fixed step)
  private pvx = 0;
  private pvy = 0;
  private pvz = 0;
  private primed = false;
  /** V05-c: the rear half's own D01 handle (the trailer's now covers the front half only), its centre z (scaled). */
  private handle: DestructibleHandle | null = null;
  private handleZ = 0;
  /** The rear half was destroyed: its char fades in. */
  private rearChar = -1;

  constructor(
    private ctx: GameContext,
    private rig: TrailerRig,
  ) {
    rig.fv.onRepairCb = () => this.undo();
  }

  get buckled(): boolean {
    return this.phase !== 'whole';
  }

  /** The trailer was placed somewhere (teleport, re-hitch): that velocity jump is not a crash. */
  resetSense(): void {
    this.primed = false;
  }

  /** The rear half's body (null while whole). */
  get rearBody(): RAPIER.RigidBody | null {
    return this.rear;
  }

  private get fleet(): FleetSystem | null {
    return (this.ctx.fleet as unknown as FleetSystem | undefined) ?? null;
  }

  /** The chassis floor of this trailer kind (model m). */
  private get floor(): number {
    return FLOOR[this.rig.spec.kind] ?? CONTAINER.floor;
  }

  // ─────────────────────────────── triggers ───────────────────────────────
  /** A D01 hit on the trailer: one big enough (more near the middle) breaks its back. */
  onHit(hit: DamageHit): void {
    if (this.phase !== 'whole' || hit.amount < TRUCKS.buckleDp * 0.5) return;
    const fv = this.rig.fv;
    // hits near the middle count fully, at the ends half
    _qi.copy(fv.quaternion).invert();
    _p.copy(hit.point).sub(fv.position).applyQuaternion(_qi);
    const L = (fv.def.body.length / 2) * fv.scale;
    const eff = hit.amount * (1 - 0.5 * Math.min(1, Math.abs(_p.z - BUCKLE.z * fv.scale) / Math.max(1, L)));
    const need = TRUCKS.buckleDp * Math.max(0.5, Math.pow(fv.scale, 1.5));
    if (eff >= need) this.buckle(hit.dir, Math.min(2.2, eff / need));
  }

  /** Fixed step: a hard jolt at speed folds it; the folding joint's timer; the rear half's tyre grip. */
  fixedUpdate(dt: number): void {
    const fv = this.rig.fv;
    const b = fv.body;
    if (this.phase === 'whole') {
      if (!b || fv.frozen || !fv.alive) {
        this.primed = false;
        return;
      }
      const v = b.linvel(_rv);
      if (this.primed) {
        // a crash (horizontal jolt) or a brutal slam onto the road (vertical: a ramp landing alone doesn't do it)
        const jh = len2(v.x - this.pvx, v.z - this.pvz);
        const jv = Math.abs(v.y - this.pvy);
        const jolt = Math.max(jh, jv / 2.2);
        const pre = len3(this.pvx, this.pvy, this.pvz);
        if (jolt > TRUCKS.buckleJolt && pre > TRUCKS.buckleSpeed) {
          // the trailer lost that velocity: it folds along the way it was going; a loose load keeps it (flies on)
          _lost.set(this.pvx - v.x, this.pvy - v.y, this.pvz - v.z);
          _d.copy(_lost).multiplyScalar(-1);
          this.buckle(_d.lengthSq() > 1e-4 ? _d.normalize() : null, Math.min(2, 0.7 + (jolt - TRUCKS.buckleJolt) / 6 + (pre - TRUCKS.buckleSpeed) / 25), _lost);
        }
      }
      this.pvx = v.x;
      this.pvy = v.y;
      this.pvz = v.z;
      this.primed = true;
      return;
    }
    const rb = this.rear;
    if (!rb || !rb.isValid()) return;
    if (this.phase === 'folding') {
      this.t += dt;
      if (this.t >= TRUCKS.buckleHold || !b || !this.jointAlive()) this.tear();
    }
    this.grip(rb, dt);
  }

  // ─────────────────────────────── the buckle ───────────────────────────────
  /**
   * Break the trailer's back now. `dir` = the hit / jolt direction (world; null = straight down the trailer, an
   * up-fold), `power` ≈ 0.5–2.2, `carry` = the velocity a crash just took from the trailer (a loose load keeps it).
   * false = it can't (already buckled, no body, dead, frozen).
   */
  buckle(dir: THREE.Vector3 | null, power = 1, carry: THREE.Vector3 | null = null): boolean {
    const fv = this.rig.fv;
    const body = fv.body;
    const fleet = this.fleet;
    if (this.phase !== 'whole' || !body || !fleet || !fv.alive || fv.frozen || fv.shrunk) return false;
    const { physics } = this.ctx;
    const batch = fv.batch;
    const s = fv.scale;
    const C = BUCKLE.z;
    const zs = C * s;
    const t = body.translation(_rt);
    const r = body.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    _qi.copy(_q).invert();
    const lv = body.linvel();
    const av = body.angvel();
    // fold axis: a side hit swings the middle sideways (a V seen from above), else it rises (a Λ)
    _d.set(0, 0, 0);
    if (dir) _d.copy(dir).applyQuaternion(_qi);
    const side = Math.abs(_d.x) > 0.75 * Math.max(0.2, len2(_d.y, _d.z));
    const sx = _d.x >= 0 ? 1 : -1; // the middle swings toward +x (model) for sx 1
    const cargo = this.rig.cargo;
    // the container rides its halves (a rear-half box + cardboard out of the tear); logs / coils let go (splitAt)
    this.loaded = !!cargo && cargo.loaded > 0 && this.rig.spec.kind === 'container';
    const floor = this.floor;
    // hinge on the inside of the bend: the bottom of the chassis (up-fold), the far side (side fold)
    const yBot = (floor - 0.12) * s;
    if (side) this.hinge.set(-sx * (fv.def.body.width / 2) * s, (floor + 0.1) * s, zs);
    else this.hinge.set(0, yBot, zs);

    // ── the rear half's body: the def boxes behind the fold, the container's rear half, a ball per wheel
    const rb = physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(t.x, t.y, t.z)
        .setRotation({ x: r.x, y: r.y, z: r.z, w: r.w })
        .setLinvel(lv.x, lv.y, lv.z)
        .setAngvel({ x: av.x, y: av.y, z: av.z })
        .setCcdEnabled(true)
        .setCanSleep(true)
        .setLinearDamping(0.04)
        .setAngularDamping(0.3),
    );
    const grp = groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.DEBRIS);
    const cols: number[] = [];
    const addBox = (hx: number, hy: number, hz: number, x: number, y: number, z: number): void => {
      const br = Math.min(0.08 * s, hx * 0.4, hy * 0.4, hz * 0.4);
      const c = physics.world.createCollider(
        RAPIER.ColliderDesc.roundCuboid(hx - br, hy - br, hz - br, br)
          .setTranslation(x, y, z)
          .setDensity(0)
          .setFriction(0.55)
          .setRestitution(0.1)
          .setCollisionGroups(grp),
        rb,
      );
      physics.tag(c, { kind: 'debris', material: 'metal' });
      cols.push(c.handle);
    };
    for (const bx of fv.def.colliders ?? []) {
      const z0 = bx.z - bx.hz, z1 = Math.min(bx.z + bx.hz, C);
      if (z1 - z0 < 0.1) continue;
      addBox(bx.hx * s, bx.hy * s, ((z1 - z0) / 2) * s, bx.x * s, bx.y * s, ((z0 + z1) / 2) * s);
    }
    if (this.loaded) {
      const T = CONTAINER;
      const z0 = -T.boxL / 2;
      addBox((T.boxW / 2) * s, (T.boxH / 2) * s, ((C - z0) / 2) * s, 0, (T.boxY + T.boxH / 2) * s, ((z0 + C) / 2) * s);
    }
    const ws = fv.info.wheels;
    let rearW = 0;
    for (let i = 0; i < ws.length && i < 16; i++) if (ws[i].z < C) rearW |= 1 << i;
    this.rearW = rearW;
    for (const a of fv.def.axles) {
      if (a.z >= C) continue;
      for (const sg of [1, -1]) {
        const c = physics.world.createCollider(
          RAPIER.ColliderDesc.ball(a.radius * s)
            .setTranslation(sg * a.halfTrack * s, a.radius * s, a.z * s)
            .setDensity(0)
            .setFriction(TRUCKS.buckleRoll)
            .setRestitution(0.05)
            .setCollisionGroups(grp),
          rb,
        );
        physics.tag(c, { kind: 'debris', material: 'plastic' });
        cols.push(c.handle);
      }
    }
    // half the trailer's mass, centred in the rear half
    const m = fv.mass * 0.5;
    this.rearMass = m;
    const W = fv.def.body.width * s, H = Math.max(1.2, fv.def.body.height * 0.6) * s, Lh = (fv.def.body.length / 2) * s;
    rb.setAdditionalMassProperties(
      m,
      { x: 0, y: fv.def.handling.comH * s, z: ((-fv.def.body.length / 2 + C) / 2) * s },
      { x: (m / 12) * (H * H + Lh * Lh), y: (m / 12) * (W * W + Lh * Lh), z: (m / 12) * (W * W + H * H) },
      { x: 0, y: 0, z: 0, w: 1 },
      true,
    );
    this.rear = rb;
    this.interp.reset(rb);

    // ── the visuals: the rear half = an instance of the same batch showing only what is behind the fold (culled and
    // LOD'd like any fleet slot; far away the mask-aware silhouette draws just this half)
    const swingTrunk = fv.sprungMask & (1 << PART.trunk);
    if (swingTrunk) {
      // the container doors were swinging open: the buckle rips them off (they fly from their open pose)
      _v.set(lv.x, lv.y + 3, lv.z);
      _d.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(6);
      fleet.flyPart(fv, PART.trunk, _v, _d);
    }
    // the load first: the container shrinks to its front half, logs / coils break loose (they hide their own parts)
    cargo?.splitAt?.(C, carry);
    let mask = (1 << BUCKLE.chassisBit) | (1 << PART.rear) | (1 << PART.bumperR) | (1 << BUCKLE.boxBit) | (1 << PART.trunk);
    mask &= ~fv.hideMask; // what already flew off / spilled / was never loaded stays gone
    _col.setRGB(batch.col[fv.slot * 3], batch.col[fv.slot * 3 + 1], batch.col[fv.slot * 3 + 2]);
    const slot = batch.add(_m.identity(), _col, 0);
    this.slot = slot;
    const o = fv.slot;
    batch.rim.set(batch.rim.subarray(o * 3, o * 3 + 3), slot * 3);
    batch.st.set(batch.st.subarray(o * 4, o * 4 + 4), slot * 4);
    batch.dp.set(batch.dp.subarray(o * 4, o * 4 + 4), slot * 4);
    batch.ds.set(batch.ds.subarray(o * 4, o * 4 + 4), slot * 4);
    batch.wh.set(batch.wh.subarray(o * batch.nW * 3, (o + 1) * batch.nW * 3), slot * batch.nW * 3);
    batch.whHide[slot] = ((1 << Math.min(16, batch.nW)) - 1) & ~rearW;
    batch.setHide(slot, -mask);
    this.writeSlot(1);

    // ── the front half: the body keeps what is in front of the fold (its D01 handle too), the rear wheels gone
    fv.cutBoxes(C, 0.5);
    for (const p of [BUCKLE.chassisBit, BUCKLE.boxBit, PART.rear, PART.bumperR, PART.trunk]) fv.hidePart(p);
    batch.whHide[o] |= rearW;
    for (let i = 0; i < ws.length && i < 16; i++) if (rearW & (1 << i)) fv.killWheel(i);
    fv.body?.wakeUp();

    // ── the joint at the fold: a hinge that holds for buckleHold s
    if (side) _ax.set(0, 1, 0);
    else _ax.set(1, 0, 0);
    const h = this.hinge;
    const data = RAPIER.JointData.revolute({ x: h.x, y: h.y, z: h.z }, { x: h.x, y: h.y, z: h.z }, { x: _ax.x, y: _ax.y, z: _ax.z });
    const j = physics.world.createImpulseJoint(data, body, rb, true);
    j.setContactsEnabled(false);
    (j as unknown as { setLimits?(a: number, b: number): void }).setLimits?.(-TRUCKS.buckleMaxFold, TRUCKS.buckleMaxFold);
    this.joint = j;
    this.phase = 'folding';
    this.t = 0;
    this.rearChar = -1;
    this.registerRear(t, cols);

    // ── the kick: the middle rises (or swings sideways), the halves fold about the hinge
    const kick = TRUCKS.buckleKick * (0.6 + 0.4 * power);
    _p.set(0, h.y, zs).applyQuaternion(_q).add(_p2.set(t.x, t.y, t.z)); // the fold line's middle (world)
    if (side) _d.set(sx, 0.25, 0).applyQuaternion(_q).normalize();
    else _d.copy(UP).applyQuaternion(_q);
    const J = m * kick * 0.5;
    body.applyImpulseAtPoint({ x: _d.x * J, y: _d.y * J, z: _d.z * J }, { x: _p.x, y: _p.y, z: _p.z }, true);
    rb.applyImpulseAtPoint({ x: _d.x * J, y: _d.y * J, z: _d.z * J }, { x: _p.x, y: _p.y, z: _p.z }, true);

    // ── the moment
    this.show(_p, _v.set(lv.x, lv.y, lv.z), 'fold', power);
    return true;
  }

  /**
   * V05-c: the rear half's own D01 handle (kind trailer, half the trailer's hit points, its colliders bound): shots dent
   * its instance, enough of them char it and D01 blows it up (`explodes` at 70 %). `t` = the body origin (LOCAL).
   */
  private registerRear(t: { x: number; y: number; z: number }, cols: number[]): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const fv = this.rig.fv;
    const s = fv.scale;
    const L = fv.def.body.length;
    const C = BUCKLE.z;
    this.handleZ = ((C - L / 2) / 2) * s;
    _p.set(0, fv.colY, this.handleZ).applyQuaternion(_q);
    _p.x += t.x;
    _p.y += t.y;
    _p.z += t.z;
    const ex = fv.def.explodes ?? { radius: 10, impulse: 12 };
    const k = 0.7 * Math.sqrt(s);
    this.handle = dmg.register({
      kind: 'trailer',
      material: 'metal',
      center: _p,
      half: new THREE.Vector3(fv.half.x, fv.half.y, Math.max(0.3 * s, ((C + L / 2) / 2) * s)),
      yaw: Math.atan2(2 * (_q.w * _q.y + _q.x * _q.z), 1 - 2 * (_q.y * _q.y + _q.x * _q.x)),
      hp: Math.max(40, fv.def.hp * Math.pow(s, 1.5) * 0.5),
      explodes: { radius: ex.radius * k, impulse: ex.impulse * k },
      owner: this,
      colliders: cols,
      onHit: (_h, hit) => this.rearHit(hit),
      onDestroyed: () => this.rearDied(),
    });
  }

  /** A D01 hit on the rear half: a dent on its own instance, the body woken (blasts push it as DEBRIS). */
  private rearHit(hit: DamageHit): void {
    const rb = this.rear;
    if (!rb || !rb.isValid() || this.slot < 0) return;
    rb.wakeUp();
    const fv = this.rig.fv;
    const t = rb.translation(_rt);
    const r = rb.rotation(_rq);
    _qi.set(r.x, r.y, r.z, r.w).invert();
    _p.copy(hit.point).sub(_p2.set(t.x, t.y, t.z)).applyQuaternion(_qi).multiplyScalar(1 / fv.scale);
    fv.dent(_p, hit.amount, this.slot);
  }

  /** The rear half is destroyed (D01 runs the blast): it chars and jumps. */
  private rearDied(): void {
    const rb = this.rear;
    if (!rb || !rb.isValid()) return;
    this.rearChar = 0;
    const m = this.rearMass;
    rb.wakeUp();
    rb.applyImpulse({ x: (Math.random() - 0.5) * m, y: (4 + Math.random() * 2) * m * Math.sqrt(this.rig.fv.scale), z: (Math.random() - 0.5) * m }, true);
    rb.applyTorqueImpulse({ x: (Math.random() - 0.5) * m * 3, y: (Math.random() - 0.5) * m, z: (Math.random() - 0.5) * m * 3 }, true);
  }

  /** The fold's joint snaps: the halves part (both torn ends drop and drag). */
  private tear(): void {
    if (this.phase !== 'folding') return;
    this.dropJoint();
    this.phase = 'torn';
    const rb = this.rear;
    if (!rb || !rb.isValid()) return;
    // the fold line on the rear half (world)
    const t = rb.translation(_rt);
    const r = rb.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    _p.copy(this.hinge).applyQuaternion(_q).add(_p2.set(t.x, t.y, t.z));
    const lv = rb.linvel(_rv);
    // a parting shove: the halves spring apart along the trailer
    const fv = this.rig.fv;
    const b = fv.body;
    _d.set(0, 0, 1).applyQuaternion(_q);
    const J = this.rearMass * 0.6;
    rb.applyImpulse({ x: -_d.x * J, y: 0.2 * J, z: -_d.z * J }, true);
    b?.applyImpulse({ x: _d.x * J, y: 0.2 * J, z: _d.z * J }, true);
    this.show(_p, _v.set(lv.x, lv.y, lv.z), 'tear', 1);
  }

  /** Sparks, metal, dust, sound, shake, cargo, slow-mo, director. */
  private show(atIn: THREE.Vector3, velIn: THREE.Vector3, phase: 'fold' | 'tear', power: number): void {
    const { ctx } = this;
    // own copies: the callers pass module temps this method reuses
    const at = _at.copy(atIn);
    const vel = _vel0.copy(velIn);
    const fv = this.rig.fv;
    const s = fv.scale;
    try {
      const fx = ctx.fx;
      fx.sparks(at, _ax.set(0, 1, 0), phase === 'fold' ? 1.4 : 1);
      fx.debrisBurst?.({ position: at, velocity: vel, count: phase === 'fold' ? 16 : 10, size: 0.22 * s, kind: 'metal' });
      fx.dust(at, phase === 'fold' ? 1.2 : 0.8);
    } catch {
      /* fx not ready */
    }
    sfxTear(ctx, phase === 'fold' ? 1 : 0.8);
    // the cargo erupts out of the torn container
    if (this.loaded && ctx.damage) {
      const n = phase === 'fold' ? 14 : 8;
      for (let i = 0; i < n; i++) {
        _p.copy(at).addScaledVector(UP, (CONTAINER.boxH * (0.4 + Math.random() * 0.7)) * s);
        _p.x += (Math.random() - 0.5) * 1.6 * s;
        _p.z += (Math.random() - 0.5) * 1.6 * s;
        _v.copy(vel);
        _v.x += (Math.random() - 0.5) * 8;
        _v.z += (Math.random() - 0.5) * 8;
        _v.y += 4 + Math.random() * 7 * power;
        const e = 0.22 + Math.random() * 0.3;
        _half.set(e * s, e * (0.7 + Math.random() * 0.5) * s, e * (0.8 + Math.random() * 0.6) * s);
        ctx.damage.debris.spawn({ position: _p, half: _half, shape: 'box', look: 'paint', color: CARDBOARD[i % CARDBOARD.length], velocity: _v, mass: 25 + Math.random() * 40, life: 45 });
      }
      ctx.events.emit('trucks.spill', { kind: 'boxes', count: n });
    }
    ctx.events.emit('trucks.buckle', { position: at.clone(), phase });
    const mine = this.ctx.trucks?.player === this.rig;
    ctx.cameraRig.shake(mine ? (phase === 'fold' ? 0.6 : 0.4) : 0.25, 0.5);
    if (mine) ctx.events.emit('vibrate', { pattern: phase === 'fold' ? [90, 40, 160] : [60, 30, 90] });
    if (phase === 'fold') {
      ctx.events.emit('bigMoment', { position: at.clone(), score: mine ? 1.6 : 1.1, kind: 'buckle', radius: 14, predictedAt: TRUCKS.buckleHold });
      if (mine && ctx.game.state === 'driving') {
        ctx.game.holdTimeScale('trucks.buckle', TRUCKS.buckleSlowMo);
        this.slowT = TRUCKS.buckleSlowTime;
      }
    }
  }

  // ─────────────────────────────── per step / frame ───────────────────────────────
  /** The rear half's tyres: rolling (low ball friction) but gripping sideways while it stands on them. */
  private grip(rb: RAPIER.RigidBody, dt: number): void {
    if (rb.isSleeping()) return;
    const r = rb.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    _ax.set(0, 1, 0).applyQuaternion(_q);
    if (_ax.y < 0.75) return;
    // wheels on the ground? (the rear axle's contact point near the road)
    const t = rb.translation(_rt);
    const fv = this.rig.fv;
    const a = fv.def.axles[fv.def.axles.length - 1];
    if (!a) return;
    _p.set(0, 0, a.z * fv.scale).applyQuaternion(_q).add(_p2.set(t.x, t.y, t.z));
    let gy = _p.y - 10;
    try {
      gy = this.ctx.world.groundHeightAt(_p.x, _p.z);
    } catch {
      /* world not ready */
    }
    if (_p.y - gy > 0.4 * fv.scale) return;
    _ax.set(1, 0, 0).applyQuaternion(_q);
    const v = rb.linvel(_rv);
    const vLat = v.x * _ax.x + v.y * _ax.y + v.z * _ax.z;
    const k = Math.min(1, TRUCKS.buckleGrip * dt) * this.rearMass;
    rb.applyImpulseAtPoint({ x: -_ax.x * vLat * k, y: -_ax.y * vLat * k, z: -_ax.z * vLat * k }, { x: _p.x, y: _p.y + 0.5, z: _p.z }, true);
  }

  postStep(): void {
    const rb = this.rear;
    if (rb && rb.isValid() && !rb.isSleeping()) this.interp.capture(rb);
  }

  /** Per frame: the half's instance follows its body, its wheels roll, torn ends drag in sparks, slow-mo ends. */
  update(dt: number, alpha: number): void {
    if (this.slowT > 0) {
      this.slowT -= this.ctx.engine.realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('trucks.buckle', null);
    }
    const rb = this.rear;
    if (!rb || this.slot < 0) return;
    if (!rb.isValid()) {
      this.dropHalf();
      return;
    }
    const fv = this.rig.fv;
    const b = fv.batch;
    if (!rb.isSleeping()) {
      this.writeSlot(alpha);
      // the rear handle follows the half (writeSlot left the interpolated pose in _o)
      const h = this.handle;
      if (h) {
        const q = _o.quaternion;
        _p.set(0, fv.colY, this.handleZ).applyQuaternion(q).add(_o.position);
        h.setPose(_p, Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x)));
      }
    }
    if (this.rearChar >= 0 && this.rearChar < 1) {
      this.rearChar = Math.min(1, this.rearChar + dt * 0.9);
      b.setState(this.slot, { char: this.rearChar, glass: 2 });
    }
    // the half's wheels roll with it
    const v = rb.linvel(_rv);
    _d.set(0, 0, 1).applyQuaternion(_o.quaternion);
    const vF = v.x * _d.x + v.y * _d.y + v.z * _d.z;
    for (let i = 0; i < b.nW && i < 16; i++) {
      if (!(this.rearW & (1 << i))) continue;
      const w = fv.info.wheels[i];
      const o = (this.slot * b.nW + i) * 3 + 2;
      b.wh[o] = (b.wh[o] + (vF / Math.max(0.1, w.r * fv.scale)) * dt) % (Math.PI * 2);
    }
    // torn ends dragging on the road: sparks + scrape (both halves, for a while)
    if (this.phase !== 'torn' || this.t > 14) return;
    this.t += dt;
    this.sparkT -= dt;
    if (this.sparkT > 0) return;
    this.sparkT = 0.07;
    this.dragSparks(rb, -1);
    if (fv.body && fv.alive) this.dragSparks(fv.body, 1);
  }

  /** Sparks where a half's torn end (`end` 1 = the front half's back, −1 = the rear half's front) scrapes the road. */
  private dragSparks(body: RAPIER.RigidBody, end: number): void {
    const v = body.linvel(_rv);
    const speed = len2(v.x, v.z);
    if (speed < TRUCKS.dragSparkSpeed) return;
    const s = this.rig.fv.scale;
    const t = body.translation(_rt);
    const r = body.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    _p.set(0, (this.floor - 0.2) * s, (BUCKLE.z + end * 0.3) * s).applyQuaternion(_q).add(_p2.set(t.x, t.y, t.z));
    let gy = _p.y - 10;
    try {
      gy = this.ctx.world.groundHeightAt(_p.x, _p.z);
    } catch {
      /* world not ready */
    }
    if (_p.y - gy > 0.5 * s) return;
    _p.y = gy + 0.05;
    const k = Math.min(1, 0.4 + speed / 22);
    try {
      this.ctx.fx.sparks(_p, _d.set(-v.x, 2, -v.z).normalize(), k);
    } catch {
      /* fx */
    }
    this.ctx.events.emit('scrape', { position: _p, intensity: k * 0.8 });
  }

  /** The instance at the interpolated body pose (slot origin = the body origin: body-local = model space). */
  private writeSlot(alpha: number): void {
    const rb = this.rear;
    if (!rb || this.slot < 0) return;
    this.interp.apply(_o, alpha);
    const p = _o.position, q = _o.quaternion;
    this.rig.fv.batch.setPose(this.slot, p.x, p.y, p.z, q.x, q.y, q.z, q.w, this.rig.fv.scale);
  }

  private jointAlive(): boolean {
    const j = this.joint;
    return !!j && j.isValid() && !!this.ctx.physics.world.getImpulseJoint(j.handle);
  }

  private dropJoint(): void {
    const j = this.joint;
    this.joint = null;
    // a removed body took its joints with it: only remove a joint that still exists
    if (j && j.isValid() && this.ctx.physics.world.getImpulseJoint(j.handle)) this.ctx.physics.world.removeImpulseJoint(j, true);
  }

  private dropHalf(): void {
    this.dropJoint();
    const h = this.handle;
    this.handle = null;
    if (h) {
      try {
        h.unregister();
      } catch {
        /* damage system gone */
      }
    }
    this.rearChar = -1;
    const rb = this.rear;
    this.rear = null;
    if (rb && rb.isValid()) this.ctx.physics.removeBody(rb);
    if (this.slot >= 0) this.rig.fv.batch.remove(this.slot);
    this.slot = -1;
    this.rearW = 0;
  }

  /** Whole again (fleet repair / D01 restore: FleetVehicle.repair rebuilds the body boxes, wheels and parts next). */
  undo(): void {
    if (this.phase === 'whole') return;
    this.dropHalf();
    this.phase = 'whole';
    this.primed = false;
    this.t = 0;
    if (this.slowT > 0) {
      this.slowT = 0;
      this.ctx.game.holdTimeScale('trucks.buckle', null);
    }
    // the container comes back whole (its collider spans the trailer again)
    if (this.loaded) this.rig.cargo?.reload();
    this.loaded = false;
  }

  dispose(): void {
    this.dropHalf();
    if (this.slowT > 0) this.ctx.game.holdTimeScale('trucks.buckle', null);
    this.slowT = 0;
    if (this.rig.fv.onRepairCb) this.rig.fv.onRepairCb = null;
  }
}
