import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { RagdollRayHit } from '../ragdolls/types';
import { UFO } from './config';

/**
 * Y04 · the tractor beam's grip. Rapier bodies inside the cone (cars (traffic wakes up), your car, parked cars, debris,
 * props) rise toward the emitter with a gentle spin and a pull toward the axis; people (C03 ragdolls, knocked by the beam)
 * and animals (C05) ride the same field at 10 Hz. At the emitter: traffic cars and people vanish (abducted, counted for
 * the finale), cows are held inside the hull (they fall out when it dies), anything else (your car, props) is spat out.
 * Leave the cone (or the beam moves on) and you drop. LOCAL coordinates; the beam axis is re-set every step.
 */

const CAP_MAX = 12;
const CAND = 24;
const K_DEBRIS = 0, K_CAR = 1, K_PLAYER = 2, K_TRAFFIC = 3;

// scan visitor state (module scope: no closure per call)
let qN = 0, qWakeN = 0;
const qH = new Float64Array(CAND);
const qWake = new Float64Array(16);
const _bt = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;
function qVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (!b) return true;
  if (b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < qN; i++) if (qH[i] === h) return true;
    if (qN < CAND) qH[qN++] = h;
  } else if (b.isKinematic() && qWakeN < qWake.length) qWake[qWakeN++] = col.handle;
  return true;
}

const _q = new THREE.Vector3();
const _v = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _bv = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector3;
const _hit: RagdollRayHit = { id: -1, point: new THREE.Vector3(), normal: new THREE.Vector3(), distance: 0, owner: null };

export interface AbductCounts {
  cars: number;
  cows: number;
  people: number;
}

export class TractorLift {
  readonly h = new Float64Array(CAP_MAX).fill(-1);
  private readonly kind = new Uint8Array(CAP_MAX);
  n = 0;
  readonly abducted: AbductCounts = { cars: 0, cows: 0, people: 0 };
  /** Lifted people / animals in the last field pass (state). */
  floating = 0;
  private scanT = 0;
  private fieldT = 0;
  private shockT = 0;
  private ball: RAPIER_T.Ball | null = null;
  private ballR = 0;
  // the beam this step (LOCAL): emitter E, ground spot S, unit axis A (S → E), length L
  on = false;
  private ex = 0; private ey = 0; private ez = 0;
  private sx = 0; private sy = 0; private sz = 0;
  private axx = 0; private axy = 1; private axz = 0;
  private L = 1;
  /** Dome axis + hold height for the cows kept inside (LOCAL), dome radius. */
  private hx = 0; private hy = 0; private hz = 0; private hr = 50;
  private fieldMode: 'beam' | 'hold' = 'beam';
  private pendN = 0;
  private readonly pend = new Float32Array(18);
  private readonly fieldFn = (x: number, y: number, z: number, vx: number, vy: number, vz: number, out: THREE.Vector3): boolean =>
    this.field(x, y, z, vx, vy, vz, out);
  /** Player car spat out / escaped (one-shot flags for toasts). */
  spat = false;
  /** The mothership split: the cows kept inside fall out. */
  holdOff = false;
  escaped = false;
  onAbduct: ((kind: 'car' | 'cow' | 'person', x: number, y: number, z: number) => void) | null = null;

  constructor(private readonly ctx: GameContext) {}

  cap(): number {
    const q = this.ctx.quality;
    return Math.min(CAP_MAX, q.level === 'low' || q.isMobile ? UFO.beam.capLow : UFO.beam.cap);
  }

  /** Set the beam for this step (LOCAL), and the hold zone inside the hull. */
  setBeam(on: boolean, ex: number, ey: number, ez: number, sx: number, sy: number, sz: number, hx: number, hy: number, hz: number, hr: number): void {
    this.on = on;
    this.ex = ex; this.ey = ey; this.ez = ez;
    this.sx = sx; this.sy = sy; this.sz = sz;
    this.hx = hx; this.hy = hy; this.hz = hz; this.hr = hr;
    const dx = ex - sx, dy = ey - sy, dz = ez - sz;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    this.L = L;
    this.axx = dx / L; this.axy = dy / L; this.axz = dz / L;
  }

  /** Floating origin: the cached LOCAL beam (core shifted the bodies already). */
  shift(dx: number, dz: number): void {
    this.ex -= dx; this.ez -= dz;
    this.sx -= dx; this.sz -= dz;
    this.hx -= dx; this.hz -= dz;
  }

