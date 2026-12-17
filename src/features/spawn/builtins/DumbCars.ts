import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { BodyInterpolator, G, groups, RAPIER as R } from '../../../core/Physics';
import type { CarVisual, FireHandle, GameContext } from '../../../game/contracts';
import type { SpawnAt, SpawnHandle } from '../../../game/registry';
import { stockBuild, type CarModelId } from '../../../vehicle/CarBuild';
import type { DestructibleHandle } from '../../damage/types';
import { track, untrack } from '../budget';
import { SPAWN } from '../config';
import { len2 } from '../../../core/math';

/**
 * G04 · `god.dumb-car.<model>`: the car factory's low-LOD visual on ONE dynamic box body (chassis box + a low-friction
 * wheel block, so it rolls when shoved and scrapes when it lands on its roof), tagged parkedCar / metal in G.PARKED.
 * D01: dents where it is hit, cracked then shattered glass, and at 0 hp it blows up (D01 secondary) and burns as a
 * charred wreck. Interpolated (BodyInterpolator); no collider under it yet = disabled until the terrain streams in.
 * G06 (editor): full rotation + per-axis scale (visual root, both colliders, mass, D01 bounds, blast), and a handle
 * that freezes / moves / re-sizes it live (setFrozen / setPose / setScale) with its root as `object` (exact bounds).
 */

interface DumbCar {
  vis: CarVisual;
  body: RAPIER.RigidBody;
  interp: BodyInterpolator;
  dmg: DestructibleHandle | null;
  fire: FireHandle | null;
  alive: boolean;
  wrecked: boolean;
  waiting: boolean;
  hpMax: number;
  glass: 0 | 1 | 2;
  center: THREE.Vector3;
  /** Cruise speed (m/s) for moving / ONCOMING cars; 0 = coasting (a hard hit, a flip or 0.5 hp stops it). */
  drive: number;
  mass: number;
  /** Unscaled mass (kg) and collider shapes (G06 setScale rebuilds from these). */
  mass0: number;
  he0: THREE.Vector3;
  off0: THREE.Vector3;
  low0: number;
  blockH0: number;
  cols: number[];
  /** Per-axis scale (= root.scale). */
  sc: THREE.Vector3;
  /** G06: placement point (LOCAL, the wheels' contact) + rotation; frozen = BUILD (disabled, no reads). */
  gp: THREE.Vector3;
  gq: THREE.Quaternion;
  frozen: boolean;
}

const PAINTS = ['#e8574a', '#f2b134', '#4fb6c9', '#3e4a5c', '#9ee0c8', '#b8a6e8', '#ffb38a', '#f4f1ea', '#2a2d36', '#5cc8d6', '#ff7a6b', '#7dbb6e'];
export const DUMB_MODELS: readonly CarModelId[] = ['coupe', 'muscle', 'hatch', 'suv'];

const _p = new THREE.Vector3();
/** Reused Rapier getter targets. */
const _rv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _rr = { x: 0, y: 0, z: 0, w: 1 } as RAPIER.Rotation;
const _q = new THREE.Quaternion();
const _l = new THREE.Vector3();
const _d = new THREE.Vector3();
const _inv = new THREE.Matrix4();
const _down = new THREE.Vector3(0, -1, 0);
const _ray = new THREE.Vector3();
const _fq = new THREE.Quaternion();
const _fw = new THREE.Vector3();
const _sc = new THREE.Vector3();
const _rz = { x: 0, y: 0, z: 0 } as RAPIER.Vector;

/** SpawnAt.scale / setScale → per-axis factors (0.1–10). */
function scaleOf(s: number | THREE.Vector3 | undefined, out: THREE.Vector3): THREE.Vector3 {
  const c = (v: number) => (Number.isFinite(v) ? Math.max(0.1, Math.min(10, v)) : 1);
  if (s === undefined) return out.set(1, 1, 1);
  if (typeof s === 'number') return out.setScalar(c(s));
  return out.set(c(s.x), c(s.y), c(s.z));
}

