import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { BlastTier } from '../../fx/blast/types';
import type { GameContext } from '../../game/contracts';
import { SKY_LABEL, SKY_SPEED, type SkyPlane } from '../../missiles/AirTraffic';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import type { PlaneTypeId } from '../../plane/types';
import { boom, quality, scorch } from './effects';
import { clamp, groundAt, rr, waterAt } from './place';
import { len2 } from '../../core/math';

/**
 * F06 · the falling plane, flown through P04's sky-traffic API (`ctx.skyTraffic`). A flight of the real sky (any tier:
 * `pin` promotes a far one) — or, when none is placed well, an airliner `adopt`ed at a staged pose just out of view —
 * loses an engine and is flown by `control(id, fly)` along a cubic Hermite curve from its pose to the crash point:
 * the dive arrives EXACTLY there at a known time (the ticker, the director's anticipation shot and the combos use it).
 * On the way the story plays: engine fire, the engine tears off, a second engine catches, the crew fights it (wobble,
 * rudder, slip toward the dead engine), gear + flaps + flickering landing lights for a last-second field landing.
 * HANDOFF s before the ground, `markHit` hands it to physics with its full momentum (breakup does the crash), and
 * when it is down: a huge blast, a river of burning fuel down the skid, scorch, crater (D04), the fuel tanks going
 * one after another. Curves are kept in ABSOLUTE x/z (floating-origin safe). One manager per game: `fallingPlanes(ctx)`.
 */

const DEG = Math.PI / 180;
/** Seconds before the ground the dive hands the plane to physics (it hits with its full momentum). */
const HANDOFF = 0.22;
/** Crash size per type (fires, blasts, crater). */
const CRASH: Partial<Record<PlaneTypeId, number>> = { prop: 0.45, bizjet: 0.7, airliner: 1, jumbo: 1.4, viper: 0.75, hammerhead: 0.8, wraith: 0.75 };
/** Pick preference per type (lower = better: the big ones make the shot). */
const PREF: Partial<Record<PlaneTypeId, number>> = { airliner: -0.3, jumbo: -0.35, bizjet: 0, prop: 0.2, viper: 0.5, hammerhead: 0.5, wraith: 0.5 };
/** Fictional airline codes for staged flights. */
const CODES = ['GC', 'HX', 'ZP', 'LV', 'QK', 'CR', 'SN'];
export const PLANE_TYPES = Object.keys(SKY_SPEED) as PlaneTypeId[];

export interface DiveRequest {
  /** LOCAL ground point it hits. */
  target: THREE.Vector3;
  /** Unit XZ: it must arrive along this direction (near: across your road), null = free. */
  cross?: THREE.Vector3 | null;
  /** Sky-plane ids already taken (skyfall). */
  exclude?: Set<number>;
  /** Only this type (variant word); a staged plane of it when no flight fits. */
  type?: PlaneTypeId | null;
  /** 'auto' = the best-placed flight, else a staged one · 'staged' = always staged · 'flight' = flights only. */
  mode?: 'auto' | 'staged' | 'flight';
  /** Chaos level (staged type: jumbos from Mayhem). */
  level: number;
}

export interface DiveResult {
  id: number;
  plane: SkyPlane;
  /** Seconds (game time) until it hits. */
  eta: number;
  /** "Flight GC 482 to Port Halcyon", "Airliner"… */
  callsign: string;
  staged: boolean;
}

interface Dive {
  id: number;
  p: SkyPlane;
  type: PlaneTypeId;
  callsign: string;
  staged: boolean;
  /** Hermite curve: ABSOLUTE x/z (y absolute anyway), start / end velocity, duration (s). */
  p0: THREE.Vector3;
  v0: THREE.Vector3;
  p1: THREE.Vector3;
  v1: THREE.Vector3;
  T: number;
  /** Dive clock (fixed steps). */
  t: number;
  /** 0 diving (we fly it) · 1 falling (physics: after the handoff or a hit) · 2 down. */
  phase: 0 | 1 | 2;
  fallT: number;
  engine: string;
  engine2: string;
  /** +1: the dead engine is on the left wing (+X), −1 right. */
  side: number;
  wobF: number;
  wobPh: number;
  /** Visual roll (Euler z, rad), rate-limited: no snap when we take it over. */
  roll: number;
  torn: boolean;
  fire2: boolean;
  buzzed: boolean;
  shedT: number;
  lightT: number;
  groundT: number;
  /** Horizontal unit travel direction at the end (skid, fire river). */
  skid: THREE.Vector3;
  big: number;
  ctrl: SkyCtrl;
}

