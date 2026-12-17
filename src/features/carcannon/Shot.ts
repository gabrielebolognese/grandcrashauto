import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { MissileFx, type MissileTrail } from '../../missiles/MissileFx';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { TruckSystem } from '../trucks/TruckSystem';
import type { ArcPlan } from './Ballistics';
import { CC } from './config';

/**
 * Y01 · THE SHOT: everything that flies out of a Skyshot Cannon. The projectile is a REAL body (your car's chassis, a
 * V01 fleet car / bus, a V03 tanker rig, a C03 ragdoll, a C05 loose cow) launched along an analytic gravity arc whose
 * start and target are ABSOLUTE. Each fixed step the "trajectory keeper" sets the body's velocity to the arc's velocity
 * plus a clamped pull toward the arc's position (converted to LOCAL with the origin offset of that step, so the origin
 * shifts of a 15 km flight never bend it): drag, damping and G09 gravity zones can't move the landing point.
 * Decision (spec said a ≤ 3 m/s² force): at 400 m/s a car's drag alone is ~100 m/s², so the keeper works on velocity.
 * Impact = whichever comes first: a velocity change the keeper didn't make (it hit a collider: a building, the streamed
 * ground), the body under the analytic ground (`world.groundHeightAt`, no colliders there yet) or the arc's end time.
 */

export type Ammo = 'me' | 'car' | 'bus' | 'cow' | 'tanker';
type Kind = 'player' | 'fleet' | 'tanker' | 'rag' | 'walker' | 'cow';

export interface Flight {
  readonly id: number;
  readonly ammo: Ammo;
  readonly kind: Kind;
  readonly salvo: boolean;
  readonly name: string;
  fv: FleetVehicle | null;
  fv2: FleetVehicle | null;
  rag: number;
  herd: number;
  /** ABSOLUTE muzzle start, horizontal unit direction, speeds, gravity, flight time, apex time. */
  ox: number;
  oy: number;
  oz: number;
  dx: number;
  dz: number;
  vh: number;
  vy: number;
  g: number;
  T: number;
  apexT: number;
  /** ABSOLUTE target. */
  tx: number;
  ty: number;
  tz: number;
  /** Flight clock (game s), the velocity the keeper set last step. */
  t: number;
  sx: number;
  sy: number;
  sz: number;
  roll: number;
  rollRate: number;
  mass: number;
  half: number;
  gs0: number;
  state: 'fly' | 'done';
  /** Seconds since the impact. */
  after: number;
  how: string;
  /** Miss distance (m, horizontal) from the target at impact. */
  miss: number;
  readonly impact: THREE.Vector3;
  readonly proxy: THREE.Object3D;
  trail: MissileTrail | null;
  trailT: number;
  untrack: (() => void) | null;
  steps: number;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _d = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion();
const _qr = new THREE.Quaternion();
const _Z = new THREE.Vector3(0, 0, 1);
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _set = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const ZERO = { x: 0, y: 0, z: 0 };
const _pose = { position: { x: 0, y: 0, z: 0 }, yaw: 0 };

let nextId = 1;

interface WalkerHooks {
  throwRagdoll?(vx: number, vy: number, vz: number, source: string): boolean;
  placeAt?(p: THREE.Vector3, yaw: number): void;
  enterWorld?(pos: THREE.Vector3, vel: THREE.Vector3, yaw: number): void;
  ragId?: number;
}

export interface LaunchOpts {
  ammo: Ammo;
  plan: ArcPlan;
  /** ABSOLUTE muzzle exit point + horizontal direction (unit). */
  ox: number;
  oy: number;
  oz: number;
  dx: number;
  dz: number;
  tx: number;
  ty: number;
  tz: number;
  salvo: boolean;
  absurd: boolean;
}

export class Shots {
  readonly list: Flight[] = [];
  private mfx: MissileFx;
  private clock = 0;
  readonly stats = { fired: 0, impacts: 0, lastMiss: -1, lastHow: '', lastAmmo: '', lastFlightS: 0, lastSpeed: 0, refused: 0, contact: 0, ground: 0, end: 0 };
  /** Fired fleet bodies kept as wrecks (FIFO, oldest despawned). */
  private wrecks: FleetVehicle[] = [];