/** Mass factor of a scaled car (volume, clamped: a 10× car must not make the solver explode). */
function massK(sc: THREE.Vector3): number {
  return Math.max(0.05, Math.min(60, sc.x * sc.y * sc.z));
}

/** T2-N10: a spawned crate / dumb car the size ray re-sizes live (scale = a linear measure, 1 = as spawned). */
export interface SizedSpawn {
  readonly kind: 'car' | 'crate';
  body(): RAPIER.RigidBody | null;
  alive(): boolean;
  object(): THREE.Object3D | null;
  scale(): number;
  scaleBy(ratio: number): void;
  despawn(): void;
}

export class DumbCars {
  private cars: DumbCar[] = [];
  private paint = 0;
  private waitT = 0;
  private offShift: (() => void) | null = null;

  constructor(private readonly ctx: GameContext) {
    // G06 placement points are LOCAL: shift them with the world (bodies / roots are shifted by core)
    this.offShift = ctx.events.on('originShift', ({ delta }) => {
      for (const c of this.cars) {
        c.gp.x -= delta.x;
        c.gp.z -= delta.z;
      }
    });
  }

  get count(): number {
    return this.cars.length;
  }

  spawn(model: CarModelId, at: SpawnAt): SpawnHandle | null {
    const { ctx } = this;
    let vis: CarVisual;
    try {
      const b = stockBuild(model);
      b.paint.color = PAINTS[this.paint++ % PAINTS.length];
      vis = ctx.cars.create(b, { lod: 'low' });
    } catch (err) {
      console.warn('[spawn] dumb car visual failed', err);
      return null;
    }
    const dims = vis.dims;
    const he = dims.halfExtents;
    const off = dims.colliderOffset;
    let low = Infinity;
    for (const w of dims.wheelPositions) low = Math.min(low, w.y - dims.wheelRadius);
    if (!Number.isFinite(low)) low = off.y - he.y;
    const chassisBottom = off.y - he.y;
    const sky = at.how === 'sky';
    const sc = scaleOf(at.scale, _sc).clone();
    // G06: a full rotation (banked / tipped placements); everything else faces its yaw
    if (at.rotation && !sky) _q.copy(at.rotation);
    else _q.setFromAxisAngle(_p.set(0, 1, 0), at.yaw);
    // body origin = the visual root; it rests with the wheels' bottom on the placement point
    _p.set(0, sky ? 0 : (-low + 0.05) * sc.y, 0).applyQuaternion(_q).add(at.position);
    const v = at.velocity;
    const fast = !!v && v.lengthSq() > 64;
    const bd = R.RigidBodyDesc.dynamic()
      .setTranslation(_p.x, _p.y, _p.z)
      .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
      .setLinearDamping(0.04)
      .setAngularDamping(0.4)
      .setCcdEnabled(sky || fast);
    if (v) bd.setLinvel(v.x, v.y, v.z);
    if (sky) bd.setAngvel({ x: (Math.random() - 0.5) * 1.6, y: (Math.random() - 0.5) * 1.2, z: (Math.random() - 0.5) * 1.6 });
    const body = ctx.physics.world.createRigidBody(bd);
    const mass0 = Math.max(600, dims.mass || 1200);
    const mass = mass0 * massK(sc);
    const chassis = R.ColliderDesc.cuboid(he.x * sc.x, he.y * sc.y, he.z * sc.z)
      .setTranslation(off.x * sc.x, off.y * sc.y, off.z * sc.z)
      .setMass(mass * 0.8)
      .setFriction(0.6)
      .setRestitution(0.05)
      .setCollisionGroups(groups(G.PARKED, G.ALL));
    const c1 = ctx.physics.world.createCollider(chassis, body);
    ctx.physics.tag(c1, { kind: 'parkedCar', material: 'metal', data: 'god.dumb-car' });
    const colliders = [c1.handle];
    const blockH = (chassisBottom - low) / 2;
    if (blockH > 0.04) {
      const wheels = R.ColliderDesc.cuboid(he.x * 0.92 * sc.x, blockH * sc.y, he.z * 0.86 * sc.z)
        .setTranslation(off.x * sc.x, (low + blockH) * sc.y, off.z * sc.z)
        .setMass(mass * 0.2)
        .setFriction(SPAWN.dumbCarFriction)
        .setRestitution(0.1)
        .setCollisionGroups(groups(G.PARKED, G.ALL));
      const c2 = ctx.physics.world.createCollider(wheels, body);
      ctx.physics.tag(c2, { kind: 'parkedCar', material: 'metal', data: 'god.dumb-car' });
      colliders.push(c2.handle);
    }
    track(ctx, body);
    vis.root.position.copy(_p);
    vis.root.quaternion.copy(_q);
    vis.root.scale.copy(sc);
    vis.root.userData.owner = 'spawn';
    ctx.engine.scene.add(vis.root);
    const interp = new BodyInterpolator();
    interp.reset(body);
    const sp = v && !sky ? len2(v.x, v.z) : 0;
    const k = Math.cbrt(sc.x * sc.y * sc.z);
    const car: DumbCar = {
      vis, body, interp, dmg: null, fire: null, alive: true, wrecked: false, waiting: false, hpMax: Math.round(240 * Math.max(0.3, Math.min(50, k * k))), glass: 0,
      center: new THREE.Vector3(), drive: sp > 2 ? sp : 0, mass,
      mass0, he0: he.clone(), off0: off.clone(), low0: low, blockH0: blockH, cols: colliders, sc,
      gp: at.position.clone(), gq: _q.clone(), frozen: false,
    };
    const dmg = ctx.damage;
    if (dmg) {
      try {
        car.dmg = dmg.register({
          kind: 'vehicle', material: 'metal', center: this.centerOf(car), half: he.clone().multiply(sc), yaw: at.yaw, hp: car.hpMax,
          pushBody: body, owner: car, colliders,
          explodes: { radius: 9 * Math.max(0.5, Math.min(4, k)), impulse: 22 * Math.max(0.5, Math.min(4, k)), delay: [0.12, 0.5], ignite: 0.6 },
          onHit: (h, hit) => this.onHit(car, h, hit.point, hit.dir, hit.amount),
          onDestroyed: () => this.wreck(car),
        });
      } catch (err) {
        console.warn('[spawn] dumb car damage registration failed', err);
      }
    }
    this.cars.push(car);
    if (!this.groundBelow(at.position, sky ? at.position.y + 400 : 30)) {
      car.waiting = true;
      body.setEnabled(false);
    }
    if (at.frozen) this.freeze(car, true);
    const pos = new THREE.Vector3();
    return {
      get alive() {
        return car.alive;
      },
      get position() {
        return car.alive ? pos.copy(car.vis.root.position) : null;
      },
      get object() {
        return car.vis.root;
      },
      scaled: true,
      rotated: true,
      despawn: () => this.remove(car),
      setFrozen: (on: boolean) => this.freeze(car, on),
      setPose: (p: THREE.Vector3, q: THREE.Quaternion) => this.pose(car, p, q),
      setScale: (s: number | THREE.Vector3) => this.rescale(car, s),
    };
  }

