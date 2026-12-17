import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { VX } from './config';

/** NpcSystem bits (T8-owned, duck-typed: the feature works without them). */
interface NpcPeople {
  peopleNear?(x: number, z: number, r: number, max: number, out: Float64Array): number;
  personFeet?(ref: number, out: THREE.Vector3): number;
  personYaw?(ref: number): number;
  personRemove?(ref: number): void;
  scare?(pos: THREE.Vector3, radius: number): void;
}

export const K_FREE = 0, K_BODY = 1, K_PERSON = 2, K_PLANE = 3;
const MAXS = 96;
const CAND = 48;
const COOL = 96;

// ball-query scratch (module level: the visitor is a plain function, no closure per call)
let qN = 0, qWakeN = 0, qTopN = 0, qCx = 0, qCz = 0, qR2 = 0;
const qH = new Float64Array(CAND);
const qG = new Uint32Array(CAND);
const qWake = new Float64Array(16);
const qTop = new Float64Array(16);
const _bt = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _ct = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
function qVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (!b) return true;
  const t = col.translation(_ct);
  const dx = t.x - qCx, dz = t.z - qCz;
  if (dx * dx + dz * dz > qR2) return true;
  if (b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < qN; i++) if (qH[i] === h) return true;
    if (qN >= CAND) return qN < CAND;
    qH[qN] = h;
    qG[qN] = (col.collisionGroups() >>> 16) & 0xffff;
    qN++;
  } else if (b.isKinematic()) {
    if (qWakeN < qWake.length) qWake[qWakeN++] = col.handle;
  } else if (qTopN < qTop.length) qTop[qTopN++] = col.handle;
  return true;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _qr = { x: 0, y: 0, z: 0, w: 1 } as RAPIER_T.Rotation;
const _e = new THREE.Euler();
const ZERO = { x: 0, y: 0, z: 0 };
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

/** The orbit frame the vortex hands us every step (LOCAL). */
export interface OrbitFrame {
  /** base (narrow end) point, axis (unit, upright = +Y, Spear = −aim), U / V = perpendicular unit vectors */
  base: THREE.Vector3;
  axis: THREE.Vector3;
  U: THREE.Vector3;
  V: THREE.Vector3;
  r0: number;
  H: number;
  /** +1 / −1: counter-clockwise seen from above */
  spin: number;
  /** 0..1: the top sway (upright) */
  sway: number;
  /** game time (the sway clock, as the shader) */
  time: number;
  /** objects rise (false = the Spear holds them in) */
  rise: boolean;
  /** world velocity of the base (m/s): kinematic bodies inherit it on release */
  vel: THREE.Vector3;
}

/** Funnel radius at a height y (m) along the axis. */
export function radiusAt(r0: number, H: number, y: number): number {
  const u = Math.max(0.0005, Math.min(1, y / H));
  return r0 * (0.35 + 0.65 * Math.pow(u, 0.7));
}

/**
 * T8-N08 · what the wall holds: ONE ball query per 0.1 s (rotating base / 0.35 H / 0.7 H), people every 0.5 s, sky
 * planes every scan. Every captured thing gets an orbit slot (SoA: Float64 handles, Float32 params): angle, radius
 * factor, height, tangential speed, rise, wobble, tumble. Bodies go KINEMATIC on the orbit (setNextKinematic*: no
 * forces fighting the solver), people are C03 ragdolls pinned to their slot (they flail), sky planes are flown by
 * `skyTraffic.control`. The cap spits the highest out tangentially (the fountain); the top does too.
 */
