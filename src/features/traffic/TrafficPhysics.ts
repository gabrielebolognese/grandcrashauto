import * as THREE from 'three';
import { RAPIER, G, groups, type ColliderTag } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { TrackOptions } from '../../core/PhysicsBudget';
import { leakWatch } from '../../core/leakWatch';
import { TRAFFIC } from './config';
import { CRUSH, KINDS } from './kinds';
import { F_ALIVE, F_BRAKE, F_CHAR, F_CURVE, F_HAZARD, F_IND_L, F_IND_R, F_KIN, F_LC, F_PANIC, F_PHYS, F_REVERSE, F_WRECK, type TrafficSim } from './TrafficSim';

/**
 * R04 traffic physics. Near cars get a KINEMATIC box (pooled) that follows the sim, so the player hits something
 * solid; a hard contact, a crash the driver can't avoid or a blast turns the car PHYSICAL (a dynamic box with the
 * lane velocity: real collisions, flips, pileups). Physical cars at rest for `wreckRest` s freeze into static wrecks
 * (body removed, still an obstacle); they get a sleeping body again when the player comes close.
 * TODO(V01): physical conversion through `fleet.spawn(defId, pose, { physics: true, velocity, ai: 'none' })`.
 */

interface Slot {
  body: RAPIER.RigidBody;
  col: RAPIER.Collider;
  car: number;
  dynamic: boolean;
  rest: number;
  age: number;
  /** Z05: physics-budget options of this pooled body (made once, reused every time it turns dynamic) */
  track: TrackOptions | null;
}

const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
/** Z02: Rapier reads these and keeps nothing: one pair reused instead of two literals per kinematic car per step. */
const _tv = { x: 0.5, y: 0.5, z: 0.5 };
const _rv = { x: 0.5, y: 0.5, z: 0.5, w: 1 };
const _v = new THREE.Vector3();
/** Z02: targets for the per-step Rapier getters (no new object per call) */
const _pt = { x: 0.5, y: 0.5, z: 0.5 };
const _pv = { x: 0.5, y: 0.5, z: 0.5 };
const _pa = { x: 0.5, y: 0.5, z: 0.5 };
const _pr = { x: 0.5, y: 0.5, z: 0.5, w: 1 };
/** Beyond this (m from the focus) no car turns dynamic: no ground collider out there (blast / crush use 420 m). */
const PHYS_FAR2 = 430 * 430;
/** R04 under fire: gun rays waiting to mark the cars they pass (ABSOLUTE origin xyz, unit dir xyz) */
const RAY_CAP = 8;

export class TrafficPhysics {
  private slots: Slot[] = [];
  private pool: Slot[] = [];
  private carSlot: Int32Array;
  private colToCar = new Map<number, number>();
  /** physics-driven orientation (F_PHYS cars), curr + prev */
  qx: Float32Array;
  qy: Float32Array;
  qz: Float32Array;
  qw: Float32Array;
  pqx: Float32Array;
  pqy: Float32Array;
  pqz: Float32Array;
  pqw: Float32Array;
  capKin = 24;
  capPhys = 40;
  kinR = 90;
  nKin = 0;
  nPhys = 0;
  private assignT = 0;
  private hitT = 0;
  private hits = 0;
  private order: number[] = [];
  /** explosions requested by traffic (huge hits), processed next step to avoid re-entrancy */
  private pendingBlasts: number[] = [];
  onBlast: ((x: number, y: number, z: number, r: number) => void) | null = null;
  /** A physical traffic car took a heavy hit (its damage already added): carrier spill, tanker leak, explosions. */
  onHeavyHit: ((i: number, force: number) => void) | null = null;
  /**
   * R04 under fire: cars a gun points at get a solid kinematic body even far beyond `kinR` (a rooftop minigun on the
   * highway 500 m away), so the rounds hit them instead of passing through to the road. hotT = sim time the mark
   * holds to, hotW = how close to the line (0 = aimed at: lock / aim override) → the best `hotCap` cars get bodies.
   */
  hotT: Float32Array;
  private hotW: Float32Array;
  hotCap = 16;
  nHot = 0;
  private rays = new Float64Array(RAY_CAP * 6);
  private nRays = 0;
  private hotList: number[] = [];
  private byHot = (a: number, b: number): number => this.hotW[a] - this.hotW[b];

