import * as THREE from 'three';
import { RAPIER, G, groups } from '../../../core/Physics';
import type { GameContext } from '../../../game/contracts';
import type { FleetSystem } from '../../fleet/FleetSystem';
import type { FleetVehicle } from '../../fleet/FleetVehicle';
import type { DefBatch } from '../../fleet/render/FleetRenderer';
import { CARRIER } from '../geo';
import type { TrailerRig } from '../TrailerRig';
import { TrailerSense, trailerMatrix, type Cargo } from './Cargo';

/**
 * V03 · Car carrier: 4 + 4 cars on two open decks, drawn as V01 batch instances locked to deck slots (no bodies), each
 * with a box collider on the trailer while loaded (a side hit stops on the cars, not inside them). They spill when the
 * trailer rolls past 25°, takes 60 dp, hits something hard (a jolt at speed) or on V (the ramps drop): each car becomes
 * a physics fleet car at its exact slot pose and velocity, upper deck first, 80 ms apart, with a somersault kick that
 * grows with the crash.
 */

const UPPER = ['sedan', 'sports', 'wagon', 'taxi', 'coupe2', 'cabrio', 'muscle2', 'super', 'rally', 'police', 'hyper'];
const LOWER = ['micro', 'hatch'];
/** Deck slots: deck 1 = upper (spilled first), z centre, pitch (rad) of the car on its ramp. */
const SLOTS: { up: boolean; z: number; pitch: number }[] = [
  { up: true, z: 5.75, pitch: 0.05 },
  { up: true, z: 1.9, pitch: -0.04 },
  { up: true, z: -1.95, pitch: 0.05 },
  { up: true, z: -5.8, pitch: -0.03 },
  { up: false, z: 2.9, pitch: 0.03 },
  { up: false, z: -0.2, pitch: -0.03 },
  { up: false, z: -3.3, pitch: 0.03 },
  { up: false, z: -6.4, pitch: -0.02 },
];

interface Slot {
  def: string;
  color: THREE.Color;
  batch: DefBatch | null;
  bslot: number;
  local: THREE.Matrix4;
  half: THREE.Vector3;
  col: RAPIER.Collider | null;
  on: boolean;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };

export class CarrierCargo implements Cargo {
  private slots: Slot[] = [];
  private queue: number[] = [];
  private queueT = 0;
  private kick = 1;
  /** Velocity the cars keep from a crash jolt (they fly on over the cab). */
  private carry = new THREE.Vector3();
  private sense: TrailerSense;
  private dp0 = 0;

  constructor(
    private ctx: GameContext,
    private rig: TrailerRig,
  ) {
    this.sense = new TrailerSense(rig);
    this.load();
  }

  get loaded(): number {
    let n = 0;
    for (const s of this.slots) if (s.on) n++;
    return n;
  }

  private get fleet(): FleetSystem | null {
    return (this.ctx.fleet as unknown as FleetSystem | undefined) ?? null;
  }