  constructor(private ctx: GameContext) {
    this.mfx = new MissileFx(ctx.engine.scene, ctx.fx); // Z06: live smoke in fx's shared ribbons
  }

  get flying(): number {
    let n = 0;
    for (const f of this.list) if (f.state === 'fly') n++;
    return n;
  }

  /** The flight the camera follows: the first one still flying, else the newest. */
  lead(): Flight | null {
    for (const f of this.list) if (f.state === 'fly') return f;
    return this.list.length ? this.list[this.list.length - 1] : null;
  }

  // ───────────────────────────── analytic arc ─────────────────────────────
  /** LOCAL arc position at time t. */
  arcPos(f: Flight, t: number, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(f.ox + f.dx * f.vh * t - o.x, f.oy + f.vy * t - 0.5 * f.g * t * t, f.oz + f.dz * f.vh * t - o.z);
  }

  arcVel(f: Flight, t: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(f.dx * f.vh, f.vy - f.g * t, f.dz * f.vh);
  }

  /** LOCAL target point. */
  target(f: Flight, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(f.tx - o.x, f.ty, f.tz - o.z);
  }

  /** Where the projectile is drawn now (LOCAL, interpolated where the owner interpolates). */
  pos(f: Flight, out: THREE.Vector3, alpha = 1): THREE.Vector3 {
    const { ctx } = this;
    switch (f.kind) {
      case 'player':
        if (ctx.vehicle.object) return out.copy(ctx.vehicle.object.position);
        break;
      case 'fleet':
      case 'tanker':
        if (f.fv?.alive) return out.copy(f.fv.position);
        break;
      case 'rag':
        if (f.rag >= 0 && ctx.ragdolls?.pointOf(f.rag, 'pelvis', out, alpha)) return out;
        break;
      case 'walker':
        if (ctx.walker.focus) return out.copy(ctx.walker.focus);
        break;
      case 'cow':
        if (f.herd > 0 && ctx.features.animals?.herdPos?.(f.herd, out)) return out;
        break;
    }
    if (f.state === 'done') return out.copy(f.impact);
    return this.arcPos(f, Math.min(f.t, f.T), out);
  }

  /** Real speed (m/s) now: the arc's while flying. */
  speed(f: Flight): number {
    const vy = f.vy - f.g * Math.min(f.t, f.T);
    return Math.sqrt(f.vh * f.vh + vy * vy);
  }

