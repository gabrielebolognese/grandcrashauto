import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { sharedStandard } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { skySurface } from '../../missiles/ground';
import { worldGravity } from '../hero/Controller';
import { planeRadius, skyPlaneById, skyPlanes } from '../hero/planeHit';
import { shipDims, shipsOf } from '../hero-planes/shipLink';
import type { ShipHold } from '../ships/types';
import { RIVAL } from './config';

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _t = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const AX = new THREE.Vector3();

/** What the throw needs from the rival. */
export interface ThrowHost {
  /** LOCAL rival centre (physics step). */
  readonly pos: THREE.Vector3;
  heroCenter(out: THREE.Vector3): boolean;
  heroVelocity(out: THREE.Vector3): THREE.Vector3;
  /** Vanish → reappear (streak, flares, sound). */
  blinkTo(to: THREE.Vector3): void;
  /** Hover the rival at a LOCAL point this step (autopilot, no braking overshoot). */
  holdAt(p: THREE.Vector3, speed: number): void;
  /** Arms-up lift pose on / off, facing a LOCAL point. */
  lift(on: boolean): void;
  /** What he threw hit the hero (kind, LOCAL point, unit dir). */
  hitHero(kind: 'car' | 'plane' | 'ship' | 'slab', at: THREE.Vector3, dir: THREE.Vector3): void;
  /** It landed in the world (collateral). */
  landed(kind: string, at: THREE.Vector3): void;
  say(kind: 'throw' | 'ship'): void;
  sound(kind: 'crack' | 'smash' | 'punch', at: THREE.Vector3, power: number): void;
}

type Kind = '' | 'car' | 'plane' | 'ship' | 'slab';

/**
 * H09 · Vantor fights dirty: he rips a car / bus off the road and throws it (ballistic, explodes where it lands or on
 * the hero), grabs a sky plane by the tail and flings it at you on H05's ki strings, and at 25 % he heaves the nearest
 * ship out of the harbour (T7's `ships.grab`, kinematic, a lob) — or, with no ship around, a 30 m slab of road deck.
 * Phases: 1 reach · 2 lift · 3 flying. Fixed-step logic; LOCAL, shifted on originShift.
 */
export class RivalThrow {
  kind: Kind = '';
  phase = 0;
  private t = 0;
  // car
  private col = -1;
  // plane
  private sky = -1;
  private planeHit = false;
  // ship / slab: the flying pose
  private hold: ShipHold | null = null;
  private slab: THREE.Mesh | null = null;
  private slabGeo: THREE.BoxGeometry | null = null;
  readonly fp = new THREE.Vector3();
  readonly fv = new THREE.Vector3();
  private readonly lift0 = new THREE.Vector3();
  private readonly fq = new THREE.Quaternion();
  private spin = 0;
  private lowest = 0;
  private size = 30;
  /** What happened last (status). */
  last = '';
  thrown = 0;

  constructor(private ctx: GameContext, private host: ThrowHost) {}

  get busy(): boolean {
    return this.kind !== '';
  }

  /** Something throwable near the rival right now (car ≤ throwCar / sky plane ≤ throwPlane). */
  canThrow(nearestCar: (c: THREE.Vector3, r: number) => number): boolean {
    if (nearestCar(this.host.pos, RIVAL.ai.throwCar) >= 0) return true;
    return this.nearestPlane() >= 0;
  }

  private nearestPlane(): number {
    let best = RIVAL.ai.throwPlane;
    let id = -1;
    const c = this.host.pos;
    for (const p of skyPlanes(this.ctx)) {
      if (p.gone || p.down || p.hit) continue;
      const d = p.pos.distanceTo(c);
      if (d < best) {
        best = d;
        id = p.id;
      }
    }
    return id;
  }

  /** Start a car throw on this collider (a traffic / parked car the rival found). */
  startCar(col: number): boolean {
    const ctx = this.ctx;
    ctx.features.traffic?.wake(col);
    const b = this.bodyOf(col);
    if (!b || !b.isDynamic()) return false;
    this.kind = 'car';
    this.col = col;
    this.phase = 1;
    this.t = 0;
    const p = b.translation(_t);
    _a.set(p.x, p.y + 3, p.z);
    _a.x += this.host.pos.x > p.x ? 2.5 : -2.5;
    this.host.blinkTo(_a);
    this.host.say('throw');
    return true;
  }

  /** Start a plane throw (the nearest sky plane, or `id`). */
  startPlane(id = -1): boolean {
    if (!this.ctx.features.heroPlanes?.puppet) return false;
    const sid = id >= 0 ? id : this.nearestPlane();
    const p = skyPlaneById(this.ctx, sid);
    if (!p || p.gone) return false;
    this.kind = 'plane';
    this.sky = sid;
    this.phase = 1;
    this.t = 0;
    this.planeHit = false;
    this.tailPoint(_a);
    this.host.blinkTo(_a);
    this.host.say('throw');
    return true;
  }