  private load(): void {
    const fleet = this.fleet;
    if (!fleet) return;
    this.clear();
    const s = this.rig.fv.scale;
    for (const sl of SLOTS) {
      const pool = sl.up ? UPPER : LOWER;
      const def = fleet.def(pool[Math.floor(Math.random() * pool.length)]) ?? fleet.def('sedan');
      if (!def) continue;
      const color = new THREE.Color(def.body.palette[Math.floor(Math.random() * def.body.palette.length)] ?? '#ff7a6b');
      const local = new THREE.Matrix4().compose(
        new THREE.Vector3(0, sl.up ? CARRIER.upperY : CARRIER.lowerY, sl.z),
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -sl.pitch),
        new THREE.Vector3(1, 1, 1),
      );
      const half = new THREE.Vector3(def.body.width / 2, def.body.height / 2, def.body.length / 2);
      const batch = fleet.batch(def.id) as DefBatch;
      const bslot = batch.add(_m.identity(), color, Math.random());
      // cargo collider on the trailer body (model space × scale)
      let col: RAPIER.Collider | null = null;
      const body = this.rig.fv.body;
      if (body) {
        _q.setFromAxisAngle(_v.set(1, 0, 0), -sl.pitch);
        const desc = RAPIER.ColliderDesc.cuboid(half.x * 0.92 * s, half.y * 0.85 * s, half.z * 0.92 * s)
          .setTranslation(0, ((sl.up ? CARRIER.upperY : CARRIER.lowerY) + half.y) * s, sl.z * s)
          .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setDensity(0)
          .setFriction(0.5)
          .setCollisionGroups(groups(G.PARKED, G.ALL))
          .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
          .setContactForceEventThreshold(this.rig.fv.mass * 160);
        col = this.ctx.physics.world.createCollider(desc, body);
        this.ctx.physics.tag(col, { kind: 'parkedCar', material: 'metal', data: { fleet: this.rig.fv.id } });
        fleet.colliders.set(col.handle, this.rig.fv);
      }
      this.slots.push({ def: def.id, color, batch, bslot, local, half, col, on: true });
    }
    this.dp0 = this.rig.fv.dp;
    this.sense.reset();
    this.update(0);
  }

  private dropCollider(sl: Slot): void {
    const c = sl.col;
    sl.col = null;
    if (!c) return;
    this.fleet?.colliders.delete(c.handle);
    if (c.isValid()) this.ctx.physics.removeCollider(c);
  }

  private clear(): void {
    for (const sl of this.slots) {
      if (sl.on) sl.batch?.remove(sl.bslot);
      this.dropCollider(sl);
    }
    this.slots.length = 0;
    this.queue.length = 0;
  }

  /** Queue every loaded car to spill (upper deck first, or rear first for the ramps). */
  private spillAll(kick: number, rearFirst = false, carry?: THREE.Vector3): number {
    if (this.queue.length) return 0;
    if (carry) this.carry.copy(carry).multiplyScalar(0.9);
    else this.carry.set(0, 0, 0);
    const order = this.slots.map((_, i) => i).filter((i) => this.slots[i].on);
    if (rearFirst) order.sort((a, b) => SLOTS[a].z - SLOTS[b].z);
    if (!order.length) return 0;
    this.queue.push(...order);
    this.queueT = 0;
    this.kick = kick;
    return order.length;
  }

  fn(): string {
    const n = this.spillAll(0.15, true);
    return n ? `Ramps down: ${n} cars roll off` : 'The decks are empty (R reloads)';
  }

  fixedUpdate(): void {
    if (!this.rig.alive) return;
    this.sense.step();
    if (this.queue.length || !this.loaded) return;
    const sn = this.sense;
    if (sn.tilt > 25) this.spillAll(0.6);
    else if (sn.jolt > 7 && sn.preSpeed > 12) this.spillAll(Math.min(2.5, 0.6 + sn.preSpeed / 18), false, sn.lost);
    else if (this.rig.fv.dp - this.dp0 >= 60) this.spillAll(0.8);
  }

  update(dt: number): void {
    // locked to the trailer (interpolated pose)
    trailerMatrix(this.rig, _m);
    for (const sl of this.slots) {
      if (!sl.on || !sl.batch) continue;
      _m2.multiplyMatrices(_m, sl.local);
      sl.batch.set(sl.bslot, _m2);
    }
    // staggered spill
    if (!this.queue.length) return;
    this.queueT -= dt;
    if (this.queueT > 0) return;
    this.queueT = 0.08;
    const i = this.queue.shift()!;
    this.spillOne(this.slots[i]);
    if (!this.queue.length) this.ctx.events.emit('trucks.spill', { kind: 'cars', count: SLOTS.length });
  }

  /** One car leaves its slot as a physics fleet car at the exact slot pose and the trailer's velocity there. */
  private spillOne(sl: Slot | undefined): void {
    if (!sl || !sl.on) return;
    sl.on = false;
    sl.batch?.remove(sl.bslot);
    this.dropCollider(sl);
    const fleet = this.fleet;
    const body = this.rig.fv.body;
    if (!fleet || !body) return;
    const s = this.rig.fv.scale;
    const t = body.translation(_rt);
    const r = body.rotation(_rq);
    _qb.set(r.x, r.y, r.z, r.w);
    _m.compose(_p.set(t.x, t.y, t.z), _qb, _s.set(s, s, s));
    _m2.multiplyMatrices(_m, sl.local).decompose(_p, _q, _s);
    const vp = body.velocityAtPoint(_p);
    _v.set(vp.x, vp.y, vp.z).add(this.carry);
    // the kick: up and a somersault about the trailer's cross axis (bigger crash = wilder)
    const k = this.kick;
    _v.y += 1.5 + 3 * k * Math.random();
    _w.set(1, 0, 0).applyQuaternion(_qb).multiplyScalar((Math.random() < 0.5 ? -1 : 1) * (0.5 + 3.5 * k * Math.random()));
    _w.y += (Math.random() - 0.5) * 2 * k;
    const yaw = Math.atan2(2 * (_q.w * _q.y + _q.x * _q.z), 1 - 2 * (_q.y * _q.y + _q.x * _q.x));
    const h = fleet.spawn(sl.def, { position: { x: _p.x, y: _p.y, z: _p.z }, yaw }, { color: `#${sl.color.getHexString()}`, ai: 'none', velocity: _v, scale: s });
    const car = h as FleetVehicle | null;
    if (!car || !car.body) return;
    if (car.frozen) {
      car.awaitGround = false;
      car.unfreeze();
    }
    car.teleport(_p, _q, _v);
    car.body.setAngvel({ x: _w.x, y: _w.y, z: _w.z }, true);
    car.body.enableCcd(_v.lengthSq() > 100);
  }

  reload(): void {
    this.load();
  }

  onDeath(): void {
    this.spillAll(1.6);
  }

  dispose(): void {
    this.clear();
  }
}