interface Post {
  t: number;
  /** ABSOLUTE x/z. */
  x: number;
  z: number;
  tier: BlastTier;
  vx: number;
  vz: number;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _u = new THREE.Vector3();
const _c = new THREE.Vector3();
/** Rapier getter target (no new object per frame). */
const _tr = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const ZERO = { x: 0, y: 0, z: 0 };

const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

/** Cubic Hermite at s ∈ [0, 1] over d.T s: which 0 = position (ABSOLUTE), 1 = velocity, 2 = acceleration. */
function herm(d: { p0: THREE.Vector3; v0: THREE.Vector3; p1: THREE.Vector3; v1: THREE.Vector3; T: number }, s: number, out: THREE.Vector3, which: 0 | 1 | 2): THREE.Vector3 {
  const T = d.T, s2 = s * s, s3 = s2 * s;
  let a: number, b: number, c: number, e: number;
  if (which === 0) {
    a = 2 * s3 - 3 * s2 + 1;
    b = (s3 - 2 * s2 + s) * T;
    c = -2 * s3 + 3 * s2;
    e = (s3 - s2) * T;
  } else if (which === 1) {
    a = (6 * s2 - 6 * s) / T;
    b = 3 * s2 - 4 * s + 1;
    c = -a;
    e = 3 * s2 - 2 * s;
  } else {
    a = (12 * s - 6) / (T * T);
    b = (6 * s - 4) / T;
    c = -a;
    e = (6 * s - 2) / T;
  }
  return out.set(
    a * d.p0.x + b * d.v0.x + c * d.p1.x + e * d.v1.x,
    a * d.p0.y + b * d.v0.y + c * d.p1.y + e * d.v1.y,
    a * d.p0.z + b * d.v0.z + c * d.p1.z + e * d.v1.z,
  );
}

function arcLen(d: Parameters<typeof herm>[0]): number {
  let L = 0;
  herm(d, 0, _a, 0);
  for (let i = 1; i <= 24; i++) {
    herm(d, i / 24, _c, 0);
    L += _c.distanceTo(_a);
    _a.copy(_c);
  }
  return L;
}

function pickType(level: number): PlaneTypeId {
  const r = Math.random();
  if (level >= 3 && r < 0.4) return 'jumbo';
  return r > 0.86 ? 'bizjet' : 'airliner';
}

/** A curve scratch (candidate checks before anything is pinned). */
const scratch = { p0: new THREE.Vector3(), v0: new THREE.Vector3(), p1: new THREE.Vector3(), v1: new THREE.Vector3(), T: 10 };

export class FallingPlanes {
  private dives: Dive[] = [];
  private posts: Post[] = [];
  readonly stats = { started: 0, staged: 0, crashed: 0 };

  constructor(private ctx: GameContext) {}

  get active(): number {
    return this.dives.length;
  }

  // ─────────────────────────────── start ───────────────────────────────
  /** Bring a plane down on `req.target`. null = no sky traffic system / nothing could fly it there. */
  dive(req: DiveRequest): DiveResult | null {
    const { ctx } = this;
    const S = ctx.skyTraffic;
    if (!S) return null;
    let plane: SkyPlane | null = null;
    let staged = false;
    if (req.mode !== 'staged') {
      for (const id of this.candidates(req)) {
        const p = S.pin(id, 150);
        if (p && !p.hit && !p.gone && p.tracked.body) {
          plane = p;
          break;
        }
      }
      if (!plane && req.mode === 'flight') return null;
    }
    if (!plane) {
      plane = this.stage(req);
      staged = true;
    }
    if (!plane) return null;
    const d = this.begin(plane, req, staged);
    if (!d) {
      if (staged) S.remove(plane.id);
      return null;
    }
    if (!S.control(plane.id, d.ctrl)) {
      if (staged) S.remove(plane.id);
      return null;
    }
    this.dives.push(d);
    this.stats.started++;
    if (staged) this.stats.staged++;
    this.ignite(d);
    return { id: d.id, plane, eta: d.T, callsign: d.callsign, staged };
  }

