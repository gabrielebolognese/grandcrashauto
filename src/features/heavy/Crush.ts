import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { HEAVY } from './config';
import { crunch } from './sfx';

const MAXC = 16;
const _p = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion();
const _w = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rc = { x: 0, y: 0, z: 0 };
const SWEEP_GROUPS = groups(G.ALL, G.PARKED);

/**
 * V04 · Wheel / track crush (miner, behemoth, tank, dozer…): every other fixed step, the raycast wheels of a heavy
 * machine that stand on a vehicle sum their suspension load per collider (the controller already computed the
 * contacts: no extra rays). A fleet vehicle under more than max(8 t, 1.5 × its own mass) is crushed flat (V05 crushed
 * state: body at 35 % height, glass out, tyres flat, silent: crushed cars don't explode) and D01 'crush' hits whatever
 * else is under the wheel; a props parked car is slammed down. A bus (11 t) needs the miner, the behemoth or the tank.
 */
export class Crush {
  private handles = new Float64Array(MAXC);
  private loads = new Float32Array(MAXC);
  private px = new Float32Array(MAXC);
  private py = new Float32Array(MAXC);
  private pz = new Float32Array(MAXC);
  private n = 0;
  private tick = 0;
  /** Collider handle → game time it may be crushed again. */
  private cool = new Map<number, number>();
  private time = 0;
  count = 0;
  private sweepT = 0;
  private shape = new RAPIER.Cuboid(1, 1, 1);
  private found = new Float64Array(MAXC);
  private nFound = 0;
  private readonly onFound = (c: RAPIER.Collider): boolean => {
    if (this.nFound < MAXC) {
      for (let k = 0; k < this.nFound; k++) if (this.found[k] === c.handle) return true;
      this.found[this.nFound++] = c.handle;
    }
    return true;
  };

  constructor(private ctx: GameContext) {}

  /**
   * Big tyres (behemoth, miner): a raycast wheel is one thin line, so 10 times a second the VOLUME of every tyre (its
   * width × the lower half of its height × 1.5 r long) is searched for vehicles: whatever is under a tyre and lighter
   * than 2/3 of that wheel's share of the truck is crushed flat.
   */
  sweep(dt: number, c: RAPIER.DynamicRayCastVehicleController | null, body: RAPIER.RigidBody | null, massKg: number, sourceRef: unknown): void {
    if (!c || !body) return;
    this.sweepT += dt;
    if (this.sweepT < 0.1) return;
    this.sweepT = 0;
    const nW = c.numWheels();
    if (!nW) return;
    const t = body.translation(_rt);
    const r = body.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    const share = massKg / nW / 1000;
    const fleet = this.ctx.fleet as FleetSystem | undefined;
    if (!fleet) return;
    const w = this.ctx.physics.world;
    for (let i = 0; i < nW; i++) {
      const cp = c.wheelChassisConnectionPointCs(i, _rc);
      const rad = c.wheelRadius(i) ?? 0;
      if (!cp || rad < 1) continue;
      const len = c.wheelSuspensionLength(i) ?? 0;
      _w.set(cp.x, cp.y - len - rad * 0.45, cp.z).applyQuaternion(_q);
      _w.x += t.x;
      _w.y += t.y;
      _w.z += t.z;
      const he = this.shape.halfExtents;
      he.x = rad * 0.36;
      he.y = rad * 0.55;
      he.z = rad * 0.75;
      this.nFound = 0;
      try {
        w.intersectionsWithShape(_w, _q, this.shape, this.onFound, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, SWEEP_GROUPS, undefined, body);
      } catch {
        continue;
      }
      for (let k = 0; k < this.nFound; k++) {
        const h = this.found[k];
        // T5 hook (R04): a traffic car under the tyre folds flat too (TrafficApi.crush, same rule: lighter than 2/3 of
        // this wheel's share; a truck too heavy for it stays whole)
        if (!fleet.colliders.has(h)) {
          const until = this.cool.get(h);
          if ((until === undefined || until <= this.time) && share >= HEAVY.crush.minLoadT && this.ctx.features.traffic?.crush(h, (share * 1000) / 1.5)) {
            this.cool.set(h, this.time + 30);
            this.hit(_p.copy(_w), share, 'parked', sourceRef);
          }
          continue;
        }
        const v = fleet.colliders.get(h) as FleetVehicle | undefined;
        if (!v || !v.alive || v.dead || share < Math.max(HEAVY.crush.minLoadT, (1.5 * v.mass) / 1000)) continue;
        const until = this.cool.get(h);
        if (until !== undefined && until > this.time) continue;
        this.cool.set(h, this.time + 30);
        v.crush();
        _p.copy(v.position);
        this.hit(_p, share, 'fleet', sourceRef);
        const vb = v.body;
        if (vb) {
          vb.wakeUp();
          _imp.x = 0;
          _imp.y = -v.mass * 3;
          _imp.z = 0;
          vb.applyImpulse(_imp, true);
        }
      }
    }
  }