  constructor(private ctx: GameContext, private sim: TrafficSim) {
    const n = sim.cap;
    this.hotT = new Float32Array(n);
    this.hotW = new Float32Array(n);
    this.carSlot = new Int32Array(n).fill(-1);
    this.qx = new Float32Array(n);
    this.qy = new Float32Array(n);
    this.qz = new Float32Array(n);
    this.qw = new Float32Array(n).fill(1);
    this.pqx = new Float32Array(n);
    this.pqy = new Float32Array(n);
    this.pqz = new Float32Array(n);
    this.pqw = new Float32Array(n).fill(1);
  }

  /** The collider handle → traffic car (−1 if not traffic). */
  carOf(handle: number): number {
    return this.colToCar.get(handle) ?? -1;
  }

  hasBody(i: number): boolean {
    return this.carSlot[i] >= 0;
  }

  // ───────────────────────────── bodies ─────────────────────────────
  private acquire(i: number, dynamic: boolean): Slot | null {
    const { physics } = this.ctx;
    if (!physics?.world) return null;
    let s = this.pool.pop() ?? null;
    if (!s) {
      const body = physics.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -500, 0));
      const col = physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.9, 0.7, 2.2)
          .setCollisionGroups(groups(G.PARKED))
          .setFriction(0.55)
          .setRestitution(0.08)
          .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
          .setContactForceEventThreshold(TRAFFIC.wakeForce),
        body,
      );
      s = { body, col, car: -1, dynamic: false, rest: 0, age: 0, track: null };
      s.track = this.trackOpts(s);
      leakWatch.track(s, 'traffic.car'); // Z08: pooled slots stay in use; released when dropped for good
    }
    this.shape(s, i);
    s.body.setEnabled(true);
    s.car = i;
    s.dynamic = dynamic;
    s.rest = 0;
    s.age = 0;
    this.placeBody(s, i, true);
    s.body.setBodyType(dynamic ? RAPIER.RigidBodyType.Dynamic : RAPIER.RigidBodyType.KinematicPositionBased, true);
    if (dynamic) {
      s.body.setLinearDamping(0.12);
      s.body.setAngularDamping(0.5);
      s.body.enableCcd(true);
      this.budget(s);
    } else s.body.enableCcd(false);
    this.ctx.physics.tag(s.col, { kind: 'parkedCar', material: 'metal', data: { traffic: i } });
    this.colToCar.set(s.col.handle, i);
    this.carSlot[i] = this.slots.length;
    this.slots.push(s);
    return s;
  }

  /** The car's box (kind dims; R04 crush: only as tall as the flattened body, the same mass). */
  private shape(s: Slot, i: number): void {
    const k = KINDS[this.sim.kind[i]];
    const y0 = Math.min(0.35, k.hgt * 0.12);
    const hx = Math.max(0.5, k.wid * 0.48), hz = Math.max(1, k.len * 0.48);
    const hy = this.sim.crushed[i] ? Math.max(0.16, (CRUSH.sill + (k.hgt - CRUSH.sill) * CRUSH.k - y0) * 0.5) : Math.max(0.4, k.hgt * 0.42);
    // T2-N10 size ray: the box × the car's scale about its ground point, mass × s^2.2 (s³ wrecks the solver)
    const sc = this.sim.scale[i] || 1;
    _tv.x = hx * sc;
    _tv.y = hy * sc;
    _tv.z = hz * sc;
    s.col.setHalfExtents(_tv);
    _tv.x = 0;
    _tv.y = (hy + y0) * sc;
    _tv.z = 0;
    s.col.setTranslationWrtParent(_tv);
    const m = sc === 1 ? k.mass : Math.max(2, k.mass * Math.pow(sc, 2.2));
    s.col.setDensity(m / (8 * hx * hy * hz * sc * sc * sc));
  }

  /** T2-N10 size ray: re-shape car i's body (if it has one) after `sim.scale[i]` changed. The body, or null. */
  resize(i: number): RAPIER.RigidBody | null {
    const idx = this.carSlot[i];
    const s = idx >= 0 ? this.slots[idx] : null;
    if (!s) return null;
    this.shape(s, i);
    if (s.dynamic) {
      s.rest = 0;
      s.body.wakeUp();
    }
    return s.body;
  }

  /** The body of car i now (null = none: far, a frozen wreck). */
  bodyOfCar(i: number): RAPIER.RigidBody | null {
    const idx = this.carSlot[i];
    return idx >= 0 ? this.slots[idx].body : null;
  }

  /**
   * R04 crush: car i folds flat (the caller set `sim.crushed[i]`). It becomes / stays a physical wreck (woken with its
   * lane velocity when kinematic, a frozen wreck gets its body back) with the low crushed box. False = no body for it
   * (physics full or gone): the caller makes it a virtual wreck.
   */
  crush(i: number): boolean {
    const sim = this.sim;
    if (!(sim.flags[i] & F_ALIVE)) return false;
    let idx = this.carSlot[i];
    if (idx < 0 || !this.slots[idx].dynamic) {
      if (!(sim.flags[i] & F_PHYS)) this.wake(i);
      else this.makePhysical(i, 0, 0, 0);
      idx = this.carSlot[i];
    }
    const s = idx >= 0 ? this.slots[idx] : null;
    if (!s || !s.dynamic) return false;
    this.shape(s, i);
    s.rest = 0;
    s.body.wakeUp();
    return true;
  }

  /** R04 crush (`cars crush`): the flattened car is stamped into the road: most of its speed gone, a jolt down. */
  slam(i: number): void {
    const idx = this.carSlot[i];
    const s = idx >= 0 ? this.slots[idx] : null;
    if (!s || !s.dynamic) return;
    const lv = s.body.linvel(_tv);
    _tv.x = lv.x * 0.3;
    _tv.y = Math.min(lv.y, 0) - 5;
    _tv.z = lv.z * 0.3;
    s.body.setLinvel(_tv, true);
    _tv.x = (Math.random() - 0.5) * 0.8;
    _tv.y = (Math.random() - 0.5) * 0.6;
    _tv.z = (Math.random() - 0.5) * 0.8;
    s.body.setAngvel(_tv, true);
  }

  /**
   * R04 under fire: a blown tyre on side `side` (+1 = the car's right, −1 = its left). The car turns physical with its
   * lane speed, lurches toward the flat, yaws round and (fast, one in three) rolls. False = no body for it (far / full).
   */
  spinOut(i: number, side: number): boolean {
    const sim = this.sim;
    if (!(sim.flags[i] & F_ALIVE) || sim.flags[i] & F_PHYS) return false;
    const yw = sim.yaw[i], sp = sim.v[i];
    if (!this.wake(i)) return false;
    const idx = this.carSlot[i];
    const s = idx >= 0 ? this.slots[idx] : null;
    if (!s || !s.dynamic) return false;
    const fx = Math.sin(yw), fz = Math.cos(yw);
    const rx = -fz, rz = fx; // right = (-cos yaw, 0, sin yaw)
    const lat = side * (1.8 + Math.random() * 1.6);
    const lv = s.body.linvel(_pv);
    _tv.x = lv.x + rx * lat;
    _tv.y = lv.y + 0.4 + Math.random() * 0.6;
    _tv.z = lv.z + rz * lat;
    s.body.setLinvel(_tv, true);
    // yaw toward the flat (right flat → nose swings right = negative yaw rate) + a roll about the nose
    const wy = -side * (1.3 + Math.random() * 1.4);
    const wr = side * Math.min(2.6, sp * 0.07) * (Math.random() < 0.35 ? 1 : 0.3);
    _tv.x = fx * wr;
    _tv.y = wy;
    _tv.z = fz * wr;
    s.body.setAngvel(_tv, true);
    return true;
  }

  /**
   * Z05 physics budget: a pooled body that just turned dynamic is tracked as owner 'traffic', priority 6 (parked-car
   * class: slept late, never removed over maxBodies). When the budget would freeze it (settled 4 s, or far) we take
   * over: the car becomes our own body-less static wreck (still drawn by the batch, still an obstacle in the sim, a
   * sleeping body again within 40 m) and the body goes back to the pool. Cleanup (`cleanup`, god menu) tows it.
   * No `bury`: traffic has no per-car mesh (one BatchedMesh) and a frozen traffic wreck already costs no body.
   */
  private budget(s: Slot): void {
    if (s.track) this.ctx.physicsBudget?.track(s.body, s.track);
  }

  private trackOpts(s: Slot): TrackOptions {
    return {
      owner: 'traffic',
      priority: 6,
      onFreeze: () => {
        const k = s.car >= 0 ? this.carSlot[s.car] : -1;
        if (k < 0 || this.slots[k] !== s || !s.dynamic) return false;
        this.freezeSlot(k);
        return true;
      },
      onRemove: () => {
        const k = s.car >= 0 ? this.carSlot[s.car] : -1;
        if (k < 0 || this.slots[k] !== s) return;
        const i = s.car;
        if (s.dynamic) this.nPhys--;
        else this.nKin--;
        // the body + collider are removed by the budget right after: drop it from the slots, never pool it again
        this.colToCar.delete(s.col.handle);
        this.carSlot[i] = -1;
        s.car = -1;
        s.track = null;
        const last = this.slots.length - 1;
        if (k !== last) {
          this.slots[k] = this.slots[last];
          this.carSlot[this.slots[k].car] = k;
        }
        this.slots.pop();
        leakWatch.released(s);
        this.sim.flags[i] &= ~F_KIN;
        this.sim.remove(i); // towed: drops the visual (render.release) and the leak / fire
      },
    };
  }

  private releaseSlot(idx: number): void {
    const s = this.slots[idx];
    if (!s) return;
    this.colToCar.delete(s.col.handle);
    this.carSlot[s.car] = -1;
    s.car = -1;
    // Z05: a pooled body is ours alone (cleanup must never remove it); budget() tracks it again when it turns dynamic
    this.ctx.physicsBudget?.untrack(s.body);
    s.body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, false);
    s.body.setLinvel({ x: 0, y: 0, z: 0 }, false);
    s.body.setAngvel({ x: 0, y: 0, z: 0 }, false);
    s.body.setTranslation({ x: 0, y: -500 - this.pool.length * 6, z: 0 }, false);
    s.body.setEnabled(false);
    this.pool.push(s);
    // swap-remove
    const last = this.slots.length - 1;
    if (idx !== last) {
      this.slots[idx] = this.slots[last];
      this.carSlot[this.slots[idx].car] = idx;
    }
    this.slots.pop();
  }

  release(i: number): void {
    const idx = this.carSlot[i];
    if (idx >= 0) {
      if (this.slots[idx].dynamic) this.nPhys--;
      else this.nKin--;
      this.releaseSlot(idx);
    }
    this.sim.flags[i] &= ~F_KIN;
    this.hotT[i] = 0;
  }

  /** Teleport/aim the body at the sim pose (local coordinates). */
  private placeBody(s: Slot, i: number, hard: boolean): void {
    const sim = this.sim;
    const o = this.ctx.origin.offset;
    const lx = sim.x[i] - o.x, lz = sim.z[i] - o.z, ly = sim.y[i];
    if (sim.flags[i] & F_PHYS) _q.set(this.qx[i], this.qy[i], this.qz[i], this.qw[i]);
    else {
      _e.set(sim.pitch[i], sim.yaw[i], sim.roll[i], 'YXZ');
      _q.setFromEuler(_e);
    }
    _tv.x = lx;
    _tv.y = ly;
    _tv.z = lz;
    _rv.x = _q.x;
    _rv.y = _q.y;
    _rv.z = _q.z;
    _rv.w = _q.w;
    if (hard) {
      s.body.setTranslation(_tv, true);
      s.body.setRotation(_rv, true);
    } else {
      s.body.setNextKinematicTranslation(_tv);
      s.body.setNextKinematicRotation(_rv);
    }
  }

  // ───────────────────────────── per step (before the physics step) ─────────────────────────────
  fixedUpdate(dt: number): void {
    const sim = this.sim;
    this.hitT += dt;
    if (this.hitT > 0.25) {
      this.hitT = 0;
      this.hits = 0;
    }
    if (this.pendingBlasts.length) {
      const b = this.pendingBlasts.splice(0, this.pendingBlasts.length);
      for (let k = 0; k < b.length; k += 4) this.onBlast?.(b[k], b[k + 1], b[k + 2], b[k + 3]);
    }
    // R04 under fire: the gun rays of this step mark the cars they pass (body-less ones → assign at once)
    if (this.nRays) this.markHot();
    // (re)assign kinematic bodies to the nearest cars a few times per second
    this.assignT -= dt;
    if (this.assignT <= 0) {
      this.assignT = 0.12;
      this.assign();
    }
    // kinematic targets + predictive wake (the player about to ram a car)
    const v = this.ctx.vehicle;
    const pc = v?.active && v.chassis ? v.chassis : null;
    const pt = pc?.translation(_pt), pv = pc?.linvel(_pv);
    const o = this.ctx.origin.offset;
    for (let k = 0; k < this.slots.length; k++) {
      const s = this.slots[k];
      if (s.dynamic) continue;
      const i = s.car;
      if (sim.flags[i] & F_PHYS) continue;
      this.placeBody(s, i, false);
      if (pt && pv) {
        const dx = pt.x - (sim.x[i] - o.x), dz = pt.z - (sim.z[i] - o.z);
        const d2 = dx * dx + dz * dz;
        const reach = KINDS[sim.kind[i]].len * 0.5 + 3.2;
        if (d2 < reach * reach) {
          // closing speed of the player relative to this car
          const yw = sim.yaw[i];
          const cvx = Math.sin(yw) * sim.v[i], cvz = Math.cos(yw) * sim.v[i];
          const rvx = pv.x - cvx, rvz = pv.z - cvz;
          const d = Math.sqrt(d2) || 1;
          const closing = -(rvx * dx + rvz * dz) / d;
          if (closing > 3 && d < reach - 0.4) this.wake(i);
        }
      }
    }
  }

  private assign(): void {
    const sim = this.sim;
    const order = this.order;
    order.length = 0;
    const hot = this.hotList;
    hot.length = 0;
    const now = sim.time;
    const r2 = this.kinR * this.kinR;
    for (let i = 0; i < sim.cap; i++) {
      const f = sim.flags[i];
      if (!(f & F_ALIVE)) continue;
      if (f & F_PHYS) {
        // frozen wrecks near the player get a sleeping dynamic body back (solid, wakes on contact)
        const si = this.carSlot[i];
        if (si < 0 && sim.d2[i] < 40 * 40 && this.nPhys < this.capPhys) this.makePhysical(i, 0, 0, 0, true);
        // under fire: a frozen wreck far away gets a kinematic body where it lies (shoot it up)
        else if (this.hotT[i] > now && (si < 0 || !this.slots[si].dynamic)) hot.push(i);
        continue;
      }
      if (this.hotT[i] > now) hot.push(i);
      if (sim.d2[i] < r2) order.push(i);
    }
    order.sort((a, b) => sim.d2[a] - sim.d2[b]);
    if (order.length > this.capKin) order.length = this.capKin;
    const wanted = this.wantedMark;
    wanted.fill(0);
    for (const i of order) wanted[i] = 1;
    // under fire: the best-aimed cars that don't already have a near body, up to hotCap more
    if (hot.length > 1) hot.sort(this.byHot);
    let nh = 0;
    for (let k = 0; k < hot.length && nh < this.hotCap; k++) {
      const i = hot[k];
      if (wanted[i]) continue;
      wanted[i] = 1;
      hot[nh++] = i;
    }
    hot.length = nh;
    this.nHot = nh;
    // release kinematic bodies of cars that are no longer wanted
    for (let k = this.slots.length - 1; k >= 0; k--) {
      const s = this.slots[k];
      if (!s.dynamic && !wanted[s.car]) {
        sim.flags[s.car] &= ~F_KIN;
        this.nKin--;
        this.releaseSlot(k);
      }
    }
    for (const i of order) {
      if (this.carSlot[i] >= 0) continue;
      if (this.acquire(i, false)) {
        this.nKin++;
        sim.flags[i] |= F_KIN;
      }
    }
    for (const i of hot) {
      if (this.carSlot[i] >= 0) continue;
      if (this.acquire(i, false)) {
        this.nKin++;
        // (a frozen wreck's body stays where it lies: the kinematic loop skips F_PHYS cars)
        if (!(sim.flags[i] & F_PHYS)) sim.flags[i] |= F_KIN;
      }
    }
  }

  /** R04 under fire: a gun fired from `o` (LOCAL) along unit `d`: the cars near that line get solid bodies soon. */
  addRay(o: THREE.Vector3, d: THREE.Vector3): void {
    const k = (this.nRays < RAY_CAP ? this.nRays++ : RAY_CAP - 1) * 6;
    const off = this.ctx.origin.offset;
    const R = this.rays;
    R[k] = o.x + off.x;
    R[k + 1] = o.y;
    R[k + 2] = o.z + off.z;
    R[k + 3] = d.x;
    R[k + 4] = d.y;
    R[k + 5] = d.z;
  }

  /** R04 under fire: something aims right at car i (lock-on, the agent's aim): top priority for a body. */
  markAimed(i: number): void {
    const sim = this.sim;
    if (!(sim.flags[i] & F_ALIVE)) return;
    const was = this.hotT[i] > sim.time;
    this.hotT[i] = sim.time + TRAFFIC.shoot.hotHold;
    this.hotW[i] = 0;
    if (!was && this.carSlot[i] < 0) this.assignT = Math.min(this.assignT, 0.02);
  }

  /** The pending rays mark every car within pad + t × cone of them (ahead of the muzzle, within hotRange). */
  private markHot(): void {
    const sim = this.sim;
    const S = TRAFFIC.shoot;
    const R = this.rays, nr = this.nRays;
    this.nRays = 0;
    const until = sim.time + S.hotHold;
    const range = S.hotRange, cone = S.hotCone, pad = S.hotPad;
    let need = false;
    for (let i = 0; i < sim.cap; i++) {
      if (!(sim.flags[i] & F_ALIVE)) continue;
      const cx = sim.x[i], cy = sim.y[i] + 0.9, cz = sim.z[i];
      let best = 9;
      for (let k = 0; k < nr * 6; k += 6) {
        const ex = cx - R[k], ey = cy - R[k + 1], ez = cz - R[k + 2];
        const t = ex * R[k + 3] + ey * R[k + 4] + ez * R[k + 5];
        if (t < -4 || t > range) continue;
        const p2 = ex * ex + ey * ey + ez * ez - t * t;
        const lim = sim.halfL[i] + pad + (t > 0 ? t * cone : 0);
        if (p2 > lim * lim) continue;
        const w = Math.sqrt(p2 > 0 ? p2 : 0) / lim;
        if (w < best) best = w;
      }
      if (best > 1) continue;
      // (the best line of a recent mark is kept while it holds: a sweep never demotes the car aimed at)
      if (this.hotT[i] <= sim.time || best < this.hotW[i]) this.hotW[i] = best;
      if (this.hotT[i] <= sim.time && this.carSlot[i] < 0) need = true;
      this.hotT[i] = until;
    }
    if (need) this.assignT = Math.min(this.assignT, 0.02);
  }
  private wantedMark = new Uint8Array(0);

  ensureCapacity(): void {
    if (this.wantedMark.length !== this.sim.cap) this.wantedMark = new Uint8Array(this.sim.cap);
  }

  // ───────────────────────────── conversion ─────────────────────────────
  /** Kinematic → physical with the car's lane velocity. */
  wake(i: number): boolean {
    const sim = this.sim;
    if (!(sim.flags[i] & F_ALIVE) || sim.flags[i] & F_PHYS) return false;
    const yw = sim.yaw[i];
    const sp = sim.flags[i] & F_REVERSE ? -2.5 : sim.v[i];
    return this.makePhysical(i, Math.sin(yw) * sp, 0, Math.cos(yw) * sp);
  }

  /** Make car i a dynamic body (velocity absolute frame = local frame). Frees the oldest resting wreck if full. */
  makePhysical(i: number, vx: number, vy: number, vz: number, sleeping = false): boolean {
    const sim = this.sim;
    if (!(sim.flags[i] & F_ALIVE)) return false;
    if (!this.ctx.physics?.world) return false;
    let idx = this.carSlot[i];
    // (a far car under fire may hold a kinematic body: it never turns dynamic out there, no ground to land on)
    if (sim.d2[i] > PHYS_FAR2 && !(idx >= 0 && this.slots[idx].dynamic)) return false;
    if (!(idx >= 0 && !this.slots[idx].dynamic) && this.nPhys >= this.capPhys) {
      if (!this.freezeOne()) return false;
      idx = this.carSlot[i];
    }
    // orientation: from the sim pose (it stays the physics orientation from now on)
    if (!(sim.flags[i] & F_PHYS)) {
      _e.set(sim.pitch[i], sim.yaw[i], sim.roll[i], 'YXZ');
      _q.setFromEuler(_e);
      this.qx[i] = this.pqx[i] = _q.x;
      this.qy[i] = this.pqy[i] = _q.y;
      this.qz[i] = this.pqz[i] = _q.z;
      this.qw[i] = this.pqw[i] = _q.w;
    }
    const wasWreck = (sim.flags[i] & F_WRECK) !== 0;
    if (!(sim.flags[i] & F_PHYS)) sim.wreckT[i] = 0;
    sim.flags[i] |= F_PHYS;
    sim.flags[i] &= ~(F_BRAKE | F_LC | F_IND_L | F_IND_R | F_CURVE | F_REVERSE | F_PANIC);
    if (wasWreck) {
      sim.flags[i] &= ~F_WRECK;
      sim.wrecks = Math.max(0, sim.wrecks - 1);
    }
    sim.detachPublic(i);
    let s: Slot | null;
    if (idx >= 0) {
      s = this.slots[idx];
      if (!s.dynamic) {
        this.nKin--;
        s.dynamic = true;
        s.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
        s.body.setLinearDamping(0.12);
        s.body.setAngularDamping(0.5);
        s.body.enableCcd(true);
        this.budget(s);
        this.nPhys++;
      }
    } else {
      s = this.acquire(i, true);
      if (!s) return false;
      this.nPhys++;
    }
    sim.flags[i] &= ~F_KIN;
    s.rest = 0;
    s.body.setLinvel({ x: vx, y: vy, z: vz }, true);
    s.body.setAngvel({ x: 0, y: (Math.random() - 0.5) * 0.4, z: 0 }, true);
    if (sleeping) s.body.sleep();
    return true;
  }

  /** Freeze the physical car that has rested longest (or the farthest one). */
  private freezeOne(): boolean {
    let best = -1, score = -Infinity;
    for (let k = 0; k < this.slots.length; k++) {
      const s = this.slots[k];
      if (!s.dynamic) continue;
      const sc = s.rest * 100 + this.sim.d2[s.car] * 0.001;
      if (sc > score) {
        score = sc;
        best = k;
      }
    }
    if (best < 0) return false;
    this.freezeSlot(best);
    return true;
  }

  private freezeSlot(k: number): void {
    const s = this.slots[k];
    const i = s.car;
    this.nPhys--;
    this.releaseSlot(k);
    this.sim.flags[i] |= F_PHYS; // stays a physics-posed static wreck
    this.pqx[i] = this.qx[i];
    this.pqy[i] = this.qy[i];
    this.pqz[i] = this.qz[i];
    this.pqw[i] = this.qw[i];
    this.sim.px[i] = this.sim.x[i];
    this.sim.py[i] = this.sim.y[i];
    this.sim.pz[i] = this.sim.z[i];
  }

  /** Radial blast: wake cars in range and kick them (absolute centre). */
  blast(ax: number, ay: number, az: number, radius: number, strength: number): number {
    const sim = this.sim;
    let n = 0;
    const R = radius;
    for (let i = 0; i < sim.cap; i++) {
      const f = sim.flags[i];
      if (!(f & F_ALIVE)) continue;
      const dx = sim.x[i] - ax, dz = sim.z[i] - az, dy = sim.y[i] + 0.8 - ay;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > R) continue;
      const fall = 1 - d / R;
      sim.dmg[i] += fall * strength * 1.2;
      if (d < R * 0.45) sim.flags[i] |= F_CHAR;
      if (sim.d2[i] > 420 * 420) {
        // out of physics range: a virtual wreck
        if (!(f & F_PHYS)) sim.toWreck(i, fall);
        n++;
        continue;
      }
      // (a frozen wreck may hold a kinematic body while under fire: make it dynamic too)
      if (!(f & F_PHYS) || this.carSlot[i] < 0 || !this.slots[this.carSlot[i]].dynamic) {
        if (!this.makePhysical(i, 0, 0, 0)) {
          if (!(f & F_PHYS)) sim.toWreck(i, fall);
          continue;
        }
      }
      const s = this.slots[this.carSlot[i]];
      if (!s) continue;
      // velocity kick (the body's mass properties may not be recomputed yet right after the type switch)
      const dv = strength * fall * (KINDS[sim.kind[i]].heavy ? 6 : 11);
      const inv = 1 / (d || 1);
      const lv = s.body.linvel();
      s.body.wakeUp();
      s.body.setLinvel({ x: lv.x + dx * inv * dv, y: lv.y + (Math.max(0, dy * inv) + 0.75) * dv, z: lv.z + dz * inv * dv }, true);
      const av = s.body.angvel(), w = dv * 0.35;
      s.body.setAngvel({ x: av.x + (Math.random() - 0.5) * w, y: av.y + (Math.random() - 0.5) * w * 0.6, z: av.z + (Math.random() - 0.5) * w }, true);
      n++;
    }
    return n;
  }

  // ───────────────────────────── after the physics step ─────────────────────────────
  postStep(dt: number): void {
    const sim = this.sim;
    const o = this.ctx.origin.offset;
    for (let k = this.slots.length - 1; k >= 0; k--) {
      const s = this.slots[k];
      if (!s.dynamic) continue;
      const i = s.car;
      const t = s.body.translation(_pt), r = s.body.rotation(_pr);
      sim.px[i] = sim.x[i];
      sim.py[i] = sim.y[i];
      sim.pz[i] = sim.z[i];
      this.pqx[i] = this.qx[i];
      this.pqy[i] = this.qy[i];
      this.pqz[i] = this.qz[i];
      this.pqw[i] = this.qw[i];
      sim.x[i] = t.x + o.x;
      sim.y[i] = t.y;
      sim.z[i] = t.z + o.z;
      this.qx[i] = r.x;
      this.qy[i] = r.y;
      this.qz[i] = r.z;
      this.qw[i] = r.w;
      s.age += dt;
      const lv = s.body.linvel(_pv), av = s.body.angvel(_pa);
      const still = s.body.isSleeping() || (lv.x * lv.x + lv.y * lv.y + lv.z * lv.z < 0.09 && av.x * av.x + av.y * av.y + av.z * av.z < 0.09);
      s.rest = still ? s.rest + dt : 0;
      if (t.y < -400) {
        sim.remove(i);
        continue;
      }
      if (s.rest > TRAFFIC.wreckRest) this.freezeSlot(k);
    }
  }

  /** Contact event: wake kinematic cars that get hit hard; crunch sounds for physical ones. */
  onContact(h1: number, h2: number, tag1: ColliderTag | null, tag2: ColliderTag | null, force: number): void {
    const a = this.colToCar.get(h1) ?? -1, b = this.colToCar.get(h2) ?? -1;
    if (a < 0 && b < 0) return;
    for (const [car, otherTag, other] of [[a, tag2, b], [b, tag1, a]] as const) {
      if (car < 0) continue;
      const f = this.sim.flags[car];
      if (!(f & F_PHYS)) {
        if (force > TRAFFIC.wakeForce && otherTag && otherTag.kind !== 'road' && otherTag.kind !== 'ground' && otherTag.kind !== 'building') this.wake(car);
      } else if (other < 0 || car < other) {
        this.crunch(car, force);
      }
    }
  }

  private crunch(i: number, force: number): void {
    if (force < 9e4 || this.hits > 3) return;
    this.hits++;
    const sim = this.sim;
    const o = this.ctx.origin.offset;
    _v.set(sim.x[i] - o.x, sim.y[i] + 0.8, sim.z[i] - o.z);
    const speed = Math.min(30, Math.sqrt(force) / 70);
    this.ctx.events.emit('parkedCarHit', { position: _v, speed });
    sim.dmg[i] += force / (KINDS[sim.kind[i]].heavy ? 5e6 : 2.6e6);
    if (force > 2e5) this.onHeavyHit?.(i, force);
  }

  /** Queue a traffic explosion (processed next step: no re-entrancy). */
  queueBlast(x: number, y: number, z: number, r: number): void {
    this.pendingBlasts.push(x, y, z, r);
  }

  /** G07 flat worlds: drop the queued blasts (their cars are gone; nothing goes off when Earth is back). */
  clearBlasts(): void {
    this.pendingBlasts.length = 0;
  }

  get count(): number {
    return this.slots.length;
  }

  dispose(): void {
    const { physics } = this.ctx;
    for (const s of [...this.slots, ...this.pool]) {
      this.colToCar.delete(s.col.handle);
      physics?.removeBody(s.body);
      leakWatch.released(s);
    }
    this.slots.length = 0;
    this.pool.length = 0;
    this.carSlot.fill(-1);
  }
}
// keep F_LC etc. referenced for readers of the flag set
void F_HAZARD;