  /**
   * Flights (any tier) that can make a good dive onto the target, best first (max 3, ground clearance checked):
   * high enough, 6–24 s out, heading roughly toward it (or along `cross`), big types and planes in view preferred.
   */
  private candidates(req: DiveRequest): number[] {
    const { ctx } = this;
    const list = ctx.missiles?.sky;
    if (!list?.length) return [];
    const off = ctx.origin.offset;
    const tg = req.target;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_u);
    _u.y = 0;
    if (_u.lengthSq() < 1e-6) _u.set(0, 0, 1);
    _u.normalize();
    const want = req.cross ? Math.atan2(req.cross.x, req.cross.z) : 0;
    const found: { id: number; s: number; x: number; y: number; z: number; yaw: number; v: number }[] = [];
    for (const f of list) {
      if (f.hit || req.exclude?.has(f.id)) continue;
      if (f.phase && f.phase !== 'cruise') continue;
      if (req.type && f.type !== req.type) continue;
      const x = f.ax - off.x, z = f.az - off.z;
      const dx = tg.x - x, dz = tg.z - z;
      const D = len2(dx, dz);
      const h = f.alt - tg.y;
      if (h < 250 || D > 6000 || D < 150) continue;
      const yaw = Math.PI - f.heading * DEG;
      const brg = Math.atan2(dx, dz);
      let err: number;
      if (req.cross) {
        err = Math.abs(wrap(yaw - want));
        if (err > 0.6 || Math.abs(wrap(brg - want)) > 0.6) continue;
      } else {
        err = Math.abs(wrap(yaw - brg));
        if (err > 1.75) continue;
      }
      const v = Math.max(40, f.speed);
      const T = (len2(D, h) * (1 + 0.25 * err)) / (v * 1.15);
      if (T < 6 || T > 24) continue;
      let s = Math.abs(T - 12) / 8 + err * 0.8 + (PREF[f.type] ?? 0.3) + (f.real ? -0.1 : 0);
      // in view right now: it catches fire where you are looking
      const ex = x - cam.position.x, ez = z - cam.position.z, ed = len2(ex, ez);
      if (ed > 1 && ed < 4500 && (ex * _u.x + ez * _u.z) / ed > 0.64) s -= 0.4;
      if (s < 1.8) found.push({ id: f.id, s, x, y: f.alt, z, yaw, v });
    }
    found.sort((a, b) => a.s - b.s);
    const out: number[] = [];
    for (const c of found) {
      if (out.length >= 3) break;
      _v.set(Math.sin(c.yaw) * c.v, 0, Math.cos(c.yaw) * c.v);
      this.curve(scratch, _p.set(c.x, c.y, c.z), _v, req);
      if (this.clear(scratch)) out.push(c.id);
    }
    return out;
  }

