import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { len2, len3 } from '../../core/math';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { ShipHold } from '../ships/types';
import type { AtlasSystem } from './AtlasSystem';
import { ATLAS } from './config';

type HeldKind = 'car' | 'ship' | 'plane' | 'people' | '';

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _t = { x: 0, y: 0, z: 0 };
const ZERO = { x: 0, y: 0, z: 0 };
const G_W = 9.81;
const MAXP = 5;

/**
 * T8-N01 · Atlas grab / throw (E): the nearest grabbable within 60 m of his hands, in the spec's order — ship (T7's
 * `ships.grab` hold), sky plane (P04 `skyTraffic.control` keeps AirTraffic's hands off), car / bus / truck (V01 / R04:
 * traffic wakes into a dynamic body first), a handful of people (C03 bodies pinned in his palm, they wave). The Kaiju is
 * Wrestle.ts (stunned = suplex). Held = driven to the grip every fixed step (kinematic target or velocity);
 * throw = release with the hand's velocity × 1.4 toward the crosshair (+ a spin on ships). Handles only: no cached
 * positions survive an origin shift except the grip (shifted).
 */
export class AtlasGrab {
  kind: HeldKind = '';
  what = '';
  private carBody = -1; // rigid-body handle (f64 bit-cast: plain number)
  private carMass = 1;
  private ship: ShipHold | null = null;
  private shipKinematic = false;
  private plane: SkyPlane | null = null;
  private planeBody = -1;
  private readonly people: number[] = [];
  /** The grip (LOCAL) this step and last step: its velocity is the throw. */
  private readonly grip = new THREE.Vector3();
  private readonly gripPrev = new THREE.Vector3();
  private readonly gripVel = new THREE.Vector3();
  private readonly holdQ = new THREE.Quaternion();
  private holdYaw = 0;
  private t = 0;
  private readonly tmpT = { x: 0, y: 0, z: 0 };

  constructor(private ctx: GameContext, private sys: AtlasSystem) {}

  get holding(): boolean {
    return this.kind !== '';
  }

  // ───────────────────────────── grab ─────────────────────────────
  grabNearest(want: string): string {
    const sys = this.sys;
    const h = sys.hero();
    if (!h || !sys.giant) return 'error: not in Atlas form';
    if (this.holding) this.drop();
    const k = sys.k;
    // the hands' reach centre: in front of his chest, half way down (he bends to pick things up)
    const yaw = h.state.yaw;
    const c = _p.set(sys.pos.x + Math.sin(yaw) * 0.3 * k, sys.floorAt(sys.pos.x, sys.pos.z) + 6, sys.pos.z + Math.cos(yaw) * 0.3 * k);
    const any = want === 'any';
    if (any || want === 'ship') {
      const r = this.tryShip(c);
      if (r) return r;
    }
    if (any || want === 'plane') {
      const r = this.tryPlane(c, any ? ATLAS.grabReach + 40 : 1500);
      if (r) return r;
    }
    if (any || want === 'car' || want === 'bus' || want === 'truck') {
      const r = this.tryCar(c, want === 'bus' || want === 'truck');
      if (r) return r;
    }
    if (any || want === 'person' || want === 'people') {
      const r = this.tryPeople(c);
      if (r) return r;
    }
    return `error: nothing to grab within ${ATLAS.grabReach} m${any ? '' : ` (${want})`}`;
  }

  private tryShip(c: THREE.Vector3): string | null {
    const ctx = this.ctx;
    const ships = ctx.ships;
    if (!ships?.grab) return null;
    const off = ctx.origin.offset;
    const info = ships.nearest(c.x + off.x, c.z + off.z, ATLAS.grabReach + 160);
    if (!info || !info.visual || !info.body) return null;
    let hold: ShipHold | null = null;
    try {
      hold = ships.grab(info.id);
    } catch (err) {
      reportError('[heroAtlas] ships.grab failed', err);
    }
    if (!hold) return null;
    this.ship = hold;
    this.shipKinematic = hold.body.isKinematic();
    const r = hold.body.rotation();
    this.holdQ.set(r.x, r.y, r.z, r.w);
    _v.set(0, 0, 1).applyQuaternion(this.holdQ);
    this.holdYaw = Math.atan2(_v.x, _v.z);
    this.begin('ship', info.name || 'a ship');
    return `atlas: lifted ${this.what} (${Math.round(hold.massT)} t) by the bow`;
  }