  // ─────────────────────────────── G06 editor ops ───────────────────────────────
  /** BUILD: disabled at its exact pose (no reads, no cruise); PLAY: live (waits for ground when there is none). */
  private freeze(car: DumbCar, on: boolean): void {
    if (!car.alive) return;
    car.frozen = on;
    const b = car.body;
    if (!b.isValid()) return;
    if (on) {
      car.waiting = false;
      b.setLinvel(_rz, false);
      b.setAngvel(_rz, false);
      b.setEnabled(false);
      return;
    }
    if (!this.groundBelow(car.gp, 30)) {
      car.waiting = true;
      b.setEnabled(false);
      return;
    }
    b.setEnabled(true);
    b.wakeUp();
    car.interp.reset(b);
  }

  /** Move it: wheels' contact to p, rotation q (LOCAL). A live car restarts at rest. */
  private pose(car: DumbCar, p: THREE.Vector3, q: THREE.Quaternion): void {
    if (!car.alive) return;
    car.gp.copy(p);
    car.gq.copy(q);
    _p.set(0, (-car.low0 + 0.05) * car.sc.y, 0).applyQuaternion(q).add(p);
    const b = car.body;
    if (b.isValid()) {
      b.setTranslation(_p, false);
      b.setRotation(q, false);
      if (!car.frozen) {
        b.setLinvel(_rz, false);
        b.setAngvel(_rz, false);
        if (!car.waiting) b.wakeUp();
      }
      car.interp.reset(b);
    }
    const root = car.vis.root;
    root.position.copy(_p);
    root.quaternion.copy(q);
    root.updateMatrixWorld();
    car.dmg?.setPose(this.centerOf(car), yawOf(q));
  }