  // ───────────────────────────── launch ─────────────────────────────
  launch(o: LaunchOpts): Flight | null {
    const { ctx } = this;
    const off = ctx.origin.offset;
    const g = Math.abs(ctx.physics.world.gravity.y) || 14;
    const p = o.plan;
    const f: Flight = {
      id: nextId++, ammo: o.ammo, kind: 'fleet', salvo: o.salvo, name: o.ammo,
      fv: null, fv2: null, rag: -1, herd: 0,
      ox: o.ox, oy: o.oy, oz: o.oz, dx: o.dx, dz: o.dz, vh: p.vh, vy: p.vy, g, T: p.T, apexT: p.vy / g,
      tx: o.tx, ty: o.ty, tz: o.tz,
      t: 0, sx: 0, sy: 0, sz: 0, roll: 0, rollRate: o.absurd ? 2.2 : 0.7 + Math.random() * 0.6, mass: 1500, half: 2.3, gs0: 1,
      state: 'fly', after: 0, how: '', miss: -1, impact: new THREE.Vector3(), proxy: new THREE.Object3D(),
      trail: null, trailT: 0, untrack: null, steps: 0,
    };
    const local = _p.set(o.ox - off.x, o.oy, o.oz - off.z);
    const vel = this.arcVel(f, 0, _v);
    const yaw = Math.atan2(o.dx, o.dz);
    let ok = false;
    let kind: Kind = 'fleet';
    let name: string = o.ammo;
    if (o.ammo === 'me') {
      const ch = ctx.vehicle.chassis;
      if (ctx.game.mode === 'car' && ctx.vehicle.active && ch) {
        kind = 'player';
        f.mass = Math.max(400, ch.mass());
        f.half = Math.max(1.8, (ctx.vehicle.state as { rigLength?: number }).rigLength ?? 2.3);
        f.gs0 = 1;
        ch.setGravityScale(f.gs0, true);
        ch.setTranslation(local, true);
        this.orient(ch, vel, 0);
        ch.setLinvel(vel, true);
        ch.setAngvel(ZERO, true);
        ch.enableCcd(true);
        name = 'your car';
        ok = true;
      } else if (ctx.walker.active) {
        const W = ctx.walker as unknown as WalkerHooks;
        W.placeAt?.(local, yaw);
        if (ctx.ragdolls && W.throwRagdoll?.(vel.x, vel.y, vel.z, 'other') && (W.ragId ?? -1) >= 0) {
          kind = 'rag';
          f.rag = W.ragId!;
        } else {
          kind = 'walker';
          W.enterWorld?.(local, vel, yaw);
        }
        f.mass = 80;
        f.half = 0.9;
        name = 'you';
        ok = true;
      }
    } else if (o.ammo === 'car' || o.ammo === 'bus') {
      const F = ctx.fleet as FleetSystem | undefined;
      if (F) {
        const def = o.ammo === 'bus' ? (F.def('bus') ?? F.randomDef()) : F.randomDef();
        _pose.position.x = local.x;
        _pose.position.y = local.y;
        _pose.position.z = local.z;
        _pose.yaw = yaw;
        const v = F.spawn(def.id, _pose, { ai: 'none', velocity: vel, physics: true }) as FleetVehicle | null;
        if (v?.body) {
          v.pinned = true;
          f.fv = v;
          f.mass = Math.max(300, v.body.mass());
          f.half = def.body.length * 0.5;
          v.body.enableCcd(true);
          if (o.ammo === 'bus') this.orient(v.body, vel, 0);
          else {
            // end over end + a wobble: a meteor shower of cars
            const k = 2.5 + Math.random() * 2;
            _rv.x = -Math.cos(yaw) * k + (Math.random() - 0.5);
            _rv.y = (Math.random() - 0.5) * 1.5;
            _rv.z = Math.sin(yaw) * k + (Math.random() - 0.5);
            v.body.setAngvel(_rv, true);
          }
          name = def.name;
          ok = true;
        }
      }
    } else if (o.ammo === 'tanker') {
      const T = ctx.trucks as TruckSystem | undefined;
      const rig = T?.spawnAi?.('tanker', local, yaw, 0, false) ?? null;
      if (rig?.tractor?.body) {
        kind = 'tanker';
        f.fv = rig.tractor;
        f.fv2 = rig.trailer?.fv ?? null;
        rig.tractor.pinned = true;
        if (f.fv2) f.fv2.pinned = true;
        f.mass = rig.tractor.body.mass() + (f.fv2?.body?.mass() ?? 0);
        f.half = 9;
        for (const fv of [f.fv, f.fv2]) {
          const b = fv?.body;
          if (!b) continue;
          b.setLinvel(vel, true);
          b.enableCcd(true);
        }
        name = 'fuel tanker';
        ok = true;
      }
    } else if (o.ammo === 'cow') {
      const A = ctx.features.animals;
      const id = A?.spawnLoose?.('cow', _a.copy(local).setY(local.y - 0.8), vel, { owner: 'carcannon', seed: (Math.random() * 1e9) | 0 }) ?? 0;
      if (id > 0) {
        kind = 'cow';
        f.herd = id;
        f.mass = 650;
        f.half = 1.2;
        name = 'a cow';
        ok = true;
      }
    }
    if (!ok) {
      this.stats.refused++;
      return null;
    }
    (f as { kind: Kind }).kind = kind;
    (f as { name: string }).name = name;
    f.sx = vel.x;
    f.sy = vel.y;
    f.sz = vel.z;
    f.proxy.name = 'carcannon.proxy';
    f.proxy.userData.owner = 'carcannon';
    f.proxy.position.copy(local);
    ctx.engine.scene.add(f.proxy);
    this.startTrail(f, o.absurd);
    const aero = ctx.features.aerofx;
    if (aero) {
      f.untrack = aero.trackSupersonic(`carcannon.${f.id}`, (out) => {
        if (f.state !== 'fly') return false;
        this.pos(f, out.position);
        this.arcVel(f, f.t, out.velocity);
        return true;
      });
    }
    this.list.push(f);
    this.stats.fired++;
    this.stats.lastAmmo = name;
    this.stats.lastFlightS = Math.round(p.T * 10) / 10;
    this.stats.lastSpeed = Math.round(Math.sqrt(p.vh * p.vh + p.vy * p.vy));
    // budget: at most 12 flights / wrecks of ours remembered
    while (this.list.length > 12) {
      const i = this.list.findIndex((x) => x.state === 'done');
      if (i < 0) break;
      this.drop(i);
    }
    return f;
  }

