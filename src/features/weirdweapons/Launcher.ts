import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, groups } from '../../core/Physics';
import { len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { WeaponFireContext, WeaponHost } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { WW } from './config';
import type { WeirdSound } from './Sound';

/**
 * X08 · BODY LAUNCHER CORE (ragdoll cannon, car launcher, cow catapult). Each shot spawns its body a gap in front of
 * the muzzle (+ its half length, + the host's own half length on vehicles, lifted so it clears the roof), sets
 * velocity = host velocity + aim·speed and a spin, and keeps it in a FIFO per kind (oldest recycled):
 *  - people: C03 `ragdolls.launch` (verlet; C03 handles their impacts and caps), released back on overflow / reset;
 *  - cars: V01 `fleet.spawn(randomDef)` + CCD for `thrownS`, tracked for impacts: a speed drop > impactDv in one step
 *    = a D01 'impact' apply ∝ ½mΔv² at the nose (the glass lobby shatters, people in the way fly), the car dents itself;
 *  - cows: C05 `animals.spawnLoose('cow')` (a herd of 1 that grazes where it lands); a cow has no collider, so its
 *    path is swept against the static world each step (the same impact apply when it slams a wall).
 * Nothing world-space is kept across frames except the cows' last position (shifted on originShift).
 */

const WORLD_GROUPS = groups(G.ALL, G.WORLD);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _r = new THREE.Vector3();
const _c = new THREE.Vector3();
const _n = new THREE.Vector3();
const _hv = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const _ang = { x: 0, y: 0, z: 0 };
const _pose = { position: { x: 0, y: 0, z: 0 }, yaw: 0 };

interface ThrownCar {
  /** The launched fleet car (null = a body dropped by a popped bubble: tracked, never despawned by us). */
  v: FleetVehicle | null;
  body: number;
  mass: number;
  half: number;
  t: number;
  vx: number;
  vy: number;
  vz: number;
  cool: number;
  hits: number;
}

interface FlyingCow {
  herd: number;
  t: number;
  hits: number;
  readonly prev: THREE.Vector3;
  ok: boolean;
}

/** Host half length (m) so a body launched from a vehicle clears its nose; foot / hero 0. */
function hostHalf(h: WeaponHost): number {
  switch (h.kind) {
    case 'car':
      return 2.6;
    case 'truck':
      return 5;
    case 'ship':
      return 6;
    case 'heli':
    case 'plane':
    case 'jet':
      return 4;
    default:
      return 0;
  }
}

export class Launcher {
  private rags: number[] = [];
  private cars: ThrownCar[] = [];
  private cows: FlyingCow[] = [];
  /** Car launcher: game clock + when FIRE went down + the last car (the 1 Hz → 5 Hz auto rule). */
  private clock = 0;
  private fireDownT = -1;
  private lastCarT = -10;
  /** Cinematic slow-mo: real seconds left / real seconds since the last one. */
  private slowT = 0;
  private slowGap = 99;
  /** Ragdoll cannon: seconds ALT has been held (its own 0–1.5 s charge). */
  altHoldT = 0;
  readonly stats = { people: 0, cars: 0, cows: 0, impacts: 0, lastImpactDp: 0, lastImpactKind: null as string | null, refused: 0 };

  constructor(private ctx: GameContext, private sound: WeirdSound) {}

  private get weapons(): Weapons | null {
    return (this.ctx.weapons as Weapons | undefined) ?? null;
  }

  private cap(n: number): number {
    return this.ctx.quality.level === 'low' ? Math.max(2, Math.round(n / 2)) : n;
  }

  get live(): { people: number; cars: number; cows: number } {
    return { people: this.rags.length, cars: this.cars.length, cows: this.cows.length };
  }

  /** In-flight cars right now (agent: "≥ 3 cars in flight"). */
  carsInFlight(): number {
    let n = 0;
    for (const c of this.cars) if (c.v && c.t < WW.thrownS && c.v.alive) n++;
    return n;
  }

  /** Fixed step: FIRE / ALT timing, thrown cars' impacts, flying cows' sweeps. */
  fixedUpdate(dt: number, fireHeld: boolean, altHeld: boolean, current: string | null): void {
    this.clock += dt;
    if (fireHeld) {
      if (this.fireDownT < 0) this.fireDownT = this.clock;
    } else this.fireDownT = -1;
    if (current === 'ragdollCannon' && altHeld) this.altHoldT += dt;
    else if (!altHeld) this.altHoldT = 0;
    this.stepCars(dt);
    if (this.cows.length) this.stepCows(dt);
  }

  /** A big hit near the camera: a short slow-mo breath (not for the agent / the film recorder). */
  cine(p: THREE.Vector3, dp: number): void {
    const { ctx } = this;
    if (dp < WW.slowmoDp || this.slowGap < WW.slowmoGap || ctx.agent || ctx.engine.filming) return;
    if (ctx.engine.camera.position.distanceTo(p) > WW.slowmoDist) return;
    this.slowGap = 0;
    this.slowT = WW.slowmoS;
    ctx.game.holdTimeScale('weirdweapons.cine', WW.slowmoScale);
  }

  /** Every frame, real time: ends the slow-mo. */
  realTick(realDt: number): void {
    this.slowGap += realDt;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('weirdweapons.cine', null);
    }
  }

  // ───────────────────────────── fire ─────────────────────────────
  /** Spawn point: muzzle + dir · (gap + half + host half), lifted on vehicles so it clears the roof. */
  private spawnPoint(w: WeaponFireContext, half: number, out: THREE.Vector3): THREE.Vector3 {
    const hh = hostHalf(w.host);
    out.copy(w.muzzle).addScaledVector(w.dir, WW.spawnGap + half + hh);
    if (hh > 0) out.y += 1.2;
    return out;
  }

  fireRagdoll(w: WeaponFireContext): boolean {
    const { ctx } = this;
    const R = ctx.ragdolls;
    if (!R) return false;
    const charged = this.altHoldT > 0.05;
    const speed = charged ? WW.ragMin + (WW.ragMax - WW.ragMin) * Math.min(1, this.altHoldT / 1.5) : WW.ragTap;
    this.altHoldT = 0;
    const p = this.spawnPoint(w, 0.4, _p);
    w.host.velocity(_hv);
    _v.copy(w.dir).multiplyScalar(speed).add(_hv);
    const yaw = Math.atan2(w.dir.x, w.dir.z);
    // cartwheel about the person's own left-right axis (head over heels), a little twist
    _r.set(-Math.cos(yaw), 0, Math.sin(yaw)).multiplyScalar(WW.ragSpin);
    _r.y = (Math.random() - 0.5) * 2;
    const id = R.launch({
      look: 'random', seed: (Math.random() * 1e9) | 0, from: { x: p.x, y: p.y - 0.95, z: p.z, yaw, clip: 'idle' },
      velocity: _v, spin: _r, source: 'other', conscious: true,
    });
    if (id < 0) {
      this.stats.refused++;
      return false;
    }
    this.rags.push(id);
    while (this.rags.length > this.cap(WW.ragLive)) {
      const old = this.rags.shift()!;
      if (R.alive(old)) R.release(old);
    }
    this.stats.people++;
    this.muzzleFx(w, 'rag', speed / WW.ragMax);
    ctx.events.emit('weirdweapons.launch', { kind: 'person', speed });
    return true;
  }

  /** Car launcher: 1 Hz until FIRE has been held carWait s, then the def's 5 Hz. Returns false when skipped. */
  fireCar(w: WeaponFireContext): boolean {
    const { ctx } = this;
    const F = ctx.fleet as FleetSystem | undefined;
    if (!F) return false;
    const holding = this.fireDownT >= 0;
    const auto = holding && this.clock - this.fireDownT >= WW.carAutoAfter;
    if (holding && !auto && this.clock - this.lastCarT < 0.95) return false;
    const def = F.randomDef();
    const half = def.body.length * 0.5;
    const p = this.spawnPoint(w, half, _p);
    const yaw = Math.atan2(w.dir.x, w.dir.z);
    _pose.position.x = p.x;
    _pose.position.y = p.y;
    _pose.position.z = p.z;
    _pose.yaw = yaw;
    w.host.velocity(_hv);
    _v.copy(w.dir).multiplyScalar(WW.carSpeed).add(_hv);
    // over our cap: the oldest launched car goes first
    while (this.ownCars() >= this.cap(WW.carLive)) this.dropCar(this.cars.findIndex((c) => !!c.v), true);
    const v = F.spawn(def.id, _pose, { ai: 'none', velocity: _v }) as FleetVehicle | null;
    if (!v || !v.body) {
      this.stats.refused++;
      return false;
    }
    const b = v.body;
    // end over end (about the car's lateral axis) + a wobble
    const k = WW.carTumble * (0.8 + Math.random() * 0.4);
    _ang.x = -Math.cos(yaw) * k + (Math.random() - 0.5);
    _ang.y = (Math.random() - 0.5) * 1.2;
    _ang.z = Math.sin(yaw) * k + (Math.random() - 0.5);
    b.setAngvel(_ang, true);
    b.enableCcd(true);
    this.cars.push({ v, body: b.handle, mass: Math.max(300, b.mass()), half, t: 0, vx: _v.x, vy: _v.y, vz: _v.z, cool: 0, hits: 0 });
    this.lastCarT = this.clock;
    this.stats.cars++;
    this.muzzleFx(w, 'car', 1);
    ctx.events.emit('weirdweapons.launch', { kind: 'car', speed: WW.carSpeed });
    return true;
  }

  /** The catapult's launch direction: the aim pitched up by cowLoftDeg (≤ 75° above the horizon). */
  cowDir(aimDir: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const h = Math.sqrt(aimDir.x * aimDir.x + aimDir.z * aimDir.z);
    const pitch = Math.min(75 * THREE.MathUtils.DEG2RAD, Math.atan2(aimDir.y, Math.max(1e-4, h)) + WW.cowLoftDeg * THREE.MathUtils.DEG2RAD);
    const hx = h > 1e-4 ? aimDir.x / h : 0, hz = h > 1e-4 ? aimDir.z / h : 1;
    return out.set(hx * Math.cos(pitch), Math.sin(pitch), hz * Math.cos(pitch));
  }

  fireCow(w: WeaponFireContext): boolean {
    const { ctx } = this;
    const A = ctx.features.animals;
    if (!A?.spawnLoose) return false;
    const dir = this.cowDir(w.dir, _d);
    const p = _p.copy(w.muzzle).addScaledVector(dir, WW.spawnGap + 1.2 + hostHalf(w.host));
    if (hostHalf(w.host) > 0) p.y += 1.5;
    w.host.velocity(_hv);
    _v.copy(dir).multiplyScalar(WW.cowSpeed).add(_hv);
    const herd = A.spawnLoose('cow', _c.set(p.x, p.y - 0.8, p.z), _v, { owner: 'weirdweapons', seed: (Math.random() * 1e9) | 0 });
    if (!herd) {
      this.stats.refused++;
      return false;
    }
    while (this.cows.length >= this.cap(WW.cowLive)) {
      const old = this.cows.shift()!;
      A.removeHerd?.(old.herd);
    }
    const f: FlyingCow = { herd, t: 0, hits: 0, prev: new THREE.Vector3().copy(p), ok: true };
    this.cows.push(f);
    this.stats.cows++;
    this.muzzleFx(w, 'cow', 1);
    ctx.events.emit('weirdweapons.launch', { kind: 'cow', speed: WW.cowSpeed });
    return true;
  }

  private muzzleFx(w: WeaponFireContext, kind: 'rag' | 'car' | 'cow', power: number): void {
    const { ctx } = this;
    const m = w.muzzle;
    this.sound.launch(kind, m.x, m.y, m.z, power);
    _c.copy(m).addScaledVector(w.dir, 1.2);
    if (kind === 'cow') ctx.fx.dust(_c, 0.5, 0xb59a70);
    else {
      ctx.fx.smoke(_c, kind === 'car' ? 0.9 : 0.6);
      ctx.fx.flash?.(_c.x, _c.y, _c.z, kind === 'car' ? 2.5 : 1.8, 14, 14);
    }
    ctx.cameraRig.shake(kind === 'car' ? 0.25 : 0.15, 0.2);
  }

  // ───────────────────────────── thrown cars ─────────────────────────────
  private stepCars(dt: number): void {
    const world = this.ctx.physics.world;
    for (let i = this.cars.length - 1; i >= 0; i--) {
      const r = this.cars[i];
      if (r.v ? !r.v.alive : r.t >= WW.thrownS || !world.bodies.contains(r.body)) {
        this.cars.splice(i, 1);
        continue;
      }
      if (r.t >= WW.thrownS) continue; // landed long ago: kept until recycled, no tracking
      r.t += dt;
      const b = !r.v ? world.getRigidBody(r.body) : r.v.body && r.v.body.handle === r.body ? r.v.body : null;
      if (!b) {
        // rebuilt (resized) body: follow the vehicle's new one
        const nb = r.v?.body ?? null;
        if (nb) {
          r.body = nb.handle;
          r.mass = Math.max(300, nb.mass());
        } else r.t = WW.thrownS;
        continue;
      }
      if (r.cool > 0) r.cool -= dt;
      const v = b.linvel(_rv);
      const ps = len3(r.vx, r.vy, r.vz);
      const sp = len3(v.x, v.y, v.z);
      const dv = len3(v.x - r.vx, v.y - r.vy, v.z - r.vz);
      if (r.cool <= 0 && r.hits < 4 && dv > WW.impactDv && sp < ps - WW.impactDv * 0.5) this.carImpact(r, b, dv, ps);
      r.vx = v.x;
      r.vy = v.y;
      r.vz = v.z;
      if (r.t >= WW.thrownS) b.enableCcd(false);
    }
  }

  private carImpact(r: ThrownCar, b: RAPIER_T.RigidBody, dv: number, preSpeed: number): void {
    const { ctx } = this;
    r.cool = 0.12;
    r.hits++;
    const t = b.translation(_rt);
    _d.set(r.vx, r.vy, r.vz);
    if (preSpeed > 0.1) _d.multiplyScalar(1 / preSpeed);
    const E = 0.5 * r.mass * dv * dv;
    const dp = Math.min(WW.impactDpMax, E / WW.impactJPerDp);
    if (dp < 6) return;
    _c.set(t.x, t.y, t.z).addScaledVector(_d, r.half * 0.7);
    // what did it hit? (stats + the shard spray on glass)
    const hit = this.weapons?.hs.cast(_p.set(t.x, t.y, t.z), _d, r.half + 4, b, false, WORLD_GROUPS) ?? null;
    const col = hit ? hit.collider : -1;
    _v.set(r.vx, r.vy, r.vz);
    ctx.damage?.apply({
      position: _c, radius: r.half + 1.5, impulse: Math.min(40, dv * 0.5), kind: 'impact',
      source: 'weirdweapons.car', damage: dp, dir: _d, velocity: _v, collider: col >= 0 ? col : undefined,
    });
    ctx.npcs.ragdollHit?.(_c.x, _c.y, _c.z, r.half + 1.5, r.vx * 0.35, 4 + Math.abs(r.vy) * 0.2, r.vz * 0.35);
    ctx.fx.sparks(_c, _n.copy(_d).negate(), Math.min(1.5, dv / 40));
    ctx.fx.dust(_c, Math.min(1.8, 0.4 + dp / 1500));
    if (hit?.tag?.material === 'glass') ctx.fx.glassShards(_c, 24);
    const camD = ctx.engine.camera.position.distanceTo(_c);
    ctx.cameraRig.shake(Math.min(0.5, (dp / 3000) * (40 / (40 + camD))), 0.3);
    this.stats.impacts++;
    this.stats.lastImpactDp = Math.round(dp);
    this.stats.lastImpactKind = hit?.tag?.kind ?? 'body';
    this.cine(_c, dp);
    ctx.events.emit('weirdweapons.impact', { kind: 'car', position: _c, dp });
  }

  // ───────────────────────────── flying cows ─────────────────────────────
  private stepCows(dt: number): void {
    const { ctx } = this;
    const A = ctx.features.animals;
    const hs = this.weapons?.hs;
    for (const f of this.cows) {
      if (!f.ok) continue;
      f.t += dt;
      const p = A?.herdPos?.(f.herd, _p) ?? null;
      if (!p) {
        f.ok = false;
        continue;
      }
      if (f.t > WW.thrownS || f.hits >= 2 || !hs) {
        f.prev.copy(p);
        continue;
      }
      _d.copy(p).sub(f.prev);
      const step = _d.length();
      const sp = step / Math.max(1e-4, dt);
      if (sp > 12 && step < 20) {
        _d.multiplyScalar(1 / step);
        const hit = hs.cast(f.prev, _d, step + 1.2, null, false, WORLD_GROUPS);
        if (hit) {
          f.hits++;
          const mass = 650;
          const dp = Math.min(WW.impactDpMax, (0.5 * mass * sp * sp) / WW.impactJPerDp);
          _v.copy(_d).multiplyScalar(sp);
          ctx.damage?.apply({
            position: hit.point, radius: 2.5, impulse: Math.min(25, sp * 0.3), kind: 'impact',
            source: 'weirdweapons.cow', damage: dp, dir: _d, velocity: _v, collider: hit.collider >= 0 ? hit.collider : undefined,
          });
          ctx.fx.dust(hit.point, Math.min(1.6, 0.6 + dp / 1500), 0x9a8a70);
          this.stats.impacts++;
          this.stats.lastImpactDp = Math.round(dp);
          this.stats.lastImpactKind = `cow → ${hit.tag?.kind ?? 'ground'}`;
          ctx.events.emit('weirdweapons.impact', { kind: 'cow', position: hit.point, dp });
        }
      }
      f.prev.copy(p);
    }
  }

  onShift(delta: THREE.Vector3): void {
    for (const f of this.cows) f.prev.sub(delta);
  }

  private ownCars(): number {
    let n = 0;
    for (const c of this.cars) if (c.v) n++;
    return n;
  }

  private dropCar(i: number, despawn: boolean): void {
    const r = this.cars[i];
    if (!r) return;
    this.cars.splice(i, 1);
    const v = r.v;
    if (!despawn || !v || !v.alive) return;
    const F = this.ctx.fleet as FleetSystem | undefined;
    if (F) F.despawnVehicle(v);
    else v.despawn();
  }

  /** X08 bubbles: a body dropped by a popped bubble is tracked like a launched car (its landing damages). */
  trackDrop(b: RAPIER_T.RigidBody, half: number): void {
    for (const c of this.cars) if (c.body === b.handle) {
      c.t = 0;
      c.hits = 0;
      return;
    }
    if (this.cars.length > 40) return;
    const v = b.linvel(_rv);
    // longer than a launch: a bubble drop falls ~20 m (2 s) before it lands
    this.cars.push({ v: null, body: b.handle, mass: Math.max(50, b.mass()), half: Math.max(0.5, half), t: -2, vx: v.x, vy: v.y, vz: v.z, cool: 0, hits: 0 });
  }

  /** Reset: every fired body goes. */
  clear(): void {
    const { ctx } = this;
    const R = ctx.ragdolls;
    if (R) for (const id of this.rags) if (R.alive(id)) R.release(id);
    this.rags.length = 0;
    while (this.cars.length) this.dropCar(this.cars.length - 1, true);
    this.cars.length = 0;
    const A = ctx.features.animals;
    for (const f of this.cows) A?.removeHerd?.(f.herd);
    this.cows.length = 0;
    this.fireDownT = -1;
    this.altHoldT = 0;
    if (this.slowT > 0) ctx.game.holdTimeScale('weirdweapons.cine', null);
    this.slowT = 0;
  }

  /** Is this rigid body one of our launched cars? (the bubble / size ray treat it like any car) */
  isLaunched(handle: number): boolean {
    for (const c of this.cars) if (c.body === handle) return true;
    return false;
  }

  dispose(): void {
    this.clear();
    if (this.slowT > 0) this.ctx.game.holdTimeScale('weirdweapons.cine', null);
    this.slowT = 0;
  }
}