  /** Re-size it live: visual, both colliders, mass, D01 bounds; then re-placed on its contact point. */
  private rescale(car: DumbCar, s: number | THREE.Vector3): void {
    if (!car.alive) return;
    const sc = scaleOf(s, _sc);
    if (sc.distanceToSquared(car.sc) < 1e-8) return;
    car.sc.copy(sc);
    car.vis.root.scale.copy(sc);
    car.mass = car.mass0 * massK(sc);
    const world = this.ctx.physics.world;
    const he = car.he0;
    const off = car.off0;
    const c1 = world.getCollider(car.cols[0]);
    const c2 = car.cols.length > 1 ? world.getCollider(car.cols[1]) : null;
    try {
      if (c1) {
        c1.setHalfExtents({ x: he.x * sc.x, y: he.y * sc.y, z: he.z * sc.z });
        c1.setTranslationWrtParent({ x: off.x * sc.x, y: off.y * sc.y, z: off.z * sc.z });
        c1.setMass(car.mass * 0.8);
      }
      if (c2) {
        c2.setHalfExtents({ x: he.x * 0.92 * sc.x, y: car.blockH0 * sc.y, z: he.z * 0.86 * sc.z });
        c2.setTranslationWrtParent({ x: off.x * sc.x, y: (car.low0 + car.blockH0) * sc.y, z: off.z * sc.z });
        c2.setMass(car.mass * 0.2);
      }
    } catch {
      /* removed under us */
    }
    car.dmg?.setBounds(_l.copy(he).multiply(sc));
    this.pose(car, car.gp, car.gq);
  }

  // ─────────────────────────────── T2-N10 size ray ───────────────────────────────
  /** The live car whose collider this is (the size ray), else null. */
  byCollider(h: number): SizedSpawn | null {
    for (const car of this.cars) {
      if (!car.alive || !car.cols.includes(h)) continue;
      return {
        kind: 'car',
        body: () => (car.alive && car.body.isValid() ? car.body : null),
        alive: () => car.alive,
        object: () => car.vis.root,
        scale: () => Math.cbrt(car.sc.x * car.sc.y * car.sc.z),
        scaleBy: (r: number) => this.scaleBy(car, r),
        despawn: () => this.remove(car),
      };
    }
    return null;
  }