  /**
   * The staged plane (no flight placed well, `staged`, or `near`): an airliner adopted into the sky just out of view —
   * across your road (near), else diagonally across the view from behind one side — in level flight, ~10 s out.
   */
  private stage(req: DiveRequest): SkyPlane | null {
    const { ctx } = this;
    const S = ctx.skyTraffic;
    if (!S) return null;
    const type: PlaneTypeId = req.type ?? pickType(req.level);
    const v0 = SKY_SPEED[type] ?? 150;
    const tg = req.target;
    if (req.cross) _u.set(req.cross.x, 0, req.cross.z).normalize();
    else {
      ctx.engine.camera.getWorldDirection(_u);
      _u.y = 0;
      if (_u.lengthSq() < 1e-6) _u.set(0, 0, 1);
      _u.normalize();
      const a = (Math.random() < 0.5 ? -1 : 1) * rr(50, 70) * DEG;
      const ca = Math.cos(a), sa = Math.sin(a);
      _u.set(_u.x * ca + _u.z * sa, 0, -_u.x * sa + _u.z * ca);
    }
    const Ts = req.cross ? 8 : 10;
    const chord = (v0 * 1.15 * Ts) / 1.04;
    const al = (req.cross ? 14 : 16) * DEG;
    const D = chord * Math.cos(al);
    _p.set(tg.x - _u.x * D, 0, tg.z - _u.z * D);
    _p.y = Math.max(tg.y + chord * Math.sin(al), groundAt(ctx, _p.x, _p.z) + 160);
    _e.set(0, Math.atan2(_u.x, _u.z), 0);
    _q.setFromEuler(_e);
    _v.set(_u.x * v0, 0, _u.z * v0);
    let id: number;
    try {
      id = S.adopt({ type, pos: _p, quat: _q, vel: _v });
    } catch (err) {
      reportError('[chaos] skyTraffic.adopt failed', err);
      return null;
    }
    const p = S.byId(id);
    if (!p || p.gone) return null;
    p.name = `${SKY_LABEL[type] ?? 'Airliner'} · Flight ${CODES[Math.floor(Math.random() * CODES.length)]} ${100 + Math.floor(Math.random() * 880)}`;
    return p;
  }

  /** Fill the curve of `d`: start pose (LOCAL pos, velocity) → the target, arriving in a ≥ 25° dive. */
  private curve(d: Parameters<typeof herm>[0], pos: THREE.Vector3, vel: THREE.Vector3, req: DiveRequest): void {
    const off = this.ctx.origin.offset;
    d.p0.set(pos.x + off.x, pos.y, pos.z + off.z);
    d.v0.copy(vel);
    d.p1.set(req.target.x + off.x, req.target.y + 1.5, req.target.z + off.z);
    const dx = d.p1.x - d.p0.x, dz = d.p1.z - d.p0.z;
    const D = len2(dx, dz), h = d.p0.y - d.p1.y;
    let yaw: number;
    if (req.cross) yaw = Math.atan2(req.cross.x, req.cross.z);
    else {
      // a circular arc arrives as far past the chord as it left it: the smoothest turn onto the field
      const brg = Math.atan2(dx, dz);
      yaw = brg + clamp(wrap(brg - Math.atan2(vel.x, vel.z)), -0.6, 0.6);
    }
    const gam = clamp(Math.max(25 * DEG, Math.atan2(h, D) + 10 * DEG), 25 * DEG, 62 * DEG);
    const sp0 = Math.max(30, vel.length());
    const sp1 = clamp(sp0 * 1.3, 75, 320);
    d.v1.set(Math.sin(yaw) * Math.cos(gam) * sp1, -Math.sin(gam) * sp1, Math.cos(yaw) * Math.cos(gam) * sp1);
    // duration = arc length / mean speed (the arc depends on T: three passes)
    const vbar = (sp0 + sp1) * 0.5;
    d.T = clamp(len2(D, h) / vbar, 3, 40);
    for (let i = 0; i < 3; i++) d.T = clamp(arcLen(d) / vbar, 3, 40);
  }

  /** The curve stays above the ground until the end (a ridge in the way → try another flight). */
  private clear(d: Parameters<typeof herm>[0]): boolean {
    const off = this.ctx.origin.offset;
    for (let i = 1; i <= 9; i++) {
      const s = i / 10;
      herm(d, s, _c, 0);
      if (_c.y < groundAt(this.ctx, _c.x - off.x, _c.z - off.z) + 6 + 30 * (1 - s)) return false;
    }
    return true;
  }