  private startTrail(f: Flight, absurd: boolean): void {
    const big = f.kind === 'tanker' || f.ammo === 'bus';
    f.trail = this.mfx.start(f.proxy, big ? 14 : f.kind === 'rag' || f.kind === 'walker' ? 1.6 : 4.4, absurd ? 1.6 : big ? 1.2 : 0.8, this.clock, absurd);
    f.trailT = 0;
  }

  /** Nose along the velocity, rolling slowly (a dart, not a brick). */
  private orient(b: RAPIER_T.RigidBody, v: THREE.Vector3, roll: number): void {
    const s = v.length();
    if (s < 1) return;
    _q.setFromUnitVectors(_Z, _d.copy(v).multiplyScalar(1 / s));
    if (roll !== 0) _q.multiply(_qr.setFromAxisAngle(_Z, roll));
    _rq.x = _q.x;
    _rq.y = _q.y;
    _rq.z = _q.z;
    _rq.w = _q.w;
    b.setRotation(_rq, true);
  }

  // ───────────────────────────── fixed step ─────────────────────────────
  fixedUpdate(dt: number): void {
    for (const f of this.list) {
      if (f.state !== 'fly') {
        f.after += dt;
        continue;
      }
      f.steps++;
      const pa = this.arcPos(f, f.t, _a);
      const va = this.arcVel(f, f.t, _v);
      switch (f.kind) {
        case 'player':
        case 'fleet':
        case 'tanker': {
          const b = this.body(f);
          if (!b) {
            f.state = 'done';
            f.how = 'gone';
            break;
          }
          const p = b.translation(_rt);
          const k = CC.keepK, m = CC.keepMax;
          let cx = (pa.x - p.x) * k, cy = (pa.y - p.y) * k, cz = (pa.z - p.z) * k;
          const c = len3(cx, cy, cz);
          if (c > m) {
            const s = m / c;
            cx *= s;
            cy *= s;
            cz *= s;
          }
          _set.x = f.sx = va.x + cx;
          _set.y = f.sy = va.y + cy;
          _set.z = f.sz = va.z + cz;
          b.setLinvel(_set, true);
          if (f.kind === 'player' || f.ammo === 'bus') {
            f.roll += f.rollRate * dt;
            this.orient(b, va, f.roll);
            b.setAngvel(ZERO, true);
          }
          if (f.kind === 'tanker') {
            b.setAngvel(ZERO, true);
            const b2 = f.fv2?.alive ? f.fv2.body : null;
            if (b2) {
              b2.setLinvel(_set, true);
              b2.setAngvel(ZERO, true);
            }
          }
          break;
        }
        case 'rag': {
          const R = this.ctx.ragdolls;
          if (f.t < f.T - 0.12) {
            const pn = this.arcPos(f, f.t + dt, _p);
            if (!R?.pin?.(f.rag, pn.x, pn.y, pn.z, 1 / Math.max(1e-3, dt), this.speed(f) + 80)) {
              f.state = 'done';
              f.how = 'gone';
            }
          }
          break;
        }
        case 'walker': {
          const W = this.ctx.walker as unknown as WalkerHooks;
          W.placeAt?.(this.arcPos(f, f.t + dt, _p), Math.atan2(f.dx, f.dz));
          break;
        }
        default:
          break;
      }
      f.t += dt;
    }
  }