  /** The 25 % move: the nearest ship (≤ 3 km), else a slab of road deck. */
  startHeave(): boolean {
    const ctx = this.ctx;
    const ships = shipsOf(ctx);
    if (ships?.grab) {
      const off = ctx.origin.offset;
      try {
        const info = ships.nearest(this.host.pos.x + off.x, this.host.pos.z + off.z, 3000);
        const hold = info ? ships.grab(info.id) : null;
        if (hold && hold.active) {
          this.hold = hold;
          this.kind = 'ship';
          const d = shipDims(hold.visual);
          this.size = d.L;
          this.lowest = d.y0;
          const t = hold.body.translation(_t);
          this.fp.set(t.x, t.y, t.z);
          const r = hold.body.rotation();
          this.fq.set(r.x, r.y, r.z, r.w);
          this.lift0.copy(this.fp);
          this.phase = 2;
          this.t = 0;
          _a.copy(this.fp);
          _a.y += d.y0 - 3;
          this.host.blinkTo(_a);
          ctx.fx.splash?.({ position: _b.copy(this.fp), velocity: _v.set(0, 25, 0), size: Math.min(40, 8 + d.L / 8) });
          this.host.say('ship');
          return true;
        }
      } catch (err) {
        reportError('[rival] ship heave failed', err);
      }
    }
    return this.startSlab();
  }

  private startSlab(): boolean {
    const ctx = this.ctx;
    const c = this.host.pos;
    const g = skySurface(ctx, c.x, c.z);
    this.slabGeo = new THREE.BoxGeometry(30, 2.4, 12);
    const m = new THREE.Mesh(this.slabGeo, sharedStandard({ color: 0x8d8a86, roughness: 0.92, metalness: 0 }));
    m.castShadow = true;
    m.userData.owner = 'rival';
    m.name = 'rival-slab';
    ctx.engine.scene.add(m);
    this.slab = m;
    this.kind = 'slab';
    this.size = 30;
    this.lowest = -1.2;
    this.fp.set(c.x, g + 1.2, c.z);
    this.fq.identity();
    this.lift0.copy(this.fp);
    this.phase = 2;
    this.t = 0;
    try {
      // ripped out of the street: a crater-dent, rubble, dust
      ctx.damage?.apply({ position: _a.set(c.x, g, c.z), radius: 12, impulse: 20, kind: 'impact', source: 'rival.slab' });
      ctx.damage?.debris.burst(_a, { count: 18, size: 1.2, look: 'concrete', speed: 16, velocity: _v.set(0, 10, 0) });
    } catch (err) {
      reportError('[rival] slab rip failed', err);
    }
    this.host.say('ship');
    this.host.sound('smash', this.fp, 1);
    return true;
  }

  private bodyOf(col: number): RAPIER_T.RigidBody | null {
    try {
      const c = this.ctx.physics.world.getCollider(col);
      return c?.parent() ?? null;
    } catch {
      return null;
    }
  }

  private tailPoint(out: THREE.Vector3): boolean {
    const p = skyPlaneById(this.ctx, this.sky);
    if (!p) return false;
    _v.copy(p.vel);
    if (_v.lengthSq() < 1) _v.set(0, 0, 1);
    _v.normalize();
    out.copy(p.pos).addScaledVector(_v, -planeRadius(p.visual) * 0.9);
    out.y += 3;
    return true;
  }

  /** Fixed step. */
  step(dt: number): void {
    if (!this.kind) return;
    this.t += dt;
    try {
      if (this.kind === 'car') this.stepCar(dt);
      else if (this.kind === 'plane') this.stepPlane();
      else this.stepHeave(dt);
    } catch (err) {
      reportError(`[rival] ${this.kind} throw failed`, err);
      this.end(false);
    }
  }