export class Capture {
  readonly kind = new Uint8Array(MAXS);
  readonly h = new Float64Array(MAXS);
  private readonly th = new Float32Array(MAXS);
  private readonly rk = new Float32Array(MAXS);
  private readonly y = new Float32Array(MAXS);
  private readonly rho = new Float32Array(MAXS);
  private readonly vt = new Float32Array(MAXS);
  private readonly rise = new Float32Array(MAXS);
  private readonly ph = new Float32Array(MAXS);
  private readonly spinAx = new Float32Array(MAXS * 3);
  private readonly spinW = new Float32Array(MAXS);
  private readonly spinA = new Float32Array(MAXS);
  private readonly q0 = new Float32Array(MAXS * 4);
  /** this step's target (LOCAL) + last one (planes read the target in their ctrl, releases use the delta) */
  readonly tx = new Float32Array(MAXS * 3);
  private readonly px = new Float32Array(MAXS * 3);
  private readonly mass = new Float32Array(MAXS);
  n = 0;
  private hi = 0;
  /** +1 / −1 (the last frame's spin): plane bank side */
  spinSign = 1;
  private readonly coolH = new Float64Array(COOL).fill(-1);
  private readonly coolT = new Float64Array(COOL);
  private coolI = 0;
  private ball: RAPIER_T.Ball | null = null;
  private scanI = 0;
  private scanT = 0;
  private peopleT = 0;
  private panicT = 0;
  private readonly refs = new Float64Array(16);
  private readonly fly = new Float64Array(7 * 24);
  private time = 0;
  stats = { cars: 0, debris: 0, people: 0, planes: 0, fountain: 0, props: 0 };
  /** what the last capture was (sound: metal / glass / person) */
  lastKind = '';
  private readonly planeCtrl = (p: SkyPlane, body: RAPIER_T.RigidBody, dt: number): void => this.drivePlane(p, body, dt);

  constructor(private ctx: GameContext, private phone: boolean) {}

  cap(): number {
    const q = this.ctx.quality;
    if (this.phone || q?.isMobile) return VX.capPhone;
    const lvl = q?.level ?? 'high';
    return lvl === 'high' ? VX.capHigh : VX.capMedium;
  }

  get count(): number {
    let k = 0;
    for (let i = 0; i < this.hi; i++) if (this.kind[i] !== K_FREE) k++;
    return k;
  }

  countKind(kd: number): number {
    let k = 0;
    for (let i = 0; i < this.hi; i++) if (this.kind[i] === kd) k++;
    return k;
  }

  private cooling(h: number): boolean {
    for (let i = 0; i < COOL; i++) if (this.coolH[i] === h && this.coolT[i] > this.time) return true;
    return false;
  }
  private cool(h: number, s: number): void {
    const i = this.coolI++ % COOL;
    this.coolH[i] = h;
    this.coolT[i] = this.time + s;
  }
  private known(kd: number, h: number): boolean {
    for (let i = 0; i < this.hi; i++) if (this.kind[i] === kd && this.h[i] === h) return true;
    return false;
  }

  private alloc(): number {
    for (let i = 0; i < this.hi; i++) if (this.kind[i] === K_FREE) return i;
    if (this.hi < MAXS) return this.hi++;
    return -1;
  }

  /** The slot's orbit position for its current params (LOCAL) → out. */
  private orbitPos(i: number, f: OrbitFrame, out: THREE.Vector3): THREE.Vector3 {
    const y = this.y[i];
    const u = Math.min(1, Math.max(0, y / f.H));
    const s = Math.sin(this.th[i]) * this.rho[i], c = Math.cos(this.th[i]) * this.rho[i];
    const wob = Math.sin(this.time * 1.3 + this.ph[i]) * 1.4;
    out.copy(f.base).addScaledVector(f.axis, y + wob).addScaledVector(f.U, s).addScaledVector(f.V, c);
    if (f.sway > 0) {
      out.x += Math.sin(f.time * 0.6) * u * u * f.r0 * 0.35 * f.sway;
      out.z += Math.cos(f.time * 0.45) * u * u * f.r0 * 0.3 * f.sway;
    }
    return out;
  }

  // ───────────────────────────── capture ─────────────────────────────
  /** Fixed step: scans (on their clocks), then the orbits. `take` false = no new captures (spin-up start, dust devil). */
  step(dt: number, f: OrbitFrame, take: boolean): void {
    this.time += dt;
    this.spinSign = f.spin;
    if (take) {
      this.scanT -= dt;
      if (this.scanT <= 0) {
        this.scanT = VX.scanS;
        this.scan(f);
      }
      this.peopleT -= dt;
      if (this.peopleT <= 0) {
        this.peopleT = 0.5;
        this.scanPeople(f);
      }
      this.panicT -= dt;
      if (this.panicT <= 0) {
        this.panicT = 1;
        try {
          this.ctx.features.traffic?.panic(f.base, f.r0 * 4);
          (this.ctx.npcs as unknown as NpcPeople).scare?.(f.base, f.r0 * 3);
        } catch {
          /* traffic / npcs */
        }
      }
    }
    this.orbit(dt, f);
  }