  private begin(p: SkyPlane, req: DiveRequest, staged: boolean): Dive | null {
    const { ctx } = this;
    const b = p.tracked.body;
    if (!b) return null;
    let tr: { x: number; y: number; z: number };
    try {
      tr = b.translation();
    } catch {
      return null;
    }
    const vel = _v.copy(p.vel);
    if (vel.lengthSq() < 900) vel.set(Math.sin(p.yaw) * p.speed, 0, Math.cos(p.yaw) * p.speed);
    const parts = p.visual.partByName;
    const engines = ['engine1', 'engine2', 'engine3', 'engine4'].filter((n) => parts[n]?.object.parent === p.visual.root);
    const engine = engines.length ? engines[Math.floor(Math.random() * engines.length)] : '';
    const side = engine ? (parts[engine].com.x >= 0 ? 1 : -1) : Math.random() < 0.5 ? 1 : -1;
    // the second engine to catch: the other one on the same wing if there is one, else any other
    const others = engines.filter((n) => n !== engine);
    const same = others.filter((n) => (parts[n].com.x >= 0 ? 1 : -1) === side);
    const engine2 = (same.length ? same : others)[0] ?? '';
    let callsign = p.name.split(' · ')[0] || 'An airliner';
    if (staged) callsign = p.name.split(' · ')[1] ?? callsign;
    else {
      const info = ctx.skyTraffic?.info(p.id);
      if (info?.flightNo) callsign = `Flight ${info.flightNo}${info.dest ? ` to ${info.dest}` : ''}`;
    }
    const d: Dive = {
      id: p.id, p, type: p.type, callsign, staged,
      p0: new THREE.Vector3(), v0: new THREE.Vector3(), p1: new THREE.Vector3(), v1: new THREE.Vector3(), T: 10, t: 0,
      phase: 0, fallT: 0, engine, engine2, side, wobF: rr(1.6, 2.6), wobPh: rr(0, 6.28), roll: Number.isFinite(p.bank) ? p.bank : 0,
      torn: false, fire2: false, buzzed: false, shedT: 0.3, lightT: 0, groundT: 0.2,
      skid: new THREE.Vector3(0, 0, 1), big: CRASH[p.type] ?? 1,
      ctrl: (pl, body, dt) => this.fly(d, pl, body, dt),
    };
    this.curve(d, _p.set(tr.x, tr.y, tr.z), vel, req);
    d.skid.set(d.v1.x, 0, d.v1.z).normalize();
    return d;
  }

  /** The first failure: engine fire (P04's per-part damage: fire + smoke trail + the engine's own blast). */
  private ignite(d: Dive): void {
    const { ctx } = this;
    const S = ctx.skyTraffic;
    const hp = partHp();
    try {
      if (d.engine) S?.damage(d.id, d.engine, hp * 1.1);
      else S?.damage(d.id, 'fuselageRear', hp * 1.1);
    } catch (err) {
      reportError('[chaos] skyTraffic.damage failed', err);
    }
    try {
      d.p.visual.setLights({ nav: true, strobe: true, beacon: true, landing: false });
    } catch {
      /* disposed */
    }
    // the scream of the dive (the meteor roar bed), louder the closer the field
    const cam = ctx.engine.camera.position;
    const dist = len2(d.p1.x - ctx.origin.offset.x - cam.x, d.p1.z - ctx.origin.offset.z - cam.z);
    if (dist < 2600) {
      ctx.events.emit('meteors.sfx', { kind: 'roar', position: d.p.pos.clone(), seconds: Math.max(1, d.T), gain: clamp(1.1 - dist / 1600, 0.25, 0.85), big: 0.35 * d.big, radius: 10 });
    }
  }

