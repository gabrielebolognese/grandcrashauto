import * as THREE from 'three';
import { BodyInterpolator, G, groups, RAPIER } from '../../core/Physics';
import { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { RAILS } from './config';
import { newPoint, Track, type TrackPoint } from './Track';
import type { ConsistKind, WagonKind } from './types';
import { WAGONS, type WagonSpec } from './wagonGeo';

/**
 * R03 · One train on one line: the consist (cars at fixed offsets behind the front), the 1D dynamics along the line
 * (s = ABSOLUTE arc length of the FRONT, dir = ±1 travel direction along s, v ≥ 0), the kinematic Rapier bodies
 * (near the focus only) moved with setNextKinematic* every fixed step, and the derail switch: the front cars become
 * dynamic bodies keeping their velocity, joined by breakable spherical couplers; the front digs in, the rest pile up.
 * Everything here is allocation-free per step (spawn / derail allocate once).
 */

const GRAV = 9.81;
const COUPLER = 1.0;

export class Car {
  readonly spec: WagonSpec;
  readonly len: number;
  readonly mass: number;
  /** Distance from the train front to this car's front end (m). */
  off = 0;
  /** Model drawn reversed (the express's rear head). */
  flip = false;
  readonly color = new THREE.Color();
  char = 0;
  /** Containers still on this flat (0..2) and their colours. */
  containers = 0;
  readonly cColors = [new THREE.Color(), new THREE.Color()];
  body: RAPIER.RigidBody | null = null;
  colliders: number[] = [];
  interp: BodyInterpolator | null = null;
  dyn = false;
  frozen = false;
  /** Seconds below the settle speed (dynamic wreck). */
  still = 0;
  handle: DestructibleHandle | null = null;
  dead = false;
  /** Pending cook-off (s, game time) for tank wagons, < 0 = none. */
  cook = -1;
  /** Pending container spill (s after the derail), < 0 = none. */
  spill = -1;
  /** Next allowed contact crush (s). */
  crushT = 0;
  /** R03-b: next tree check (s). */
  treeT = 0;
  /** Render pose (LOCAL) + bogie poses, written every frame. */
  readonly pos = new THREE.Vector3();
  readonly quat = new THREE.Quaternion();
  readonly bogA = new THREE.Vector3();
  readonly bogB = new THREE.Vector3();
  readonly qA = new THREE.Quaternion();
  readonly qB = new THREE.Quaternion();
  constructor(readonly kind: WagonKind, public index: number) {
    this.spec = WAGONS[kind];
    this.len = this.spec.len;
    this.mass = this.spec.mass * 1000;
  }
}

export interface TrainOpts {
  kind: ConsistKind;
  cars: number;
  /** Cruise speed for the AI (m/s). */
  cruise: number;
  seed: number;
}

const _a = newPoint();
const _b = newPoint();
const _c = newPoint();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const _tv = new THREE.Vector3();
const _tq = new THREE.Quaternion();
const _tq2 = new THREE.Quaternion();

let nextId = 1;

export class Train {
  readonly id = nextId++;
  readonly cars: Car[] = [];
  /** Front arc length (unwrapped), previous fixed step's value (render interpolation). */
  s = 0;
  sPrev = 0;
  v = 0;
  dir: 1 | -1 = 1;
  /** Lever: > 0 power fraction, < 0 service brake fraction. */
  notch = 0;
  ebrake = false;
  runaway = false;
  horn = false;
  /** Seconds left of an AI horn blast. */
  hornT = 0;
  ai = true;
  cruise: number;
  /** Design top speed (m/s): traction fades out above it (not in a runaway). */
  vmax: number;
  /** Power (W). */
  power: number;
  mass = 0;
  massLoco = 0;
  totalLen = 0;
  derailed = false;
  derailT = 0;
  /** Cars [0, dynCount) went dynamic in the derail; the rest stopped on the rails (kinematic). */
  dynCount = 0;
  joints: (RAPIER.ImpulseJoint | null)[] = [];
  jointLife: number[] = [];
  /** AI: speed limit from curves / the train ahead / obstacles (m/s), refreshed at 4 Hz. */
  aiLimit = Infinity;
  /** AI: limit from the train ahead on the same line (m/s), set every step by the system. */
  gapLimit = Infinity;
  aiT = 0;
  scanT = 0;
  /** Obstacle seen ahead (m, Infinity = clear) by the last scan. */
  obstacle = Infinity;
  hasBodies = false;
  /** Player drives it. */
  player = false;
  readonly rng: Rng;
  /** For the HUD: the tightest curve limit ahead (m/s) and its distance (m). */
  nextLimit = Infinity;
  nextLimitAt = 0;
  /** Seconds the runaway has run (sparks, horn). */
  runT = 0;
  /** Last time the train announced a crossing / honked at the camera. */
  honkCd = 0;
  /** R03-b: seconds stopped at the end of an open line (the AI shuttles back after a dwell). */
  dwell = 0;
  /** R03-b: speed (m/s) at which the front hit the end of an open line this step (0 = no). */
  hitEnd = 0;

  constructor(readonly ctx: GameContext, readonly track: Track, readonly kind: ConsistKind, o: TrainOpts) {
    this.rng = Rng.from(o.seed, 7331);
    this.cruise = o.cruise;
    const express = kind === 'express';
    this.power = express ? 9e6 : kind === 'passenger' ? 5e6 : 4e6;
    this.vmax = express ? 320 / 3.6 : kind === 'passenger' ? 200 / 3.6 : 160 / 3.6;
    const kinds = this.consist(kind, o.cars);
    let off = 0;
    for (let i = 0; i < kinds.length; i++) {
      const c = new Car(kinds[i], i);
      c.off = off;
      off += c.len + COUPLER;
      const pal = c.spec.liveries;
      c.color.setHex(pal[Math.floor(this.rng.next() * pal.length)]);
      if (kinds[i] === 'flat') {
        c.containers = 2;
        const cp = WAGONS.container.liveries;
        c.cColors[0].setHex(cp[Math.floor(this.rng.next() * cp.length)]);
        c.cColors[1].setHex(cp[Math.floor(this.rng.next() * cp.length)]);
      }
      this.cars.push(c);
      this.mass += c.mass + c.containers * WAGONS.container.mass * 1000;
    }
    // one livery for a passenger / express set
    if (kind === 'passenger' || express) for (const c of this.cars) c.color.copy(this.cars[express ? 0 : 1 % this.cars.length].color);
    if (express) {
      const last = this.cars[this.cars.length - 1];
      last.flip = true;
    }
    this.massLoco = this.cars[0].mass;
    this.totalLen = off - COUPLER;
  }

  private consist(kind: ConsistKind, n: number): WagonKind[] {
    const r = this.rng;
    if (kind === 'express') {
      const k = Math.max(3, Math.min(12, n || 8));
      const out: WagonKind[] = ['expressHead'];
      for (let i = 1; i < k - 1; i++) out.push('express');
      out.push('expressHead');
      return out;
    }
    if (kind === 'passenger') {
      const k = Math.max(1, Math.min(14, n || 6));
      return ['loco', ...Array<WagonKind>(k).fill('coach')];
    }
    const k = Math.max(1, Math.min(40, n || 20));
    const out: WagonKind[] = ['loco'];
    if (kind === 'tanker') for (let i = 0; i < k; i++) out.push(i % 7 === 6 ? 'boxcar' : 'tank');
    else if (kind === 'container') for (let i = 0; i < k; i++) out.push(i % 9 === 8 ? 'boxcar' : 'flat');
    else {
      // freight: blocks of the same kind, like a real mixed freight
      const kinds: WagonKind[] = ['boxcar', 'tank', 'flat', 'hopper'];
      const w = [0.34, 0.24, 0.22, 0.2];
      while (out.length - 1 < k) {
        const kk = r.weighted(kinds, w);
        const run = 1 + Math.floor(r.next() * 4);
        for (let j = 0; j < run && out.length - 1 < k; j++) out.push(kk);
      }
    }
    return out;
  }

  /**
   * R03-b · Turn back at the end of an open line (stopped, on the rails, no bodies: the caller rebuilds them): the
   * old tail becomes the front, every car keeps its place (flip toggled). The express has a head at each end; a
   * loco-hauled train runs its loco round to the new front (done off-camera at the buffer stop).
   */
  reverse(): void {
    if (this.derailed || this.hasBodies) return;
    this.s -= this.dir * this.totalLen;
    this.sPrev = this.s;
    this.dir = this.dir > 0 ? -1 : 1;
    this.cars.reverse();
    for (const c of this.cars) c.flip = !c.flip;
    const last = this.cars[this.cars.length - 1];
    if (last.kind === 'loco' && this.cars.length > 1) {
      this.cars.pop();
      last.flip = false;
      this.cars.unshift(last);
    }
    let off = 0;
    for (let i = 0; i < this.cars.length; i++) {
      const c = this.cars[i];
      c.index = i;
      c.off = off;
      off += c.len + COUPLER;
    }
    this.massLoco = this.cars[0].mass;
    this.dwell = 0;
    this.v = 0;
    this.notch = 0;
    this.ebrake = false;
    this.obstacle = Infinity;
    this.aiT = 0;
  }

  get loco(): Car {
    return this.cars[0];
  }

  /** Arc length of the centre of car i at front position s. */
  carCenterS(c: Car, s: number): number {
    return s - this.dir * (c.off + c.len / 2);
  }

  /** Total resistance + traction → acceleration along dir (m/s²). Grade from the loco's tangent. */
  private accel(): number {
    const R = RAILS;
    const v = this.v;
    const tp = this.track.sample(this.s - this.dir * 10, _a);
    const grade = tp.ty * this.dir; // > 0 = uphill along travel
    let f = 0;
    let lever = this.notch;
    if (this.runaway) lever = 1;
    if (lever > 0 && !this.derailed && !this.loco.dead) {
      const pull = Math.min(this.power / Math.max(v, 1), R.mu * this.massLoco * GRAV) * R.arcade;
      const fade = this.runaway ? 1 : Math.max(0, Math.min(1, (this.vmax - v) / 6));
      f += lever * pull * fade;
    }
    let a = (f - R.rolling * this.mass * GRAV - R.drag * v * v) / this.mass - GRAV * grade;
    if (!this.runaway) {
      if (this.ebrake) a -= R.emergencyBrake;
      else if (lever < 0) a -= -lever * R.serviceBrake;
    }
    return a;
  }

  /** 1D step (before physics). Returns true when it wants to derail (cause in `why`). */
  step(dt: number): void {
    this.sPrev = this.s;
    if (this.hornT > 0) this.hornT -= dt;
    if (this.honkCd > 0) this.honkCd -= dt;
    if (this.runaway) this.runT += dt;
    let a = this.accel();
    if (this.derailed) a = -9; // the cars left on the rails stop hard behind the pile (never ram it)
    let v = this.v + a * dt;
    if (v < 0) v = 0;
    // stopped on a grade with the brakes off: let it roll back? (no: a stopped train holds)
    this.v = v;
    this.s += this.dir * v * dt;
    if (!this.track.closed) {
      const L = this.track.length;
      const headRoom = this.dir > 0 ? L - this.s : this.s;
      if (headRoom < 0) {
        this.s = this.dir > 0 ? L : 0;
        this.hitEnd = this.v;
        this.v = 0;
      }
    }
  }

  /** Safe speed + the derail threshold at the front bogie. */
  curveAtFront(): number {
    const p = this.track.sample(this.s - this.dir * this.loco.spec.bogie, _a);
    return Math.abs(p.k);
  }

  /**
   * Pose of car c at front position s (ABSOLUTE in, LOCAL out): bogie samples → position, heading, pitch, cant.
   * Writes c.pos / c.quat and the bogie poses.
   */
  poseCar(c: Car, s: number, ox: number, oz: number): void {
    const T = this.track;
    const cs = this.carCenterS(c, s);
    const hb = c.len / 2 - c.spec.bogie;
    const A = T.sample(cs + this.dir * hb, _a);
    const B = T.sample(cs - this.dir * hb, _b);
    _z.set(A.x - B.x, A.y - B.y, A.z - B.z);
    const l = _z.length();
    if (l < 1e-6) _z.set(A.tx * this.dir, A.ty * this.dir, A.tz * this.dir);
    else _z.multiplyScalar(1 / l);
    // cant: the car leans into the curve a little (superelevation look) — + curvature turns toward +X (left)
    const k = (A.k + B.k) * 0.5 * this.dir;
    const cant = Math.max(-0.07, Math.min(0.07, k * 40 + k * this.v * this.v * 0.012));
    _x.copy(UP).cross(_z).normalize();
    _y.copy(_z).cross(_x);
    if (cant !== 0) {
      _q.setFromAxisAngle(_z, -cant);
      _x.applyQuaternion(_q);
      _y.applyQuaternion(_q);
    }
    if (c.flip) {
      _x.negate();
      _z.negate();
    }
    _m.makeBasis(_x, _y, _z);
    c.quat.setFromRotationMatrix(_m);
    c.pos.set((A.x + B.x) / 2 - ox, (A.y + B.y) / 2, (A.z + B.z) / 2 - oz);
    // bogies: on their own rail samples, own heading
    c.bogA.set(A.x - ox, A.y, A.z - oz);
    c.bogB.set(B.x - ox, B.y, B.z - oz);
    bogieQuat(A, this.dir, c.qA);
    bogieQuat(B, this.dir, c.qB);
  }

  /** Put the cars' bodies where the 1D state says (fixed step, LOCAL). First placement teleports. */
  driveBodies(ox: number, oz: number, teleport = false): void {
    for (let i = 0; i < this.cars.length; i++) {
      const c = this.cars[i];
      if (!c.body || c.dyn) continue;
      this.poseCar(c, this.s, ox, oz);
      if (teleport) {
        c.body.setTranslation(c.pos, true);
        c.body.setRotation(c.quat, true);
      } else {
        c.body.setNextKinematicTranslation(c.pos);
        c.body.setNextKinematicRotation(c.quat);
      }
    }
  }

  /** Create kinematic bodies (near the focus). */
  makeBodies(ox: number, oz: number, tagId: number): void {
    if (this.hasBodies) return;
    const ph = this.ctx.physics;
    const w = ph.world;
    for (const c of this.cars) {
      this.poseCar(c, this.s, ox, oz);
      const bd = RAPIER.RigidBodyDesc.kinematicPositionBased()
        .setTranslation(c.pos.x, c.pos.y, c.pos.z)
        .setRotation(c.quat)
        .setCcdEnabled(false);
      const body = w.createRigidBody(bd);
      c.body = body;
      c.colliders.length = 0;
      const s = c.spec;
      const top = c.kind === 'flat' ? 1.55 : s.h;
      const hh = (top - 0.2) / 2;
      const cd = RAPIER.ColliderDesc.cuboid(s.w / 2, hh, s.len / 2)
        .setTranslation(0, 0.2 + hh, 0)
        .setMass(c.mass)
        .setFriction(RAILS.groundFriction)
        .setRestitution(0.05)
        .setCollisionGroups(groups(G.PARKED, G.ALL));
      const col = w.createCollider(cd, body);
      ph.tag(col, { kind: 'misc', material: 'metal', id: tagId, data: { rails: this.id, car: c.index } });
      c.colliders.push(col.handle);
      if (c.kind === 'flat') this.containerColliders(c);
    }
    this.hasBodies = true;
  }

  /** The containers on a flat car: two 8 t boxes on its body (removed when they come off). */
  containerColliders(c: Car): void {
    if (!c.body) return;
    const w = this.ctx.physics.world;
    const C = WAGONS.container;
    while (c.colliders.length > 1) {
      const h = c.colliders.pop()!;
      const col = w.getCollider(h);
      if (col) this.ctx.physics.removeCollider(col);
    }
    for (let k = 0; k < c.containers; k++) {
      const z = k === 0 ? 3.12 : -3.12;
      const cd = RAPIER.ColliderDesc.cuboid(C.w / 2, C.h / 2, C.len / 2)
        .setTranslation(0, 1.52 + C.h / 2, z)
        .setMass(C.mass * 1000)
        .setFriction(0.5)
        .setCollisionGroups(groups(G.PARKED, G.ALL));
      const col = w.createCollider(cd, c.body);
      this.ctx.physics.tag(col, { kind: 'misc', material: 'metal', data: { rails: this.id, car: c.index, container: k } });
      c.colliders.push(col.handle);
    }
  }

  removeBodies(): void {
    const ph = this.ctx.physics;
    for (let i = 0; i < this.joints.length; i++) this.dropJoint(i);
    this.joints.length = 0;
    this.jointLife.length = 0;
    for (const c of this.cars) {
      if (c.handle) {
        c.handle.unregister();
        c.handle = null;
      }
      if (c.body) ph.removeBody(c.body);
      c.body = null;
      c.colliders.length = 0;
      c.interp = null;
      c.dyn = false;
      c.frozen = false;
    }
    this.hasBodies = false;
  }

  dropJoint(i: number): void {
    const j = this.joints[i];
    if (!j) return;
    const w = this.ctx.physics.world;
    try {
      if (j.isValid() && w.getImpulseJoint(j.handle)) w.removeImpulseJoint(j, true);
    } catch {
      /* already gone with a body */
    }
    this.joints[i] = null;
  }

  /**
   * Derail: the first `maxDyn` cars become dynamic bodies with their velocity (+ an outward kick in curves, the loco
   * a 4 m/s lateral shove), joined by spherical couplers that break by angle or by a seeded lifetime. Returns the
   * number of cars that went dynamic. The rest of the train stops on the rails.
   */
  derail(maxDyn: number, ox: number, oz: number): number {
    if (this.derailed) return 0;
    this.derailed = true;
    this.derailT = 0;
    this.ebrake = true;
    if (!this.hasBodies) return 0;
    const n = Math.min(this.cars.length, Math.max(0, maxDyn));
    this.dynCount = n;
    const v = this.v;
    const kFront = this.track.sample(this.s, _c).k * this.dir;
    // outward side of the curve (+X-left side of the train is "inside" when k > 0)
    const out = kFront > 0.0004 ? -1 : kFront < -0.0004 ? 1 : this.rng.next() < 0.5 ? -1 : 1;
    for (let i = 0; i < n; i++) {
      const c = this.cars[i];
      const b = c.body;
      if (!b) continue;
      this.poseCar(c, this.s, ox, oz);
      b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      b.setTranslation(c.pos, true);
      b.setRotation(c.quat, true);
      b.setLinearDamping(0.05);
      b.setAngularDamping(0.3);
      b.enableCcd(v > 25);
      // velocity: along the car's own heading (+ lateral kick)
      _z.set(0, 0, c.flip ? -1 : 1).applyQuaternion(c.quat);
      _x.set(1, 0, 0).applyQuaternion(c.quat);
      if (c.flip) _x.negate();
      const lat = i === 0 ? 4 : (1 + this.rng.next()) * (Math.abs(kFront) > 0.0004 ? 1 : 0.4) * (i % 2 ? 1 : -0.6);
      const up = i === 0 ? 1.2 : 0.3;
      _v.copy(_z).multiplyScalar(v).addScaledVector(_x, out * lat);
      _v.y += up;
      b.setLinvel(_v, true);
      // a twist: the front digs in and yaws, the others a little roll
      b.setAngvel({ x: (this.rng.next() - 0.5) * 0.4, y: out * (i === 0 ? 0.35 : (this.rng.next() - 0.5) * 0.3), z: (this.rng.next() - 0.5) * (i === 0 ? 0.6 : 0.3) }, true);
      for (const h of c.colliders) {
        const col = this.ctx.physics.world.getCollider(h);
        if (!col) continue;
        col.setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS);
        col.setContactForceEventThreshold(c.mass * GRAV * 1.6);
      }
      c.dyn = true;
      c.interp = new BodyInterpolator();
      c.interp.reset(b);
      c.still = 0;
    }
    // couplers between consecutive dynamic cars
    const w = this.ctx.physics.world;
    const life = RAILS.couplerLife;
    for (let i = 0; i + 1 < n; i++) {
      const a = this.cars[i], b = this.cars[i + 1];
      if (!a.body || !b.body) continue;
      const ra = a.flip ? 1 : -1; // rear end of a in its model z
      const fb = b.flip ? -1 : 1;
      const data = RAPIER.JointData.spherical({ x: 0, y: 0.95, z: ra * (a.len / 2 + COUPLER / 2) }, { x: 0, y: 0.95, z: fb * (b.len / 2 + COUPLER / 2) });
      const j = w.createImpulseJoint(data, a.body, b.body, true);
      j.setContactsEnabled(true);
      this.joints.push(j);
      this.jointLife.push(life[0] + this.rng.next() * (life[1] - life[0]));
    }
    return n;
  }

  /** After physics: capture dynamic bodies; break couplers; settle → fixed. */
  postStep(dt: number): void {
    if (!this.derailed) return;
    this.derailT += dt;
    for (const c of this.cars) {
      if (!c.dyn || !c.body) continue;
      if (c.frozen) continue;
      c.interp?.capture(c.body);
      const lv = c.body.linvel(_tv);
      const sp = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z;
      c.still = sp < 0.25 ? c.still + dt : 0;
    }
    const maxAng = Math.cos((RAILS.couplerDeg * Math.PI) / 180);
    for (let i = 0; i < this.joints.length; i++) {
      const j = this.joints[i];
      if (!j) continue;
      this.jointLife[i] -= dt;
      const a = this.cars[i].body, b = this.cars[i + 1].body;
      let snap = this.jointLife[i] <= 0 || !a || !b;
      if (!snap && a && b) {
        a.rotation(_tq);
        b.rotation(_tq2);
        _v.set(0, 0, 1).applyQuaternion(_tq);
        _w.set(0, 0, 1).applyQuaternion(_tq2);
        let d = _v.dot(_w);
        if (this.cars[i].flip !== this.cars[i + 1].flip) d = -d;
        if (d < maxAng) snap = true;
      }
      if (snap) this.dropJoint(i);
    }
  }

  /** Every car's model matrix (LOCAL) for this frame at interpolation alpha. */
  renderPose(alpha: number, ox: number, oz: number, scratch: THREE.Object3D): void {
    const s = this.sPrev + (this.s - this.sPrev) * alpha;
    for (const c of this.cars) {
      if (c.dyn && c.body && c.interp) {
        if (c.frozen) {
          c.body.translation(c.pos);
          c.body.rotation(c.quat);
        } else {
          c.interp.apply(scratch, alpha);
          c.pos.copy(scratch.position);
          c.quat.copy(scratch.quaternion);
        }
        // bogies stay under the body
        const hb = (c.len / 2 - c.spec.bogie) * (c.flip ? -1 : 1);
        c.bogA.set(0, 0, hb).applyQuaternion(c.quat).add(c.pos);
        c.bogB.set(0, 0, -hb).applyQuaternion(c.quat).add(c.pos);
        c.qA.copy(c.quat);
        c.qB.copy(c.quat);
        continue;
      }
      this.poseCar(c, s, ox, oz);
    }
  }

  /** Only the loco's pose (a train out of draw range, on the rails). */
  renderLoco(alpha: number, ox: number, oz: number): void {
    this.poseCar(this.loco, this.sPrev + (this.s - this.sPrev) * alpha, ox, oz);
  }

  /** The loco's travel direction (unit, LOCAL = ABSOLUTE) at the front. */
  heading(out: THREE.Vector3): THREE.Vector3 {
    const p = this.track.sample(this.s, _c);
    return out.set(p.tx * this.dir, p.ty * this.dir, p.tz * this.dir);
  }

  /** ABSOLUTE front point. */
  frontAbs(out: TrackPoint): TrackPoint {
    return this.track.sample(this.s, out);
  }

  /** Total cars (incl. the loco). */
  get length(): number {
    return this.cars.length;
  }
}

function bogieQuat(p: TrackPoint, dir: number, out: THREE.Quaternion): void {
  _z.set(p.tx * dir, p.ty * dir, p.tz * dir);
  _x.copy(UP).cross(_z).normalize();
  _y.copy(_z).cross(_x);
  _m.makeBasis(_x, _y, _z);
  out.setFromRotationMatrix(_m);
}

export { Track };