  /** Cone radius at distance s from the ground spot. */
  private radiusAt(s: number): number {
    const t = Math.max(0, Math.min(1, s / this.L));
    return UFO.beam.radius + (UFO.beam.top - UFO.beam.radius) * t;
  }

  /** Release every body (they fall). */
  releaseAll(): void {
    this.h.fill(-1);
    this.n = 0;
  }

  /** Fixed step: scan, lift, abduct. */
  fixedUpdate(dt: number): void {
    const ctx = this.ctx;
    if (!this.on) {
      if (this.n) this.releaseAll();
    } else {
      this.scanT -= dt;
      if (this.scanT <= 0) {
        this.scanT = 0.25;
        this.scan();
      }
      this.liftBodies(dt);
      this.shockT -= dt;
      if (this.shockT <= 0) {
        this.shockT = 1;
        _q.set(this.sx, this.sy, this.sz);
        try {
          ctx.npcs.shock?.(_q, UFO.beam.radius * 0.7);
          ctx.features.traffic?.panic(_q, 90);
        } catch (err) {
          reportError('[ufo] beam shock failed', err);
        }
      }
    }
    // people + animals (10 Hz): the beam, and the cows kept in the hull
    this.fieldT -= dt;
    if (this.fieldT <= 0) {
      this.fieldT = 0.1;
      this.floating = 0;
      try {
        if (this.on) {
          this.fieldMode = 'beam';
          this.pendN = 0;
          const R = UFO.beam.radius * 1.3;
          const mx = (this.sx + this.ex) / 2, mz = (this.sz + this.ez) / 2;
          const span = R + 0.5 * Math.sqrt((this.ex - this.sx) ** 2 + (this.ez - this.sz) ** 2);
          this.floating += ctx.ragdolls?.vortex?.(mx, mz, span, this.fieldFn) ?? 0;
          this.floating += ctx.features.animals?.vortex?.(mx, mz, span, this.fieldFn) ?? 0;
          this.flushPeople();
        }
        if (!this.holdOff && this.hr > 0) {
          this.fieldMode = 'hold';
          ctx.features.animals?.vortex?.(this.hx, this.hz, this.hr, this.fieldFn);
        }
      } catch (err) {
        reportError('[ufo] beam field failed', err);
      }
    }
  }