  // ─────────────────────────────── flying (fixed step, skyTraffic.control) ───────────────────────────────
  private fly(d: Dive, p: SkyPlane, b: RAPIER.RigidBody, dt: number): void {
    const { ctx } = this;
    d.t += dt;
    if (d.t >= d.T - HANDOFF) {
      this.handoff(d);
      return;
    }
    const off = ctx.origin.offset;
    // where it must be after this step: the body's velocity takes it exactly there
    herm(d, Math.min(1, (d.t + dt) / d.T), _p, 0);
    const tr = b.translation(_tr);
    _v.set((_p.x - off.x - tr.x) / dt, (_p.y - tr.y) / dt, (_p.z - off.z - tr.z) / dt);
    if (_v.lengthSq() > 640000) _v.setLength(800);
    b.setLinvel(_v, true);
    b.setAngvel(ZERO, true);
    // attitude: nose along the curve, coordinated bank from its lateral pull, the crippled wobble on top
    const s = Math.min(1, d.t / d.T);
    herm(d, s, _c, 1);
    herm(d, s, _a, 2);
    const sp = _c.length() || 1;
    const yaw = Math.atan2(_c.x, _c.z);
    const pitch = Math.asin(clamp(_c.y / sp, -1, 1));
    // the plane's left (+X at yaw 0) = (cos yaw, 0, −sin yaw); bank into the pull: left wing down = negative roll
    const aLeft = _a.x * Math.cos(yaw) - _a.z * Math.sin(yaw);
    const coord = Math.atan2(aLeft, 9.81 + Math.max(-5, _a.y));
    const fight = Math.sin(d.t * d.wobF + d.wobPh);
    const wob = fight * (0.06 + 0.22 * s) + Math.sin(d.t * d.wobF * 2.3) * 0.05 * s;
    const want = -(coord + d.side * (0.1 + 0.2 * s)) + wob;
    d.roll += clamp(want - d.roll, -1.4 * dt, 1.4 * dt);
    // slip: the good engine yaws the nose toward the dead one; the nose drops a little below the path near the end
    _e.set(-pitch + 0.05 * s, yaw + d.side * 0.07, d.roll);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    p.vel.copy(_v);
    p.yaw = yaw;
    p.speed = sp;
    // the crew fights it: ailerons against the wobble, full rudder against the dead engine, pulling; then gear + flaps
    const gear = clamp((s - 0.78) / 0.1, 0, 1);
    try {
      p.visual.setControls({ aileron: clamp(fight * 0.9, -1, 1), elevator: clamp(0.3 + 0.6 * s, -1, 1), rudder: -d.side * 0.8, flaps: gear, gear });
      d.lightT -= dt;
      if (s > 0.7 && d.lightT <= 0) {
        // the landing lights come on for the field, flickering on a dying bus
        d.lightT = rr(0.06, 0.16);
        p.visual.setLights({ nav: true, strobe: true, beacon: Math.random() < 0.8, landing: Math.random() < 0.75 });
      }
    } catch {
      /* disposed */
    }
    // a ridge in the way: physics takes it from there
    d.groundT -= dt;
    if (d.groundT <= 0) {
      d.groundT = 0.2;
      if (tr.y < groundAt(ctx, tr.x, tr.z) + 6) this.handoff(d);
    }
  }