  private stepCar(dt: number): void {
    const b = this.bodyOf(this.col);
    if (!b) return this.end(false);
    const t = b.translation(_t);
    _a.set(t.x, t.y, t.z);
    if (this.phase === 1) {
      // he takes it: up over his head over 0.7 s
      this.host.lift(true);
      _b.copy(this.host.pos);
      _b.y += 2.6;
      b.setLinvel({ x: (_b.x - _a.x) / Math.max(dt, 0.2), y: (_b.y - _a.y) / Math.max(dt, 0.2) + worldGravity() * dt, z: (_b.z - _a.z) / Math.max(dt, 0.2) }, true);
      b.setAngvel({ x: 0, y: 0.6, z: 0 }, true);
      if (this.t > 0.7) {
        this.phase = 3;
        this.t = 0;
        this.host.lift(false);
        if (!this.host.heroCenter(_b)) return this.end(false);
        this.lob(_a, _b, 85, this.fv);
        b.setLinvel(this.fv, true);
        b.setAngvel({ x: (Math.random() - 0.5) * 4, y: (Math.random() - 0.5) * 3, z: (Math.random() - 0.5) * 4 }, true);
        this.host.sound('crack', _a, 0.9);
        this.thrown++;
        this.last = 'car';
      }
      return;
    }
    // flying: on the hero = a hit; slowed hard / 4 s = it crashed (it blows up where it lands)
    const lv = b.linvel(_lv);
    const sp = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
    if (this.host.heroCenter(_b) && _b.distanceTo(_a) < 5.5) {
      _v.set(lv.x, lv.y, lv.z).normalize();
      this.host.hitHero('car', _a, _v);
      this.boom(_a, 9, 'car');
      return this.end(true);
    }
    if ((this.t > 0.35 && sp < 18) || this.t > 4) {
      this.boom(_a, 9, 'car');
      return this.end(true);
    }
  }

  private stepPlane(): void {
    const p = skyPlaneById(this.ctx, this.sky);
    if (!p || p.gone) return this.end(this.phase === 3);
    if (this.phase === 1) {
      // he rides the tail a moment, arms up (H05's strings take it when he lets go)
      this.host.lift(true);
      if (this.tailPoint(_a)) this.host.holdAt(_a, 400);
      if (this.t > 0.8) {
        this.phase = 3;
        this.t = 0;
        this.host.lift(false);
        if (!this.host.heroCenter(_b)) return this.end(false);
        const off = this.ctx.origin.offset;
        try {
          this.ctx.features.heroPlanes?.puppet(this.sky, { kind: 'place', ax: _b.x + off.x, az: _b.z + off.z, ay: _b.y, name: 'Kestrel' }, { cam: false });
        } catch (err) {
          reportError('[rival] plane fling failed', err);
          return this.end(false);
        }
        this.host.sound('crack', p.pos, 1);
        this.thrown++;
        this.last = 'plane';
        // away from it at once (the strings fly it on their own)
        _a.copy(this.host.pos);
        _a.y += 25;
        _a.x += 20;
        this.host.blinkTo(_a);
      }
      return;
    }
    if (!this.planeHit && this.host.heroCenter(_b) && _b.distanceTo(p.pos) < Math.max(30, planeRadius(p.visual) * 0.9)) {
      this.planeHit = true;
      _v.copy(p.vel).normalize();
      this.host.hitHero('plane', p.pos, _v);
    }
    if (p.down || this.t > 14) this.end(true);
  }

  private stepHeave(dt: number): void {
    const hold = this.hold;
    if (this.kind === 'ship' && (!hold || !hold.active)) return this.end(this.phase === 3);
    const g = worldGravity();
    if (this.phase === 2) {
      // lift: up 45 m over 2.2 s, him under the keel, arms up
      this.host.lift(true);
      const k = Math.min(1, this.t / 2.2);
      const e = k * k * (3 - 2 * k);
      this.fp.copy(this.lift0);
      this.fp.y += e * (this.kind === 'ship' ? 45 : 30);
      this.fq.setFromAxisAngle(AX.set(1, 0, 0), Math.sin(this.t * 2.2) * 0.04 * e);
      _a.copy(this.fp);
      _a.y += this.lowest - 2.2;
      this.host.holdAt(_a, 200);
      this.pose();
      if (this.t > 2.4) {
        this.phase = 3;
        this.t = 0;
        this.host.lift(false);
        if (!this.host.heroCenter(_b)) return this.end(false);
        // lead the hero a little; flight speed by size (a liner lumbers)
        this.host.heroVelocity(_v);
        _b.addScaledVector(_v, 1.2);
        this.lob(this.fp, _b, this.kind === 'ship' ? 75 : 95, this.fv);
        this.spin = (Math.random() < 0.5 ? -1 : 1) * 0.35;
        this.host.sound('crack', this.fp, 1);
        this.thrown++;
        this.last = this.kind;
        // he backs off out of the way
        _a.copy(this.fp);
        _a.y += this.size * 0.4 + 20;
        this.host.blinkTo(_a);
      }
      return;
    }
    // flying: ballistic, a slow tumble about its side axis
    this.fv.y -= g * dt;
    this.fp.addScaledVector(this.fv, dt);
    _q.setFromAxisAngle(AX.set(1, 0, 0), this.spin * dt);
    this.fq.multiply(_q);
    this.pose();
    const floor = skySurface(this.ctx, this.fp.x, this.fp.z);
    const near = this.host.heroCenter(_b) && _b.distanceTo(this.fp) < this.size * 0.5;
    if (near || this.fp.y + this.lowest <= floor + 1.5 || this.t > 10) {
      _v.copy(this.fv).normalize();
      if (this.host.heroCenter(_b) && _b.distanceTo(this.fp) < this.size * 0.5 + 20) this.host.hitHero(this.kind === 'ship' ? 'ship' : 'slab', this.fp, _v);
      _a.set(this.fp.x, Math.max(floor, this.fp.y + this.lowest), this.fp.z);
      this.impact(_a);
      this.end(true);
    }
  }