  private body(f: Flight): RAPIER_T.RigidBody | null {
    if (f.kind === 'player') return this.ctx.vehicle.chassis;
    const fv = f.fv;
    return fv && fv.alive && !fv.dead ? fv.body : null;
  }

  /** After the physics step: did it hit something, go under the ground, or reach the end of its arc? */
  postStep(dt: number): void {
    const { ctx } = this;
    for (const f of this.list) {
      if (f.state !== 'fly') continue;
      const nearEnd = f.t >= f.T - 1.5;
      if (f.kind === 'player' || f.kind === 'fleet' || f.kind === 'tanker') {
        const b = this.body(f);
        if (!b) continue;
        const v = b.linvel(_rv);
        const gy = ctx.physics.world.gravity.y * b.gravityScale() * dt;
        const dv = len3(v.x - f.sx, v.y - f.sy - gy, v.z - f.sz);
        const p = b.translation(_rt);
        _p.set(p.x, p.y, p.z);
        if (f.t > 0.3 && dv > CC.hitDv) {
          this.hit(f, _p, 'contact');
          continue;
        }
        if (nearEnd || (f.steps & 7) === 0) {
          const gh = ctx.world.groundHeightAt(p.x, p.z);
          if (f.t > 0.5 && p.y < gh + 0.3) {
            _p.y = gh;
            this.hit(f, _p, 'ground');
            continue;
          }
        }
        if (f.t >= f.T + 0.25) this.hit(f, _p, 'end');
      } else if (f.t >= f.T) {
        this.pos(f, _p);
        this.hit(f, _p, 'end');
      }
    }
  }

  // ───────────────────────────── impact ─────────────────────────────
  private hit(f: Flight, at: THREE.Vector3, how: string): void {
    const { ctx } = this;
    f.state = 'done';
    f.how = how;
    f.after = 0;
    f.impact.copy(at);
    const vel = this.arcVel(f, Math.min(f.t, f.T), _v);
    const sp = vel.length();
    const E = 0.5 * f.mass * sp * sp;
    const R = THREE.MathUtils.clamp(Math.sqrt(E) / CC.radiusK, 6, 40);
    const dp = Math.min(CC.dpMax, E / CC.jPerDp);
    const imp = Math.min(CC.impulseMax, R * CC.impulseK);
    const gh = ctx.world.groundHeightAt(at.x, at.z);
    const ground = _a.set(at.x, Math.max(gh, Math.min(at.y, gh + 2)), at.z);
    _d.copy(vel).multiplyScalar(1 / Math.max(1, sp));
    // what it did to the world: the D01 impact, the blast look (no second damage), a crater, dust and debris
    ctx.damage?.apply({ position: at, radius: R, impulse: imp, kind: 'impact', source: 'carcannon', damage: dp, dir: _d, velocity: vel, legacyEvent: true });
    const tier = R >= 26 ? 'huge' : R >= 12 ? 'medium' : 'small';
    if (ctx.fx.blast) ctx.fx.blast({ position: at, radius: R, tier, damage: false, legacy: false, source: 'carcannon', impulse: imp, fireball: R * 0.45 });
    else ctx.fx.explosionEx?.({ position: at, radius: R * 0.6, kind: 'impact', nearSurface: 'ground' });
    ctx.craters?.add({ position: ground, radius: Math.max(4, R * 0.5), kind: 'crater', source: 'carcannon', fire: R > 20, depth: R * 0.12 });
    ctx.fx.dust(ground, Math.min(2.5, 0.8 + R / 15), 0xb59a70);
    ctx.fx.debrisBurst?.({ position: ground, velocity: _p.set(0, 18, 0), count: Math.min(40, 8 + Math.round(R)), size: 1.2, kind: 'metal' });
    ctx.npcs.ragdollHit?.(at.x, at.y, at.z, R * 0.8, vel.x * 0.15, 8, vel.z * 0.15);
    // the projectile's own end
    switch (f.kind) {
      case 'player': {
        const ch = ctx.vehicle.chassis;
        ch?.enableCcd(false);
        if (ctx.vehicle.active && !ctx.vehicle.state.exploded) ctx.vehicle.explode();
        break;
      }
      case 'fleet':
        f.fv?.body?.enableCcd(false);
        f.fv?.explode();
        if (f.fv) this.keepWreck(f.fv);
        break;
      case 'tanker':
        f.fv2?.explode();
        f.fv?.explode();
        break;
      default:
        break;
    }
    if (f.trail) this.mfx.end(f.trail, this.clock);
    f.trail = null;
    f.untrack?.();
    f.untrack = null;
    // the log: how far from the target, how it ended
    const o = ctx.origin.offset;
    const mx = at.x + o.x - f.tx, mz = at.z + o.z - f.tz;
    f.miss = Math.sqrt(mx * mx + mz * mz);
    this.stats.impacts++;
    this.stats.lastMiss = Math.round(f.miss * 10) / 10;
    this.stats.lastHow = how;
    if (how === 'contact') this.stats.contact++;
    else if (how === 'ground') this.stats.ground++;
    else this.stats.end++;
    ctx.events.emit('carcannon.impact', { position: at, ammo: f.ammo, how, miss: f.miss, radius: R });
  }