  /** Physics takes the crash: it keeps its velocity, gravity on, a little spin (skyTraffic.markHit). */
  private handoff(d: Dive): void {
    if (d.phase !== 0) return;
    d.phase = 1;
    d.fallT = 0;
    const p = d.p;
    if (p.vel.x * p.vel.x + p.vel.z * p.vel.z > 1) d.skid.set(p.vel.x, 0, p.vel.z).normalize();
    try {
      this.ctx.skyTraffic?.markHit(p);
    } catch (err) {
      reportError('[chaos] skyTraffic.markHit failed', err);
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    if (!this.dives.length && !this.posts.length) return;
    const { ctx } = this;
    const cam = ctx.engine.camera.position;
    for (let i = this.dives.length - 1; i >= 0; i--) {
      const d = this.dives[i];
      const p = d.p;
      if (p.gone) {
        this.dives.splice(i, 1);
        continue;
      }
      if (d.phase === 0) {
        if (p.hit) {
          // somebody else got it first (a bolt, a missile, a mid-air split): it falls from here
          d.phase = 1;
          d.fallT = 0;
          if (p.vel.x * p.vel.x + p.vel.z * p.vel.z > 1) d.skid.set(p.vel.x, 0, p.vel.z).normalize();
        } else {
          const s = d.t / d.T;
          if (!d.torn && s > 0.45) {
            d.torn = true;
            this.tearOff(d);
          }
          if (!d.fire2 && s > 0.66) {
            d.fire2 = true;
            if (d.engine2) this.hurt(d, d.engine2, 1.1);
          }
          d.shedT -= dt;
          if (d.shedT <= 0) {
            d.shedT = rr(0.3, 0.55);
            this.shed(d);
          }
          if (!d.buzzed && p.pos.distanceToSquared(cam) < 240 * 240) {
            // it roars right over you
            d.buzzed = true;
            ctx.cameraRig.shake(0.5, 0.9);
            ctx.events.emit('vibrate', { pattern: [50, 30, 90] });
          }
        }
      }
      if (d.phase === 1) {
        d.fallT += dt;
        const g = groundAt(ctx, p.pos.x, p.pos.z);
        if (p.down || p.pos.y < g + 5 || d.fallT > 40) {
          d.phase = 2;
          this.dives.splice(i, 1);
          this.crash(d, p.pos);
        }
      }
    }
    // the fuel tanks, one after another down the skid
    const off = ctx.origin.offset;
    for (let i = this.posts.length - 1; i >= 0; i--) {
      const q = this.posts[i];
      q.t -= dt;
      if (q.t > 0) continue;
      this.posts.splice(i, 1);
      const x = q.x - off.x, z = q.z - off.z;
      const w = waterAt(ctx, x, z);
      _c.set(x, w ?? groundAt(ctx, x, z), z);
      boom(ctx, _c, q.tier, 'chaos.plane', { velocity: new THREE.Vector3(q.vx, 6, q.vz) });
      if (w === null) ctx.fx.fuelFire?.({ position: _c.clone(), size: q.tier === 'medium' ? 3.5 : 2.4, duration: rr(18, 32), onWater: false });
    }
  }

  /** More P04 per-part damage (energy = CONFIG.missiles.skyPartHp units). */
  private hurt(d: Dive, part: string, hpMul: number): void {
    try {
      this.ctx.skyTraffic?.damage(d.id, part, partHp() * hpMul);
    } catch (err) {
      reportError('[chaos] skyTraffic.damage failed', err);
    }
  }

  /** Halfway down the burning engine tears off (its third failure): it tumbles away on its own, still burning. */
  private tearOff(d: Dive): void {
    if (!d.engine) return;
    const p = d.p;
    const info = p.visual.partByName[d.engine];
    this.hurt(d, d.engine, 2.05);
    if (info) {
      info.object.getWorldPosition(_c);
      this.ctx.fx.explosionEx?.({ position: _c.clone(), velocity: p.vel.clone(), radius: Math.max(3, p.visual.dims.span * 0.08), kind: 'secondary', light: true });
      this.ctx.events.emit('planeExplosion', { position: _c.clone(), velocity: p.vel.clone(), radius: Math.max(3, p.visual.dims.span * 0.08), kind: 'secondary' });
    }
  }

  /** Panels and sparks shed from the burning side. */
  private shed(d: Dive): void {
    const { ctx } = this;
    const p = d.p;
    const vis = p.visual;
    const info = (d.engine && vis.partByName[d.engine]?.object.parent === vis.root ? vis.partByName[d.engine] : null) ?? vis.partByName[d.side > 0 ? 'wingL1' : 'wingR1'] ?? vis.partByName.fuselageCenter;
    if (!info) return;
    info.object.getWorldPosition(_c);
    ctx.fx.debrisBurst?.({ position: _c, velocity: p.vel, count: Math.max(1, Math.round(3 * quality(ctx))), size: clamp(vis.dims.span * 0.012, 0.25, 0.9), kind: 'panel' });
  }

  // ─────────────────────────────── down ───────────────────────────────
  /** It is down at `pos` (LOCAL): huge blast, burning fuel down the skid, scorch, crater, the tanks going one by one. */
  private crash(d: Dive, pos: THREE.Vector3): void {
    const { ctx } = this;
    this.stats.crashed++;
    const k = d.big;
    const sk = d.skid;
    const x = pos.x, z = pos.z;
    const w0 = waterAt(ctx, x, z);
    const g = w0 ?? groundAt(ctx, x, z);
    // the blast where it went in (a building face, a roof), the fuel on the ground below
    const at = _c.set(x, pos.y - g < 80 ? Math.max(g, pos.y - 2) : g, z);
    boom(ctx, at, k >= 0.9 ? 'huge' : 'medium', 'chaos.plane', { velocity: new THREE.Vector3(sk.x * 30 * k, 10, sk.z * 30 * k) });
    at.y = g;
    const n = Math.max(2, Math.round((3 + 3 * k) * quality(ctx)));
    const fire = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const dd = 8 + i * (14 + 6 * k) + rr(-4, 4);
      const px = x + sk.x * dd + rr(-5, 5), pz = z + sk.z * dd + rr(-5, 5);
      const wy = waterAt(ctx, px, pz);
      fire.set(px, wy ?? groundAt(ctx, px, pz), pz);
      ctx.fx.fuelFire?.({ position: fire.clone(), size: Math.max(1.5, (4.6 - i * 0.45) * (0.6 + 0.4 * k)), duration: rr(22, 45), onWater: wy !== null });
      if (wy === null) scorch(ctx, fire, Math.max(5, (14 - i) * (0.6 + 0.4 * k)), 120);
    }
    if (w0 === null) {
      const cr = (ctx as unknown as { craters?: { add?(o: { position: THREE.Vector3; radius: number; kind?: string; rim?: number; fire?: boolean; depth?: number; source?: string }): number } }).craters;
      try {
        cr?.add?.({ position: at.clone(), radius: 5 + 5 * k, depth: 1.5 + k, kind: 'crater', rim: 1 + k, fire: true, source: 'chaos.plane' });
      } catch (err) {
        reportError('[chaos] craters.add failed', err);
      }
    }
    ctx.fx.smoke(at, 3);
    ctx.features.traffic?.panic(at, 160);
    // the tanks: a medium blast 40 m down the skid, a small one further on
    const off = ctx.origin.offset;
    const vx = sk.x * 12, vz = sk.z * 12;
    this.posts.push({ t: 0.45, x: x + sk.x * 40 * k + off.x, z: z + sk.z * 40 * k + off.z, tier: 'medium', vx, vz });
    this.posts.push({ t: 1.1, x: x + sk.x * 75 * k + rr(-12, 12) + off.x, z: z + sk.z * 75 * k + rr(-12, 12) + off.z, tier: 'small', vx, vz });
  }