  /** Re-size in place by a ratio: pose and velocity kept (the ray anchors the bottom), mass ~ s^2.2. */
  private scaleBy(car: DumbCar, r: number): void {
    if (!car.alive || !(r > 0) || Math.abs(r - 1) < 1e-5) return;
    car.sc.multiplyScalar(r);
    car.vis.root.scale.copy(car.sc);
    const k = Math.cbrt(car.sc.x * car.sc.y * car.sc.z);
    car.mass = Math.max(2, car.mass0 * Math.pow(k, 2.2));
    const world = this.ctx.physics.world;
    const he = car.he0;
    const off = car.off0;
    const sc = car.sc;
    const c1 = world.getCollider(car.cols[0]);
    const c2 = car.cols.length > 1 ? world.getCollider(car.cols[1]) : null;
    try {
      if (c1) {
        c1.setHalfExtents({ x: he.x * sc.x, y: he.y * sc.y, z: he.z * sc.z });
        c1.setTranslationWrtParent({ x: off.x * sc.x, y: off.y * sc.y, z: off.z * sc.z });
        c1.setMass(car.mass * 0.8);
      }
      if (c2) {
        c2.setHalfExtents({ x: he.x * 0.92 * sc.x, y: car.blockH0 * sc.y, z: he.z * 0.86 * sc.z });
        c2.setTranslationWrtParent({ x: off.x * sc.x, y: (car.low0 + car.blockH0) * sc.y, z: off.z * sc.z });
        c2.setMass(car.mass * 0.2);
      }
    } catch {
      /* removed under us */
    }
    car.dmg?.setBounds(_l.copy(he).multiply(sc));
  }

  private centerOf(car: DumbCar): THREE.Vector3 {
    const o = car.vis.dims.colliderOffset;
    return car.center.copy(o).multiply(car.sc).applyQuaternion(car.vis.root.quaternion).add(car.vis.root.position);
  }

  private onHit(car: DumbCar, h: DestructibleHandle, point: THREE.Vector3, dir: THREE.Vector3, amount: number): void {
    if (!car.alive || car.wrecked) return;
    // dent at the hit point, in the car's local frame
    const root = car.vis.root;
    root.updateMatrixWorld();
    _inv.copy(root.matrixWorld).invert();
    _l.copy(point).applyMatrix4(_inv);
    _d.copy(dir).transformDirection(_inv);
    try {
      car.vis.dent(_l, _d, Math.min(1, amount / 120));
    } catch {
      /* visual without dents */
    }
    const k = h.hp / car.hpMax;
    if (k < 0.5 || amount > 60) car.drive = 0; // hit hard: the "driver" lets go
    const glass: 0 | 1 | 2 = k < 0.35 ? 2 : k < 0.75 ? 1 : 0;
    if (glass > car.glass) {
      car.glass = glass;
      car.vis.setGlassDamage(glass);
      if (glass === 2) this.ctx.fx.glassShards(this.centerOf(car), 18);
    }
  }

  /** 0 hp: D01 queues the blast (explodes); the car stays as a charred, burning wreck. */
  private wreck(car: DumbCar): void {
    if (!car.alive || car.wrecked) return;
    car.wrecked = true;
    car.drive = 0;
    const { ctx } = this;
    car.vis.setCharred(1);
    car.vis.setGlassDamage(2);
    try {
      car.fire = ctx.fx.attachFire(car.vis.root, _p.set(0, car.vis.dims.colliderOffset.y + 0.4, 0.4), 0.9);
    } catch {
      car.fire = null;
    }
    const b = car.body;
    if (b.isValid() && !car.frozen) {
      // the same hop at any size: impulses follow the mass, torques the inertia (mass × size²)
      const km = car.mass / car.mass0;
      const kt = km * Math.max(0.25, Math.min(100, ((car.sc.x + car.sc.y + car.sc.z) / 3) ** 2));
      b.applyImpulse({ x: (Math.random() - 0.5) * 1800 * km, y: (6500 + Math.random() * 2500) * km, z: (Math.random() - 0.5) * 1800 * km }, true);
      b.applyTorqueImpulse({ x: (Math.random() - 0.5) * 2600 * kt, y: (Math.random() - 0.5) * 1200 * kt, z: (Math.random() - 0.5) * 2600 * kt }, true);
    }
    if (!ctx.damage) ctx.fx.explosion(this.centerOf(car), 1);
  }