  /** Write the flying pose (ship: kinematic next pose; slab: the mesh). */
  private pose(): void {
    if (this.kind === 'ship' && this.hold?.active) {
      const b = this.hold.body;
      b.setNextKinematicTranslation({ x: this.fp.x, y: this.fp.y, z: this.fp.z });
      b.setNextKinematicRotation({ x: this.fq.x, y: this.fq.y, z: this.fq.z, w: this.fq.w });
    } else if (this.slab) {
      this.slab.position.copy(this.fp);
      this.slab.quaternion.copy(this.fq);
    }
  }

  /** The heaved ship / slab lands: a huge blast, a dent, holes, the hull let go (split when a liner lands hard). */
  private impact(at: THREE.Vector3): void {
    const ctx = this.ctx;
    const big = this.kind === 'ship' ? Math.min(60, 20 + this.size * 0.2) : 26;
    ctx.fx.blast?.({ position: at, tier: 'huge', radius: big, source: 'rival.heave', dir: _v });
    ctx.damage?.apply({ position: at, radius: big * 0.8, impulse: 40, kind: 'impact', source: 'rival.heave', dir: _v });
    ctx.fx.splash?.({ position: at, velocity: _b.copy(this.fv).multiplyScalar(0.6), size: Math.min(60, 10 + big * 0.6) });
    if (this.kind === 'ship' && this.hold?.active) {
      const ships = shipsOf(ctx);
      const id = this.hold.id;
      try {
        ships?.damage?.(id, { point: at, area: 30, energy: 6e8 });
        this.hold.release({ x: this.fv.x * 0.25, y: 0, z: this.fv.z * 0.25 }, { x: this.spin, y: 0, z: 0 });
        if (this.fv.length() > 50) ships?.split?.(id, 0.5);
      } catch (err) {
        reportError('[rival] ship landing failed', err);
      }
    } else {
      ctx.damage?.debris.burst(at, { count: 30, size: 1.6, look: 'concrete', speed: 22, velocity: _b.set(0, 12, 0) });
    }
    this.host.landed(this.kind === 'ship' ? 'ship' : 'building', at);
    this.host.sound('smash', at, 1);
  }

  /** A car blowing up where it hit. */
  private boom(at: THREE.Vector3, r: number, kind: string): void {
    const ctx = this.ctx;
    try {
      ctx.damage?.apply({ position: at, radius: r, impulse: 20, kind: 'explosion', source: 'rival.throw', collider: this.col >= 0 ? this.col : undefined, damage: 4000, legacyEvent: true });
      ctx.fx.blast?.({ position: at, tier: 'medium', radius: r, source: 'rival.throw', damage: false });
    } catch (err) {
      reportError('[rival] thrown car blast failed', err);
    }
    this.host.landed(kind, at);
  }

  /** Ballistic launch velocity from a to b at `speed` (horizontal), arcing over gravity. */
  private lob(a: THREE.Vector3, b: THREE.Vector3, speed: number, out: THREE.Vector3): void {
    _v.subVectors(b, a);
    const h = Math.sqrt(_v.x * _v.x + _v.z * _v.z);
    const T = Math.max(0.4, Math.min(6, h / speed));
    out.set(_v.x / T, (_v.y + 0.5 * worldGravity() * T * T) / T, _v.z / T);
  }

  /** Drop it (knocked / reset / removed). done = it was thrown (counts as used). */
  end(done: boolean): void {
    this.host.lift(false);
    if (this.kind === 'ship' && this.hold?.active && this.phase !== 3) {
      try {
        this.hold.release({ x: 0, y: -2, z: 0 }, { x: 0, y: 0, z: 0 });
      } catch {
        /* gone */
      }
    } else if (this.kind === 'ship' && this.hold?.active) {
      try {
        this.hold.release({ x: this.fv.x * 0.3, y: this.fv.y * 0.3, z: this.fv.z * 0.3 }, { x: 0, y: 0, z: 0 });
      } catch {
        /* gone */
      }
    }
    this.hold = null;
    if (this.slab) {
      this.slab.removeFromParent();
      this.slab = null;
    }
    this.slabGeo?.dispose();
    this.slabGeo = null;
    this.kind = '';
    this.phase = 0;
    this.col = -1;
    this.sky = -1;
    void done;
  }

  shift(dx: number, dz: number): void {
    for (const v of [this.fp, this.lift0]) {
      v.x -= dx;
      v.z -= dz;
    }
  }
}