  /** Capture what one ball query finds (rotating along the axis: base, 0.35 H, 0.7 H). */
  private scan(f: OrbitFrame): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return;
    const which = this.scanI++ % 3;
    const yq = which === 0 ? f.r0 * 0.6 : which === 1 ? f.H * 0.35 : f.H * 0.7;
    const rq = radiusAt(f.r0, f.H, yq) * VX.reach;
    if (!this.ball) this.ball = new RAPIER.Ball(rq);
    else this.ball.radius = rq;
    _p.copy(f.base).addScaledVector(f.axis, yq);
    _bt.x = _p.x;
    _bt.y = _p.y;
    _bt.z = _p.z;
    qN = qWakeN = qTopN = 0;
    qCx = _p.x;
    qCz = _p.z;
    qR2 = f.axis.y > 0.7 ? rq * rq : 1e12;
    // Z05: settled far bodies are Fixed inside Rapier until a write: thaw what the wall is about to reach
    try {
      ctx.physicsBudget?.thawNear(_p.x, _p.y, _p.z, rq);
    } catch {
      /* budget */
    }
    try {
      world.intersectionsWithShape(_bt, _rot, this.ball, qVisit, undefined, groups(G.ALL, G.PROP | G.PARKED | G.DEBRIS));
    } catch {
      return;
    }
    // traffic wakes into real bodies (the next scan lifts them)
    const traffic = ctx.features.traffic;
    for (let i = 0; i < qWakeN; i++) {
      try {
        traffic?.wake(qWake[i]);
      } catch {
        /* traffic */
      }
    }
    // fixed props snap loose (lamp posts, signs, hydrants)
    if (qTopN && ctx.props.topple) {
      for (let i = 0; i < qTopN; i++) {
        const tag = ctx.physics.tagOf(qTop[i]);
        if (!tag || tag.kind !== 'prop' || tag.id === undefined) continue;
        _v.set(f.spin * f.V.x, 0.4, f.spin * f.V.z);
        try {
          ctx.props.topple(tag.id, _v, 14);
          this.stats.props++;
        } catch {
          /* props */
        }
      }
    }
    // new bodies
    const cap = this.cap();
    for (let j = 0; j < qN; j++) {
      const h = qH[j];
      if (this.known(K_BODY, h) || this.cooling(h)) continue;
      const b = world.getRigidBody(h);
      if (!b || !b.isDynamic()) continue;
      // the player's own things stay out (the car you left, the flown plane)
      if (ctx.vehicle.chassis && ctx.vehicle.chassis.handle === h) continue;
      const tracked = ctx.planes.currentTracked?.body;
      if (tracked && tracked.handle === h) continue;
      const m = b.mass();
      if (!(m > 0) || m > VX.maxMass) continue;
      if (this.count >= cap && !this.spitTop(f)) break;
      this.addBody(b, f, m, qG[j]);
    }
    // sky planes that fly too close (inside 2 r, under the top)
    const sky = ctx.skyTraffic;
    if (sky && f.axis.y > 0.7) {
      for (const p of sky.all()) {
        if (p.hit || p.gone || p.ctrl) continue;
        const dy = p.pos.y - f.base.y;
        if (dy < -10 || dy > f.H * 1.1) continue;
        const rr = radiusAt(f.r0, f.H, dy) * 2;
        if (len2(p.pos.x - f.base.x, p.pos.z - f.base.z) > rr) continue;
        if (this.count >= cap && !this.spitTop(f)) break;
        this.addPlane(p, f);
      }
    }
  }

  private addBody(b: RAPIER_T.RigidBody, f: OrbitFrame, m: number, grp: number): void {
    const i = this.alloc();
    if (i < 0) return;
    const t = b.translation(_ct);
    const q = b.rotation(_qr);
    try {
      b.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    } catch {
      return;
    }
    this.kind[i] = K_BODY;
    this.h[i] = b.handle;
    this.mass[i] = m;
    this.initSlot(i, f, t.x, t.y, t.z);
    this.q0[i * 4] = q.x;
    this.q0[i * 4 + 1] = q.y;
    this.q0[i * 4 + 2] = q.z;
    this.q0[i * 4 + 3] = q.w;
    const debris = !!(grp & G.DEBRIS) || m < 400;
    if (debris) this.stats.debris++;
    else this.stats.cars++;
    this.lastKind = debris ? 'debris' : 'metal';
  }

  /** A sky plane joins (the Spear meets it): room is made at the cap. */
  takePlane(p: SkyPlane, f: OrbitFrame): void {
    if (this.known(K_PLANE, p.id)) return;
    if (this.count >= this.cap() && !this.spitTop(f)) return;
    this.addPlane(p, f);
  }

  private addPlane(p: SkyPlane, f: OrbitFrame): void {
    const sky = this.ctx.skyTraffic;
    if (!sky) return;
    const i = this.alloc();
    if (i < 0) return;
    try {
      if (!sky.control(p.id, this.planeCtrl)) return;
      sky.pin(p.id, 120);
    } catch {
      return;
    }
    this.kind[i] = K_PLANE;
    this.h[i] = p.id;
    this.mass[i] = 40000;
    this.initSlot(i, f, p.pos.x, p.pos.y, p.pos.z);
    this.rk[i] = 1.15;
    this.stats.planes++;
    this.lastKind = 'plane';
    this.ctx.events.emit('toast', { text: `🌀 ${p.name || 'a plane'} is pulled into the funnel`, ms: 1800 });
  }

  /** People: walkers become C03 ragdolls pinned to slots (≤ peoplePerHalfS per 0.5 s); flying bodies near join. */
  private scanPeople(f: OrbitFrame): void {
    const ctx = this.ctx;
    const R = ctx.ragdolls;
    if (!R || !R.pin || f.axis.y < 0.7) return;
    const cap = this.cap();
    const npcs = ctx.npcs as unknown as NpcPeople;
    const reach = f.r0 * VX.reach;
    let n = 0;
    try {
      n = npcs.peopleNear?.(f.base.x, f.base.z, reach, Math.min(VX.peoplePerHalfS, this.refs.length), this.refs) ?? 0;
    } catch {
      n = 0;
    }
    for (let k = 0; k < n; k++) {
      if (this.count >= cap && !this.spitTop(f)) return;
      const ref = this.refs[k];
      if (!npcs.personFeet || npcs.personFeet(ref, _p) <= 0) continue;
      const yaw = npcs.personYaw?.(ref) ?? 0;
      npcs.personRemove?.(ref);
      let id = -1;
      try {
        id = R.launch({
          seed: (ref * 7919) | 0,
          from: { x: _p.x, y: _p.y, z: _p.z, yaw, clip: 'flail' },
          velocity: _v.set(0, 7, 0),
          spin: _w.set(rnd(-2, 2), rnd(-2, 2), rnd(-2, 2)),
          conscious: true,
          source: 'hero',
        });
      } catch {
        id = -1;
      }
      if (id < 0) continue;
      this.addPerson(id, f, _p.x, _p.y + 1, _p.z);
    }
    // bodies already flying (blasts, Burst fallout, other powers) within reach
    if (!R.flying) return;
    let m = 0;
    try {
      m = R.flying(this.fly, 24);
    } catch {
      m = 0;
    }
    for (let k = 0; k < m; k++) {
      const o = k * 7;
      const id = this.fly[o];
      if (this.known(K_PERSON, id) || this.cooling(-1 - id)) continue;
      const x = this.fly[o + 1], y = this.fly[o + 2], z = this.fly[o + 3];
      const dy = y - f.base.y;
      if (dy > f.H || dy < -5) continue;
      if (len2(x - f.base.x, z - f.base.z) > radiusAt(f.r0, f.H, dy) * VX.reach) continue;
      if (this.count >= cap && !this.spitTop(f)) return;
      this.addPerson(id, f, x, y, z);
    }
  }

  private addPerson(id: number, f: OrbitFrame, x: number, y: number, z: number): void {
    const i = this.alloc();
    if (i < 0) return;
    this.kind[i] = K_PERSON;
    this.h[i] = id;
    this.mass[i] = 75;
    this.initSlot(i, f, x, y, z);
    this.stats.people++;
    this.lastKind = 'person';
  }

  /** Orbit params from where the thing is now (continuous: it spirals in from its spot). */
  private initSlot(i: number, f: OrbitFrame, x: number, y: number, z: number): void {
    _p.set(x - f.base.x, y - f.base.y, z - f.base.z);
    const ya = Math.max(0.5, Math.min(f.H * 0.9, _p.dot(f.axis)));
    const s = _p.dot(f.U), c = _p.dot(f.V);
    this.th[i] = Math.atan2(s, c);
    this.rho[i] = Math.max(1, len2(s, c));
    this.y[i] = ya;
    this.rk[i] = rnd(0.8, 1.15);
    this.ph[i] = Math.random() * 6.28;
    this.rise[i] = rnd(VX.riseMin, VX.riseMax);
    this.vt[i] = rnd(VX.vtMin, VX.vtMax);
    _ax.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).normalize();
    this.spinAx[i * 3] = _ax.x;
    this.spinAx[i * 3 + 1] = _ax.y;
    this.spinAx[i * 3 + 2] = _ax.z;
    this.spinW[i] = rnd(0.6, 2.6);
    this.spinA[i] = 0;
    this.q0[i * 4] = 0;
    this.q0[i * 4 + 1] = 0;
    this.q0[i * 4 + 2] = 0;
    this.q0[i * 4 + 3] = 1;
    this.tx[i * 3] = this.px[i * 3] = x;
    this.tx[i * 3 + 1] = this.px[i * 3 + 1] = y;
    this.tx[i * 3 + 2] = this.px[i * 3 + 2] = z;
  }

  // ───────────────────────────── orbits ─────────────────────────────
  private orbit(dt: number, f: OrbitFrame): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const R = ctx.ragdolls;
    for (let i = 0; i < this.hi; i++) {
      const kd = this.kind[i];
      if (kd === K_FREE) continue;
      const y = this.y[i];
      const u = y / f.H;
      // faster near the bottom
      const vt = this.vt[i] * (1.15 - 0.35 * Math.min(1, u));
      const target = radiusAt(f.r0, f.H, y) * this.rk[i];
      this.rho[i] += (target - this.rho[i]) * (1 - Math.exp(-dt * 1.6));
      this.th[i] += (vt / Math.max(2, this.rho[i])) * dt * f.spin;
      if (f.rise) this.y[i] = y + this.rise[i] * dt * (kd === K_PLANE ? 0.4 : 1);
      // out of the top: the fountain
      if (f.rise && this.y[i] > f.H * 0.96) {
        this.fountain(i, f);
        continue;
      }
      const o = i * 3;
      this.px[o] = this.tx[o];
      this.px[o + 1] = this.tx[o + 1];
      this.px[o + 2] = this.tx[o + 2];
      this.orbitPos(i, f, _p);
      this.tx[o] = _p.x;
      this.tx[o + 1] = _p.y;
      this.tx[o + 2] = _p.z;
      if (kd === K_BODY) {
        const b = world?.getRigidBody(this.h[i]) ?? null;
        if (!b) {
          this.kind[i] = K_FREE;
          continue;
        }
        this.spinA[i] += this.spinW[i] * dt;
        _ax.set(this.spinAx[o], this.spinAx[o + 1], this.spinAx[o + 2]);
        _q.setFromAxisAngle(_ax, this.spinA[i]);
        _q2.set(this.q0[i * 4], this.q0[i * 4 + 1], this.q0[i * 4 + 2], this.q0[i * 4 + 3]);
        _q.multiply(_q2);
        _t.x = _p.x;
        _t.y = _p.y;
        _t.z = _p.z;
        _r.x = _q.x;
        _r.y = _q.y;
        _r.z = _q.z;
        _r.w = _q.w;
        try {
          // the Z05 budget may have put it to sleep: a sleeping kinematic body would hang in the air
          if (b.isSleeping()) b.wakeUp();
          b.setNextKinematicTranslation(_t);
          b.setNextKinematicRotation(_r);
        } catch {
          this.kind[i] = K_FREE;
        }
      } else if (kd === K_PERSON) {
        if (!R?.pin || !R.pin(this.h[i], _p.x, _p.y, _p.z, 7, 90)) this.kind[i] = K_FREE;
      }
      // planes: their ctrl (AirTraffic's step) reads tx
    }
  }

  /** skyTraffic ctrl: fly the plane to its slot (velocity), nose along the orbit, banked hard inward. */
  private drivePlane(p: SkyPlane, body: RAPIER_T.RigidBody, dt: number): void {
    let i = -1;
    for (let k = 0; k < this.hi; k++) if (this.kind[k] === K_PLANE && this.h[k] === p.id) i = k;
    if (i < 0) return;
    const o = i * 3;
    const t = body.translation(_ct);
    _v.set((this.tx[o] - t.x) / dt, (this.tx[o + 1] - t.y) / dt, (this.tx[o + 2] - t.z) / dt);
    const L = _v.length();
    if (L > 260) _v.multiplyScalar(260 / L);
    body.setLinvel(_v, true);
    // heading along the motion, bank 60° into the turn
    _w.set(this.tx[o] - this.px[o], this.tx[o + 1] - this.px[o + 1], this.tx[o + 2] - this.px[o + 2]);
    if (_w.lengthSq() > 1e-4) {
      const yaw = Math.atan2(_w.x, _w.z);
      const pitch = Math.atan2(_w.y, len2(_w.x, _w.z));
      _q.setFromEuler(_e.set(-pitch, yaw, -1.05 * this.spinSign, 'YXZ'));
      _r.x = _q.x;
      _r.y = _q.y;
      _r.z = _q.z;
      _r.w = _q.w;
      body.setRotation(_r, true);
      body.setAngvel(ZERO, true);
      p.yaw = yaw;
    }
    p.pos.set(t.x, t.y, t.z);
    p.vel.copy(_v);
    p.speed = _v.length();
  }

  // ───────────────────────────── releases ─────────────────────────────
  /** The slot's current orbit velocity (m/s, LOCAL) → out. */
  orbitVel(i: number, dt: number, out: THREE.Vector3): THREE.Vector3 {
    const o = i * 3;
    const k = 1 / Math.max(1e-3, dt);
    return out.set((this.tx[o] - this.px[o]) * k, (this.tx[o + 1] - this.px[o + 1]) * k, (this.tx[o + 2] - this.px[o + 2]) * k);
  }

  /** Let slot i go with this velocity (bodies dynamic, people flung, planes handed back hit). */
  release(i: number, vx: number, vy: number, vz: number, spin: number): void {
    const kd = this.kind[i];
    if (kd === K_FREE) return;
    this.kind[i] = K_FREE;
    const ctx = this.ctx;
    const h = this.h[i];
    _t.x = vx;
    _t.y = vy;
    _t.z = vz;
    try {
      if (kd === K_BODY) {
        const b = ctx.physics.world?.getRigidBody(h);
        if (b) {
          b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
          b.setLinvel(_t, true);
          _w.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).multiplyScalar(spin);
          b.setAngvel(_w, true);
        }
        this.cool(h, 2.5);
      } else if (kd === K_PERSON) {
        const R = ctx.ragdolls;
        if (R?.fling) {
          // fling ADDS: take its current velocity out roughly (the pin drove it along the orbit)
          const o = i * 3;
          R.fling(h, vx - (this.tx[o] - this.px[o]) * 60, vy - (this.tx[o + 1] - this.px[o + 1]) * 60, vz - (this.tx[o + 2] - this.px[o + 2]) * 60, spin * 2);
        }
        this.cool(-1 - h, 2.5);
      } else if (kd === K_PLANE) {
        const sky = ctx.skyTraffic;
        const p = sky?.byId(h) ?? null;
        sky?.control(h, null);
        if (p) {
          if (!p.hit) sky?.markHit(p);
          for (const ch of p.collHandles) {
            const b = ctx.physics.world?.getCollider(ch)?.parent();
            if (b) {
              b.setLinvel(_t, true);
              b.setAngvel(_w.set(rnd(-0.6, 0.6), rnd(-0.4, 0.4), rnd(-0.8, 0.8)), true);
              break;
            }
          }
          p.vel.set(vx, vy, vz);
        }
      }
    } catch {
      /* gone */
    }
  }

  /** Out of the top (or to make room): tangentially, a little up. */
  private fountain(i: number, f: OrbitFrame): void {
    const o = i * 3;
    this.orbitPos(i, f, _p);
    _v.set(_p.x - f.base.x, 0, _p.z - f.base.z);
    const d = _v.length() || 1;
    // tangent of a counter-clockwise (spin +1) orbit seen from above: up × radial
    const tx = (-_v.z / d) * -f.spin, tz = (_v.x / d) * -f.spin;
    const sp = VX.fountainV;
    this.tx[o] = _p.x;
    this.tx[o + 1] = _p.y;
    this.tx[o + 2] = _p.z;
    this.release(i, tx * sp + (_v.x / d) * 8 + f.vel.x, VX.fountainUp, tz * sp + (_v.z / d) * 8 + f.vel.z, 2);
    this.stats.fountain++;
  }

  /** Room for one more: spit out the highest one. False = nothing to spit. */
  private spitTop(f: OrbitFrame): boolean {
    let best = -1, by = -1;
    for (let i = 0; i < this.hi; i++) if (this.kind[i] !== K_FREE && this.y[i] > by) {
      by = this.y[i];
      best = i;
    }
    if (best < 0) return false;
    this.fountain(best, f);
    return true;
  }

  /** Burst: radial 55–90 m/s + up 10–25 (+ a bit of the spin). */
  burst(f: OrbitFrame, k: number): number {
    let n = 0;
    for (let i = 0; i < this.hi; i++) {
      if (this.kind[i] === K_FREE) continue;
      const o = i * 3;
      _v.set(this.tx[o] - f.base.x, 0, this.tx[o + 2] - f.base.z);
      const d = _v.length() || 1;
      const out = rnd(VX.burstOutMin, VX.burstOutMax) * k;
      const tx = (-_v.z / d) * -f.spin, tz = (_v.x / d) * -f.spin;
      this.release(i, (_v.x / d) * out + tx * out * 0.3, rnd(VX.burstUpMin, VX.burstUpMax) * k, (_v.z / d) * out + tz * out * 0.3, 3);
      n++;
    }
    return n;
  }

  /** Drop: their orbit velocity × dropK (they fall round the hero). */
  drop(f: OrbitFrame, dt: number): number {
    let n = 0;
    for (let i = 0; i < this.hi; i++) {
      if (this.kind[i] === K_FREE) continue;
      this.orbitVel(i, dt, _v);
      if (_v.lengthSq() > 200 * 200) _v.set(0, 0, 0);
      _v.multiplyScalar(VX.dropK);
      this.release(i, _v.x + f.vel.x * 0.5, _v.y, _v.z + f.vel.z * 0.5, 1);
      n++;
    }
    void f;
    return n;
  }

  /** Spear end: everything thrown on along dir (m/s) + a radial spray. */
  throwAlong(f: OrbitFrame, dir: THREE.Vector3, speed: number): number {
    let n = 0;
    for (let i = 0; i < this.hi; i++) {
      if (this.kind[i] === K_FREE) continue;
      const o = i * 3;
      _v.set(this.tx[o] - f.base.x, this.tx[o + 1] - f.base.y, this.tx[o + 2] - f.base.z);
      _v.addScaledVector(dir, -_v.dot(dir));
      const d = _v.length() || 1;
      const k = rnd(0.6, 1.1);
      this.release(i, dir.x * speed * k + (_v.x / d) * 25, dir.y * speed * k + (_v.y / d) * 25 + 8, dir.z * speed * k + (_v.z / d) * 25, 3);
      n++;
    }
    return n;
  }

  /** Everything still held let go where it is (R, Become away, cleanup). */
  clear(): void {
    for (let i = 0; i < this.hi; i++) if (this.kind[i] !== K_FREE) this.release(i, 0, 0, 0, 0.5);
    this.hi = 0;
  }

  /** Floating origin: targets are LOCAL. */
  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.hi; i++) {
      this.tx[i * 3] -= dx;
      this.tx[i * 3 + 2] -= dz;
      this.px[i * 3] -= dx;
      this.px[i * 3 + 2] -= dz;
    }
  }

  /** The heaviest load ratio 0..1 for the funnel shader. */
  load(): number {
    return Math.min(1, this.count / Math.max(1, this.cap()));
  }

  dispose(): void {
    this.clear();
    this.ball = null;
  }
}