  private remove(car: DumbCar): void {
    if (!car.alive) return;
    car.alive = false;
    const { ctx } = this;
    try {
      car.fire?.stop();
    } catch {
      /* fire gone */
    }
    car.fire = null;
    try {
      car.dmg?.unregister();
    } catch {
      /* gone */
    }
    car.dmg = null;
    untrack(ctx, car.body);
    ctx.physics.removeBody(car.body);
    car.vis.root.removeFromParent();
    try {
      car.vis.dispose();
    } catch {
      /* shared */
    }
    const i = this.cars.indexOf(car);
    if (i >= 0) this.cars.splice(i, 1);
  }

  private groundBelow(p: THREE.Vector3, depth: number): boolean {
    _ray.set(p.x, p.y + 1, p.z);
    try {
      return !!this.ctx.physics.raycast(_ray, _down, depth + 1, groups(G.ALL, G.WORLD));
    } catch {
      return true;
    }
  }

  postStep(dt: number): void {
    for (let i = 0; i < this.cars.length; i++) {
      const c = this.cars[i];
      if (c.waiting || c.frozen) continue;
      const b = c.body;
      if (b.isSleeping()) continue;
      c.interp.capture(b);
      if (c.drive > 0) this.cruise(c, dt);
    }
  }

  /** Moving / ONCOMING dumb cars hold their speed along their nose while upright (applied for the next step). */
  private cruise(c: DumbCar, dt: number): void {
    const b = c.body;
    const r = b.rotation(_rr);
    _fq.set(r.x, r.y, r.z, r.w);
    _fw.set(0, 1, 0).applyQuaternion(_fq);
    if (_fw.y < 0.6) {
      c.drive = 0; // on its side / roof: it is a wreck-in-waiting now
      return;
    }
    _fw.set(0, 0, 1).applyQuaternion(_fq);
    _fw.y = 0;
    const len = _fw.length();
    if (len < 1e-3) return;
    _fw.multiplyScalar(1 / len);
    const lv = b.linvel(_rv);
    if (Math.abs(lv.y) > 3) return; // in the air (off a ramp, falling): no push until it lands
    const vF = lv.x * _fw.x + lv.z * _fw.z;
    const maxF = c.mass * 9.81 * SPAWN.dumbCarDrive;
    const f = Math.max(-maxF, Math.min(maxF, (c.drive - vF) * c.mass * 1.5));
    if (Math.abs(f) < 1) return;
    b.applyImpulse({ x: _fw.x * f * dt, y: 0, z: _fw.z * f * dt }, true);
  }

  update(dt: number, alpha: number): void {
    const cars = this.cars;
    this.waitT -= dt;
    const checkWait = this.waitT <= 0;
    if (checkWait) this.waitT = 0.5;
    for (let i = cars.length - 1; i >= 0; i--) {
      const c = cars[i];
      if (c.frozen) continue;
      if (c.waiting) {
        if (checkWait && this.groundBelow(c.vis.root.position, c.vis.root.position.y + 400)) {
          c.waiting = false;
          c.body.setEnabled(true);
          c.body.wakeUp();
          c.interp.reset(c.body);
        }
        continue;
      }
      const b = c.body;
      if (b.isSleeping()) continue;
      c.interp.apply(c.vis.root, alpha);
      if (c.vis.root.position.y < -600) {
        this.remove(c);
        continue;
      }
      if (c.dmg) c.dmg.setPose(this.centerOf(c), yawOf(c.vis.root.quaternion));
      c.vis.update(dt);
    }
  }

  clear(): void {
    for (let i = this.cars.length - 1; i >= 0; i--) this.remove(this.cars[i]);
  }

  dispose(): void {
    this.clear();
    this.offShift?.();
    this.offShift = null;
  }
}

function yawOf(q: THREE.Quaternion): number {
  return Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x));
}