  // ─────────────────────────────── control ───────────────────────────────
  /** `chaos stop`: the crew recovers it (it flies on, limping); falling ones still fall. */
  cancel(id: number): void {
    const i = this.dives.findIndex((d) => d.id === id);
    if (i < 0) return;
    const d = this.dives[i];
    if (d.phase === 0) {
      this.dives.splice(i, 1);
      try {
        this.ctx.skyTraffic?.control(d.id, null);
      } catch {
        /* gone */
      }
    }
  }

  /** gca state: what is coming down, and when. */
  status(): { id: number; type: string; name: string; phase: string; eta: number; staged: boolean }[] {
    return this.dives.map((d) => ({ id: d.id, type: d.type, name: d.callsign, phase: d.phase === 0 ? 'diving' : 'falling', eta: +Math.max(0, d.T - d.t).toFixed(1), staged: d.staged }));
  }

  dispose(): void {
    for (const d of this.dives) {
      if (d.phase !== 0) continue;
      try {
        this.ctx.skyTraffic?.control(d.id, null);
      } catch {
        /* gone */
      }
    }
    this.dives.length = 0;
    this.posts.length = 0;
  }
}

/** P04's per-part HP (energy per failure), read at use time. */
const partHp = (): number => CONFIG.missiles.skyPartHp || 75;

const managers = new WeakMap<GameContext, FallingPlanes>();

/** The game's falling-plane manager (the chaos director updates it every frame). */
export function fallingPlanes(ctx: GameContext): FallingPlanes {
  let m = managers.get(ctx);
  if (!m) managers.set(ctx, (m = new FallingPlanes(ctx)));
  return m;
}