  private scan(): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const R = Math.max(8, Math.round(UFO.beam.radius * 1.15));
    if (!this.ball || this.ballR !== R) {
      this.ball = new RAPIER.Ball(R);
      this.ballR = R;
    }
    qN = qWakeN = 0;
    const filter = groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.DEBRIS);
    try {
      // the street spot + two points up the axis (things already rising)
      for (let k = 0; k < 3; k++) {
        const s = k === 0 ? R * 0.6 : Math.max(0, Math.min(k === 1 ? 30 : 0.45 * this.L, this.L - 20));
        _q.set(this.sx + this.axx * s, this.sy + this.axy * s, this.sz + this.axz * s);
        world.intersectionsWithShape(_q, _rot, this.ball, qVisit, undefined, filter);
      }
    } catch {
      return;
    }
    const traffic = ctx.features.traffic;
    for (let i = 0; i < qWakeN; i++) traffic?.wake(qWake[i]);
    // compact the list (gone bodies)
    let n = 0;
    for (let i = 0; i < this.n; i++) {
      const b = world.getRigidBody(this.h[i]);
      if (!b || !b.isDynamic()) continue;
      this.h[n] = this.h[i];
      this.kind[n] = this.kind[i];
      n++;
    }
    const cap = this.cap();
    const chassis = ctx.vehicle.chassis;
    const plane = ctx.planes.currentTracked?.body;
    for (let j = 0; j < qN && n < cap; j++) {
      const h = qH[j];
      let known = false;
      for (let i = 0; i < n; i++) if (this.h[i] === h) known = true;
      if (known) continue;
      const b = world.getRigidBody(h);
      if (!b || (plane && plane.handle === h)) continue;
      const m = b.mass();
      if (!(m > 0) || m > 60000) continue;
      // inside the cone?
      const t = b.translation(_bt);
      if (!this.inCone(t.x, t.y, t.z, 1.15)) continue;
      let kind = m > 700 ? K_CAR : K_DEBRIS;
      if (chassis && chassis.handle === h) kind = K_PLAYER;
      else if (b.numColliders() > 0) {
        const tag = ctx.physics.tagOf(b.collider(0).handle);
        const data = tag?.data as { traffic?: number } | undefined;
        if (data && data.traffic !== undefined) kind = K_TRAFFIC;
      }
      this.h[n] = h;
      this.kind[n] = kind;
      n++;
    }
    for (let i = n; i < CAP_MAX; i++) this.h[i] = -1;
    this.n = n;
  }

  /** Axis distance s (from the spot) and radial offset of a point → is it inside the cone (× slack)? */
  private sOf = 0;
  private dX = 0; private dY = 0; private dZ = 0;
  private inCone(x: number, y: number, z: number, slack: number): boolean {
    const px = x - this.sx, py = y - this.sy, pz = z - this.sz;
    const s = px * this.axx + py * this.axy + pz * this.axz;
    this.sOf = s;
    this.dX = px - this.axx * s;
    this.dY = py - this.axy * s;
    this.dZ = pz - this.axz * s;
    if (s < -8 || s > this.L + 10) return false;
    const r = this.radiusAt(s) * slack;
    return this.dX * this.dX + this.dY * this.dY + this.dZ * this.dZ < r * r;
  }

  /** Desired velocity at the current (sOf, d) → _v. */
  private desired(): void {
    const B = UFO.beam;
    const h = this.sOf;
    const k = Math.max(0, Math.min(1, (h - 30) / 90));
    const up = B.lift + (B.liftHigh - B.lift) * k * k * (3 - 2 * k);
    // up the axis + pull to the axis + swirl round it (axis × d)
    const sw = B.spin;
    _v.set(
      this.axx * up - this.dX * B.pull + (this.axy * this.dZ - this.axz * this.dY) * sw,
      this.axy * up - this.dY * B.pull + (this.axz * this.dX - this.axx * this.dZ) * sw,
      this.axz * up - this.dZ * B.pull + (this.axx * this.dY - this.axy * this.dX) * sw,
    );
  }

  private liftBodies(dt: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const g = -world.gravity.y;
    const turbo = ctx.input.state.turbo;
    for (let i = 0; i < this.n; i++) {
      const hd = this.h[i];
      if (hd < 0) continue;
      const b = world.getRigidBody(hd);
      if (!b || !b.isDynamic()) {
        this.h[i] = -1;
        continue;
      }
      const t = b.translation(_bt);
      if (!this.inCone(t.x, t.y, t.z, 1.6)) {
        if (this.kind[i] === K_PLAYER) this.escaped = true;
        this.h[i] = -1;
        continue;
      }
      if (this.sOf > this.L - 10) {
        this.abductBody(b, this.kind[i], t.x, t.y, t.z);
        this.h[i] = -1;
        continue;
      }
      this.desired();
      const v = b.linvel(_bv);
      const m = b.mass();
      let k = 2.2;
      // escape: your car's turbo breaks the grip while you're still low
      if (this.kind[i] === K_PLAYER && turbo && this.sOf < 10) k = 0.25;
      const lift = this.kind[i] !== K_DEBRIS && this.sOf < 3 ? 1.5 : 1;
      _imp.x = (_v.x - v.x) * k * dt * m;
      _imp.y = ((_v.y - v.y) * k * lift + g * (k < 1 ? 0.3 : 1)) * dt * m;
      _imp.z = (_v.z - v.z) * k * dt * m;
      b.applyImpulse(_imp, true);
      const av = b.angvel(_bv);
      if (av.x * av.x + av.y * av.y + av.z * av.z < 1.2) {
        const tk = m * 0.35 * dt * (this.kind[i] === K_DEBRIS ? 0.3 : 1);
        _imp.x = tk * 0.3;
        _imp.y = tk;
        _imp.z = -tk * 0.2;
        b.applyTorqueImpulse(_imp, true);
      }
    }
  }

  private abductBody(b: RAPIER_T.RigidBody, kind: number, x: number, y: number, z: number): void {
    if (kind === K_TRAFFIC) {
      // R04 removes a physical car that falls below −400 m on its next post-step: gone into the hull
      _imp.x = x;
      _imp.y = -1000;
      _imp.z = z;
      b.setTranslation(_imp, false);
      _imp.x = _imp.y = _imp.z = 0;
      b.setLinvel(_imp, false);
      b.setAngvel(_imp, false);
      if (this.abducted.cars + this.abducted.cows + this.abducted.people < UFO.beam.store) this.abducted.cars++;
      this.onAbduct?.('car', x, y, z);
      return;
    }
    // your car, parked cars, props, debris: the hull won't take them: spat out sideways
    const ox = this.dX, oz = this.dZ;
    const l = Math.sqrt(ox * ox + oz * oz) || 1;
    const a = Math.random() * Math.PI * 2;
    const dx = l > 0.5 ? ox / l : Math.cos(a), dz = l > 0.5 ? oz / l : Math.sin(a);
    _imp.x = dx * 22;
    _imp.y = -4;
    _imp.z = dz * 22;
    b.setLinvel(_imp, true);
    _imp.x = 2.5 * (Math.random() - 0.5);
    _imp.y = 2;
    _imp.z = 2.5 * (Math.random() - 0.5);
    b.setAngvel(_imp, true);
    if (kind === K_PLAYER) this.spat = true;
  }

  /** The 10 Hz field for C03 bodies / C05 animals (velocity change → out, false = leave it). */
  private field(x: number, y: number, z: number, vx: number, vy: number, vz: number, out: THREE.Vector3): boolean {
    const g = 9.81 * 0.1;
    if (this.fieldMode === 'hold') {
      // cows inside the hull: kept floating round the dome axis
      if (y < this.hy - 40) return false;
      const dx = x - this.hx, dz = z - this.hz;
      if (dx * dx + dz * dz > this.hr * this.hr) return false;
      out.set((-dx * 0.5 - vx) * 0.6, (this.hy - y) * 0.8 - vy * 0.6 + g, (-dz * 0.5 - vz) * 0.6);
      return true;
    }
    if (!this.inCone(x, y, z, 1.25)) return false;
    // already up in the hold zone: leave it to the hold pass
    if (this.sOf > this.L - 10) {
      if (this.pendN < 6) {
        const i = this.pendN++ * 3;
        this.pend[i] = x;
        this.pend[i + 1] = y;
        this.pend[i + 2] = z;
      }
      // a cow crossing into the hull this tick is counted once
      if (y - vy * 0.1 < this.ey - 10 + 0.01 && vy > 0) this.countCow(x, y, z);
      out.set(-this.dX * 0.5 - vx * 0.5, Math.max(0, 6 - vy) + g, -this.dZ * 0.5 - vz * 0.5);
      return true;
    }
    this.desired();
    const k = 0.32;
    out.set((_v.x - vx) * k, (_v.y - vy) * k + g, (_v.z - vz) * k);
    const still = Math.abs(vx) + Math.abs(vy) + Math.abs(vz) < 0.5;
    if (still) out.y = Math.max(out.y, 4);
    return true;
  }

  private cowT = 0;
  private countCow(x: number, y: number, z: number): void {
    // ragdolls go through the same field: a person is released by flushPeople (counted there); count cows only when
    // no person body is right there
    const rd = this.ctx.ragdolls;
    if (rd && rd.nearest(x, y, z, 2, _hit) >= 0) return;
    const now = performance.now();
    if (now - this.cowT < 80) return;
    this.cowT = now;
    if (this.abducted.cars + this.abducted.cows + this.abducted.people < UFO.beam.store) this.abducted.cows++;
    this.onAbduct?.('cow', x, y, z);
  }

  /** People who reached the emitter vanish (C03 release). */
  private flushPeople(): void {
    const rd = this.ctx.ragdolls;
    if (!rd || !this.pendN) return;
    for (let i = 0; i < this.pendN; i++) {
      const x = this.pend[i * 3], y = this.pend[i * 3 + 1], z = this.pend[i * 3 + 2];
      const id = rd.nearest(x, y, z, 1.5, _hit);
      if (id < 0) continue;
      if (_hit.owner && _hit.owner.kind === 'player') continue;
      rd.release(id);
      if (this.abducted.cars + this.abducted.cows + this.abducted.people < UFO.beam.store) this.abducted.people++;
      this.onAbduct?.('person', x, y, z);
    }
    this.pendN = 0;
  }

  dispose(): void {
    this.releaseAll();
    this.ball = null;
  }
}