  /** One step for a controller (the driven machine / big truck). `self` = its own fleet vehicle (never crushed). */
  step(dt: number, c: RAPIER.DynamicRayCastVehicleController | null, self: unknown, sourceRef: unknown): void {
    this.time += dt;
    if (!c || (this.tick++ & 1)) return;
    const C = HEAVY.crush;
    const phys = this.ctx.physics;
    this.n = 0;
    const nW = c.numWheels();
    for (let i = 0; i < nW; i++) {
      if (!c.wheelIsInContact(i)) continue;
      const col = c.wheelGroundObject(i);
      if (!col) continue;
      const tag = phys.tagOf(col.handle);
      if (!tag || tag.kind !== 'parkedCar') continue;
      const f = c.wheelSuspensionForce(i) ?? 0;
      if (!(f > 0)) continue;
      const cp = c.wheelContactPoint(i, _rv);
      const h = col.handle;
      let k = 0;
      while (k < this.n && this.handles[k] !== h) k++;
      if (k === this.n) {
        if (this.n >= MAXC) continue;
        this.handles[k] = h;
        this.loads[k] = 0;
        this.px[k] = cp ? cp.x : 0;
        this.py[k] = cp ? cp.y : 0;
        this.pz[k] = cp ? cp.z : 0;
        this.n++;
      }
      this.loads[k] += f;
    }
    if (!this.n) return;
    const g = Math.abs(phys.world.gravity.y) || 9.81;
    const fleet = this.ctx.fleet as FleetSystem | undefined;
    for (let k = 0; k < this.n; k++) {
      const h = this.handles[k];
      const loadT = this.loads[k] / g / 1000;
      if (loadT < C.minLoadT) continue;
      const until = this.cool.get(h);
      if (until !== undefined && until > this.time) continue;
      _p.set(this.px[k], this.py[k], this.pz[k]);
      const v = fleet?.colliders.get(h) as FleetVehicle | undefined;
      if (v) {
        if (v === self || !v.alive) continue;
        if (loadT < Math.max(C.minLoadT, (1.5 * v.mass) / 1000)) continue;
        this.cool.set(h, this.time + 30);
        if (!v.dead) {
          v.crush();
          this.hit(_p, loadT, 'fleet', sourceRef);
        }
        // squash it down onto the road
        const b = v.body;
        if (b) {
          b.wakeUp();
          _imp.x = 0;
          _imp.y = -v.mass * 3;
          _imp.z = 0;
          b.applyImpulse(_imp, true);
        }
        continue;
      }
      // a props parked car (or anything else parked): slammed down, D01 crush under the wheel
      this.cool.set(h, this.time + C.cooldown * 4);
      // T5 hook (R04): a traffic car folds flat first (TrafficApi.crush: woken, flattened, dead; one heavier than this
      // load / 1.5 stays whole), then the slam below stamps it into the road
      this.ctx.features.traffic?.crush(h, (loadT * 1000) / 1.5);
      const col = phys.world.getCollider(h);
      const b = col?.parent();
      if (b && b.isDynamic()) {
        _imp.x = 0;
        _imp.y = -b.mass() * C.propDown;
        _imp.z = 0;
        b.applyImpulse(_imp, true);
      }
      this.hit(_p, loadT, 'parked', sourceRef);
    }
    // forget old cooldowns now and then
    if (this.cool.size > 64) for (const [hh, t] of this.cool) if (t < this.time) this.cool.delete(hh);
  }

  private hit(p: THREE.Vector3, loadT: number, what: 'fleet' | 'parked', sourceRef: unknown): void {
    const ctx = this.ctx;
    const C = HEAVY.crush;
    this.count++;
    ctx.damage?.apply({ position: p, radius: 2.4, impulse: 2, damage: C.dp, kind: 'crush', source: 'heavy.crush', sourceRef, falloff: 'smooth' });
    try {
      ctx.fx.glassShards(p, 18);
      ctx.fx.dust(p, 0.9);
      ctx.fx.sparks(p, UP, 0.6);
    } catch {
      /* fx */
    }
    crunch(ctx, p, Math.min(1.3, 0.6 + loadT / 60));
    ctx.events.emit('heavy.crush', { position: p, load: loadT, what });
    ctx.events.emit('vibrate', { pattern: [40, 20, 60] });
  }
}