  private keepWreck(v: FleetVehicle): void {
    this.wrecks.push(v);
    while (this.wrecks.length > 8) {
      const w = this.wrecks.shift()!;
      if (!w.alive) continue;
      w.pinned = false;
      const F = this.ctx.fleet as FleetSystem | undefined;
      if (F) F.despawnVehicle(w);
      else w.despawn();
    }
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, alpha: number): void {
    this.clock += dt;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const f = this.list[i];
      if (f.state === 'fly') {
        this.pos(f, f.proxy.position, alpha);
        const v = this.arcVel(f, f.t, _v);
        const s = v.length();
        if (s > 1) f.proxy.quaternion.setFromUnitVectors(_Z, _d.copy(v).multiplyScalar(1 / s));
        // MissileFx keeps ≈ 40 s of path per trail: long flights get a fresh ribbon
        f.trailT += dt;
        if (f.trailT > 34 && f.trail) {
          this.mfx.end(f.trail, this.clock);
          this.startTrail(f, f.rollRate > 2);
        }
      } else if (f.after > 40 && !f.trail) {
        this.drop(i);
      }
    }
    this.mfx.update(this.clock, this.ctx.engine.camera);
  }

  private drop(i: number): void {
    const f = this.list[i];
    if (f.trail) this.mfx.end(f.trail, this.clock);
    f.untrack?.();
    f.proxy.removeFromParent();
    this.list.splice(i, 1);
  }

  onShift(dx: number, dz: number): void {
    this.mfx.shift(dx, dz);
    for (const f of this.list) {
      f.impact.x -= dx;
      f.impact.z -= dz;
    }
  }

  /** Every flight ends quietly (reset / dispose). Fired fleet cars stay as wrecks (fleet owns them). */
  clear(hard = false): void {
    for (const f of this.list) {
      f.untrack?.();
      f.proxy.removeFromParent();
      if (f.kind === 'player') this.ctx.vehicle.chassis?.enableCcd(false);
      if (f.fv?.alive) f.fv.pinned = false;
      if (f.fv2?.alive) f.fv2.pinned = false;
    }
    this.list.length = 0;
    if (hard) {
      this.mfx.clear();
      for (const w of this.wrecks) if (w.alive) w.pinned = false;
      this.wrecks.length = 0;
    }
  }

  dispose(): void {
    this.clear(true);
  }
}