  private tryPlane(c: THREE.Vector3, reach: number): string | null {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    if (!sky) return null;
    let best: SkyPlane | null = null, bd = reach;
    // his hands reach up to his own height too
    const hy = this.sys.pos.y;
    for (const p of sky.all()) {
      if (p.hit || (p as { gone?: boolean }).gone) continue;
      const d = len3(p.pos.x - c.x, Math.max(0, Math.abs(p.pos.y - hy) - this.sys.k), p.pos.z - c.z);
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    if (!best) return null;
    const body = this.bodyOfPlane(best);
    if (!body) return null;
    try {
      sky.control(best.id, () => {
        /* held: we drive the body */
      });
      sky.pin(best.id, 120);
    } catch {
      /* sky */
    }
    this.plane = best;
    this.planeBody = body.handle;
    const r = body.rotation();
    this.holdQ.set(r.x, r.y, r.z, r.w);
    this.holdYaw = best.yaw;
    this.begin('plane', best.name || 'a plane');
    return `atlas: caught ${this.what} like a dart`;
  }

  private bodyOfPlane(p: SkyPlane): RAPIER_T.RigidBody | null {
    const world = this.ctx.physics.world;
    if (!world) return null;
    for (const h of p.collHandles) {
      const c = world.getCollider(h);
      const b = c?.parent();
      if (b) return b;
    }
    return null;
  }

  private tryCar(c: THREE.Vector3, big: boolean): string | null {
    const ctx = this.ctx;
    const h = this.sys.hero();
    const world = ctx.physics.world;
    if (!h || !world) return null;
    const col = h.melee.nearestCar(c, ATLAS.grabReach, 0, 1, -2, _w);
    if (col < 0) return null;
    const cc = world.getCollider(col);
    if (!cc) return null;
    let body = cc.parent();
    if (body && !body.isDynamic()) {
      ctx.features.traffic?.wake(col);
      body = world.getCollider(col)?.parent() ?? null;
    }
    if (!body || !body.isDynamic()) return null;
    const m = body.mass();
    this.carBody = body.handle;
    this.carMass = m;
    const r = body.rotation();
    this.holdQ.set(r.x, r.y, r.z, r.w);
    _v.set(0, 0, 1).applyQuaternion(this.holdQ);
    this.holdYaw = Math.atan2(_v.x, _v.z);
    const label = m > 9000 ? 'a bus' : m > 4000 ? 'a truck' : 'a car';
    void big;
    this.begin('car', label);
    return `atlas: picked up ${label} (${Math.round(m / 100) / 10} t): it is a shoe now`;
  }

  private tryPeople(c: THREE.Vector3): string | null {
    const ctx = this.ctx;
    const R = ctx.ragdolls;
    if (!R?.pin) return null;
    const near = ctx.npcs.nearestPerson?.(c.x, c.y - 5, c.z, ATLAS.grabReach, 0, 1, -2, _w) ?? -1;
    if (near < 0) return null;
    // they scatter below, a handful end up in his palm
    ctx.npcs.ragdollBlast?.(_w, 12, 3);
    this.people.length = 0;
    this.grip.copy(this.handGrip(_v));
    for (let i = 0; i < MAXP; i++) {
      const a = (i / MAXP) * Math.PI * 2;
      const id = R.launch({
        seed: (Math.random() * 1e9) | 0,
        from: { x: this.grip.x + Math.cos(a) * 1.2, y: this.grip.y, z: this.grip.z + Math.sin(a) * 1.2, yaw: a, clip: 'idle' },
        velocity: ZERO,
        conscious: true,
        source: 'hero',
      });
      if (id >= 0) this.people.push(id);
    }
    if (!this.people.length) return null;
    this.begin('people', `${this.people.length} people`);
    return `atlas: ${this.what} in his palm (they wave)`;
  }

  private begin(kind: HeldKind, what: string): void {
    this.kind = kind;
    this.what = what;
    this.t = 0;
    this.gripVel.set(0, 0, 0);
    this.gripOf(this.grip);
    this.gripPrev.copy(this.grip);
    const h = this.sys.hero();
    if (h) {
      h.ctl.state.grabbing = true;
      // big things go over his head (both arms up), small ones sit in the right hand
      if (kind === 'ship' || kind === 'plane') h.pose('raiseOrb', true);
    }
    this.sys.emit('grab', this.grip, kind === 'ship' ? 2 : 1);
    this.sys.last = `holding ${what}`;
  }

  // ───────────────────────────── hold ─────────────────────────────
  /** The grip point (LOCAL) for what he holds. */
  private gripOf(out: THREE.Vector3): THREE.Vector3 {
    const sys = this.sys;
    const k = sys.k;
    const h = sys.hero();
    const yaw = h ? h.body.bodyYaw : 0;
    if (this.kind === 'ship' || this.kind === 'plane') {
      // over his head, a little forward: the ship like a club, the plane like a dart
      return out.set(sys.pos.x + Math.sin(yaw) * 0.12 * k, sys.pos.y + 1.15 * k, sys.pos.z + Math.cos(yaw) * 0.12 * k);
    }
    return this.handGrip(out);
  }

  private handGrip(out: THREE.Vector3): THREE.Vector3 {
    const h = this.sys.hero();
    if (!h) return out.copy(this.sys.pos);
    h.handPosition(out, false);
    out.y += 0.06 * this.sys.k;
    return out;
  }

  fixedStep(dt: number): void {
    if (!this.holding) return;
    const ctx = this.ctx;
    this.t += dt;
    this.gripPrev.copy(this.grip);
    this.gripOf(this.grip);
    _v.subVectors(this.grip, this.gripPrev).multiplyScalar(1 / Math.max(1e-4, dt));
    if (_v.lengthSq() < 400 * 400) this.gripVel.lerp(_v, 0.5);
    const h = this.sys.hero();
    const yaw = h ? h.body.bodyYaw : 0;
    const world = ctx.physics.world;
    if (!world) return this.drop();
    switch (this.kind) {
      case 'car': {
        const b = world.getRigidBody(this.carBody);
        if (!b) return this.drop();
        // its centre in his palm, turned with him, held flat (a shoe on its side)
        _e.set(0, yaw + this.holdYaw * 0, Math.PI * 0.5, 'YXZ');
        _q.setFromEuler(_e);
        this.drive(b, false, this.grip, _q, dt);
        break;
      }
      case 'ship': {
        const s = this.ship;
        if (!s || !s.active || !world.getRigidBody(s.body.handle)) return this.drop();
        // by the bow: the hull hangs down-ish then swings up as he lifts it (club over the shoulder)
        const up = Math.min(1, this.t / 1.5);
        const L = this.lengthOf();
        // long hulls are held flatter (a bat over the shoulder), short ones hang nose-up like a club
        _e.set(-(0.4 + 0.9 * up) * Math.max(0.3, Math.min(1, 120 / L)), yaw, 0, 'YXZ');
        _q.setFromEuler(_e);
        // the bow (its +Z end, half its length) sits at the grip
        _w.set(0, 0, -L * 0.42).applyQuaternion(_q).add(this.grip);
        this.drive(s.body, this.shipKinematic, _w, _q, dt);
        break;
      }
      case 'plane': {
        const p = this.plane;
        const b = world.getRigidBody(this.planeBody);
        if (!p || !b || p.hit) return this.drop();
        _e.set(-0.2, yaw, 0, 'YXZ');
        _q.setFromEuler(_e);
        this.drive(b, false, this.grip, _q, dt);
        p.pos.copy(this.grip);
        p.vel.copy(this.gripVel);
        p.speed = this.gripVel.length();
        break;
      }
      case 'people': {
        const R = ctx.ragdolls;
        if (!R?.pin) return this.drop();
        let alive = 0;
        for (let i = 0; i < this.people.length; i++) {
          const id = this.people[i];
          const a = (i / this.people.length) * Math.PI * 2 + this.t * 0.3;
          if (R.pin(id, this.grip.x + Math.cos(a) * 1.3, this.grip.y + 0.4, this.grip.z + Math.sin(a) * 1.3, 8, 60)) alive++;
        }
        if (!alive) return this.drop();
        break;
      }
    }
  }

  private lengthOf(): number {
    return this.ship?.visual.spec.L ?? 120;
  }

  /** Drive a body so its root ends this step at pos / q (kinematic target or velocity). */
  private drive(b: RAPIER_T.RigidBody, kinematic: boolean, pos: THREE.Vector3, q: THREE.Quaternion, dt: number): void {
    if (kinematic) {
      b.setNextKinematicTranslation(pos);
      b.setNextKinematicRotation(q);
      return;
    }
    const t = b.translation(this.tmpT);
    _v.set((pos.x - t.x) / dt, (pos.y - t.y) / dt, (pos.z - t.z) / dt);
    if (_v.lengthSq() > 600 * 600) {
      _t.x = pos.x;
      _t.y = pos.y;
      _t.z = pos.z;
      b.setTranslation(_t, true);
      _v.copy(this.gripVel);
    }
    b.setLinvel(_v, true);
    b.setRotation(q, true);
    b.setAngvel(ZERO, true);
  }

  /** A blink: what he holds comes along at once. */
  carryAlong(): void {
    if (!this.holding) return;
    this.gripOf(this.grip);
    this.gripPrev.copy(this.grip);
    this.gripVel.set(0, 0, 0);
  }

  frame(_realDt: number): void {
    // the held pose is the body's (raiseOrb for ships / planes); nothing per frame
  }

  // ───────────────────────────── throw ─────────────────────────────
  /** Throw toward a LOCAL point (null = the crosshair / the look). */
  throwNow(target: THREE.Vector3 | null): string {
    if (!this.holding) return 'error: holding nothing';
    const ctx = this.ctx;
    const sys = this.sys;
    const h = sys.hero();
    if (!h) return 'error: no hero';
    const s = h.state;
    const A = ATLAS;
    // the aim: the target, else the crosshair hit, else 800 m down the look
    if (!target) {
      const t = h.aimNow?.() ?? h.target;
      if (t) target = _p.copy(t.point);
      else {
        const cp = Math.cos(s.pitch);
        target = _p.set(sys.pos.x + Math.sin(s.yaw) * cp * 800, sys.pos.y + Math.sin(s.pitch) * 800, sys.pos.z + Math.cos(s.yaw) * cp * 800);
      }
    }
    // ballistic: reach the target in t at the throw speed (hand velocity × 1.4 adds on top)
    _w.subVectors(target, this.grip);
    const d = Math.max(1, _w.length());
    const sp = clamp(d / 3, A.throwMin, A.throwMax);
    const tt = d / sp;
    _v.copy(_w).multiplyScalar(1 / tt);
    _v.y += 0.5 * G_W * tt;
    _v.addScaledVector(this.gripVel, A.throwK - 1);
    const world = ctx.physics.world;
    const kind = this.kind;
    const what = this.what;
    switch (kind) {
      case 'car': {
        const b = world?.getRigidBody(this.carBody);
        if (b) {
          b.setLinvel(_v, true);
          b.setAngvel({ x: (Math.random() - 0.5) * 6, y: (Math.random() - 0.5) * 4, z: (Math.random() - 0.5) * 6 }, true);
        }
        break;
      }
      case 'ship': {
        const s2 = this.ship;
        if (s2?.active) {
          // a spin on ships (end over end along the throw)
          const ax = -_v.z, az = _v.x;
          const al = len2(ax, az) || 1;
          s2.release({ x: _v.x, y: _v.y, z: _v.z }, { x: (ax / al) * 0.5, y: 0.2, z: (az / al) * 0.5 });
        }
        break;
      }
      case 'plane': {
        const p = this.plane;
        const b = world?.getRigidBody(this.planeBody);
        try {
          if (p) {
            ctx.skyTraffic?.control(p.id, null);
            if (!p.hit) ctx.skyTraffic?.markHit(p);
          }
        } catch {
          /* sky */
        }
        if (b) {
          b.setLinvel(_v, true);
          b.setAngvel({ x: (Math.random() - 0.5) * 2, y: (Math.random() - 0.5) * 1, z: (Math.random() - 0.5) * 2 }, true);
        }
        if (p) p.vel.copy(_v);
        break;
      }
      case 'people': {
        const R = ctx.ragdolls;
        for (const id of this.people) R?.fling?.(id, _v.x * 0.4, _v.y * 0.4 + 6, _v.z * 0.4, 4);
        break;
      }
    }
    this.clear();
    sys.stats.throws++;
    h.strike('hook', Math.atan2(_w.x, _w.z));
    h.cameraOverride(null);
    sys.emit('throw', this.grip, kind === 'ship' ? 2 : 1);
    sys.shake(0.4);
    const kmh = Math.round(_v.length() * 3.6);
    sys.last = `threw ${what} at ${kmh} km/h`;
    return `atlas: threw ${what} at ${kmh} km/h`;
  }

  /** `hero atlas throw <words>`: resolve a place / target, throw there. */
  throwAt(words: string[]): string {
    if (!this.holding) return 'error: holding nothing (hero atlas grab …)';
    const h = this.sys.hero();
    let t: THREE.Vector3 | null = null;
    if (words.length && h?.lookWords) {
      const name = h.lookWords(words, _w);
      if (name) t = _p.copy(_w);
    }
    return this.throwNow(t);
  }

  /** Let go where it is (R, shrink, wrestling). */
  drop(): void {
    if (!this.holding) return;
    const ctx = this.ctx;
    try {
      if (this.kind === 'ship' && this.ship?.active) this.ship.release({ x: this.gripVel.x, y: this.gripVel.y, z: this.gripVel.z }, ZERO);
      if (this.kind === 'plane' && this.plane) {
        ctx.skyTraffic?.control(this.plane.id, null);
        if (!this.plane.hit) ctx.skyTraffic?.markHit(this.plane);
      }
    } catch (err) {
      reportError('[heroAtlas] drop failed', err);
    }
    this.clear();
  }

  private clear(): void {
    const h = this.sys.hero();
    if (h) {
      h.ctl.state.grabbing = false;
      if (this.kind === 'ship' || this.kind === 'plane') h.pose(null);
    }
    this.kind = '';
    this.what = '';
    this.ship = null;
    this.plane = null;
    this.carBody = -1;
    this.planeBody = -1;
    this.people.length = 0;
  }

  shift(dx: number, dz: number): void {
    this.grip.x -= dx;
    this.grip.z -= dz;
    this.gripPrev.x -= dx;
    this.gripPrev.z -= dz;
  }

  dispose(): void {
    this.drop();
  }
}

function clamp(x: number, a: number, b: number): number {
  return x < a ? a : x > b ? b : x;
}
