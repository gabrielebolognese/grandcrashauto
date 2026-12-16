import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { skyGround, skySurface } from '../../missiles/ground';
import { CELL, RAMP } from '../../fx/textures';
import { waterWall } from '../../fx/WorldFx';
import type { FxKit } from '../../fx/kit';
import { kitOf } from '../hero-beams/kifx';
import type { IHero } from '../hero/types';
import { HP } from './config';
import { floorOf } from './crash';
import {
  type ShipDims, type ShipHoldLike, type ShipInfoLike, type ShipVisualLike, bodyLive, liftCap, lowestShipY, realShip, shipDims, shipMoves, shipsOf,
} from './shipLink';

/**
 * H05 slice D · KESTREL LIFTS SHIPS (owner T8; the ships are T7's SH01–SH03). E on a ship: T7's `ships.grab(id)` hands
 * the hero its body (nothing else pushes it while held), he plunges under the keel and LIFTS it out of the sea at the
 * type's lift speed (speedboat 30 … tanker 4 m/s) while the water pours off the hull in sheets, then carries it over
 * his head (the keel on his hands; it sways like a tray against his acceleration and swings bow-first into his flight).
 * E / FIRE throws it ballistically where he aims (tanker 60 m/s; aim assist ≤ 3 km), ALT held 1 s SNAPS it in two
 * (`ships.split`, fallback a D01 beam across midships), DOWN slams it into the ground / sea (he lets go 6 m above).
 * A thrown ship stays on his ki strings until it lands (the hero's feature step flies it along its arc: no colliders
 * needed 3 km away); the impact = D01 impact r ≤ 40 + SH03 hole + a water WALL on the sea, a fireball + dust on land
 * (a hard landing breaks long hulls in two), then T7 gets the ship back (`hold.release`) with the momentum it kept.
 * His form caps the mass: base 600 t, Gold 20 kt, Blue / Violet anything. Allocation-free per step / frame.
 */

const OWNER = 'heroPlanes.ship';
const G = 9.81;
const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const XA = new THREE.Vector3(1, 0, 0);
const ZA = new THREE.Vector3(0, 0, 1);
const ZERO = { x: 0, y: 0, z: 0 };

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _l = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/** Yaw (rad about +Y, 0 = bow toward +Z) of a ship orientation. */
function yawOf(q: THREE.Quaternion): number {
  _a.copy(ZA).applyQuaternion(q);
  return Math.atan2(_a.x, _a.z);
}

export function fmtTonnes(t: number): string {
  return t >= 10000 ? `${Math.round(t / 1000)} kt` : t >= 10 ? `${Math.round(t)} t` : `${t.toFixed(1)} t`;
}

/** Drive a held ship's body so its root ends this physics step at pos / q (kinematic or dynamic). */
function driveBody(b: RAPIER_T.RigidBody, kinematic: boolean, pos: THREE.Vector3, q: THREE.Quaternion, vel: THREE.Vector3, dt: number, tmp: { x: number; y: number; z: number }): void {
  if (kinematic) {
    b.setNextKinematicTranslation(pos);
    b.setNextKinematicRotation(q);
    return;
  }
  const t = b.translation(tmp);
  _w.set((pos.x - t.x) / dt, (pos.y - t.y) / dt, (pos.z - t.z) / dt);
  if (_w.lengthSq() > 1500 * 1500) {
    // a blink / teleport: it comes along at once
    b.setTranslation({ x: pos.x - vel.x * dt, y: pos.y - vel.y * dt, z: pos.z - vel.z * dt }, true);
    _w.copy(vel);
  }
  b.setLinvel(_w, true);
  b.setRotation(q, true);
  b.setAngvel(ZERO, true);
}

export type ShipEnd = 'throw' | 'slam' | 'snap' | 'drop' | 'lost';
export type ShipAimKind = 'building' | 'ground' | 'water';

/** A thrown ship: still on his ki until it lands (we fly it along the arc), then T7 gets it back. */
interface Thrown {
  hold: ShipHoldLike | null;
  id: string;
  name: string;
  kinematic: boolean;
  dims: ShipDims | null;
  readonly pos: THREE.Vector3;
  readonly vel: THREE.Vector3;
  readonly q: THREE.Quaternion;
  /** world angular velocity (rad/s) */
  readonly w: THREE.Vector3;
  readonly aim: THREE.Vector3;
  hasAim: boolean;
  aimKind: ShipAimKind;
  t: number;
  source: string;
  /** D01 owner of the ship itself (excluded from its own plough), the plough's next tick (s). */
  self: unknown;
  sweepT: number;
}

/** A free ship / half falling on its own (snapped, dropped): only its splash / dust is ours. */
interface Watched {
  id: string;
  t: number;
  H: number;
}

export class ShipLift {
  active = false;
  hold: ShipHoldLike | null = null;
  id = '';
  name = '';
  type = '';
  /** lift = rising out of the sea (the hero is under the keel, posed by us) · carry = over his head, he flies. */
  phase: 'lift' | 'carry' = 'carry';
  dims: ShipDims | null = null;
  /** Root-space keel point resting on his hands. */
  readonly anchor = new THREE.Vector3();
  /** The root pose / velocity written this step (where the body ends the step). */
  readonly pos = new THREE.Vector3();
  readonly q = new THREE.Quaternion();
  readonly vel = new THREE.Vector3();
  /** ALT held since (s), −1 = not snapping. DOWN held: slam it in. */
  snapT = -1;
  dive = false;
  age = 0;
  /** Water surface under the ship when he took it (NaN = on land). */
  waterY = NaN;
  lastEnd: ShipEnd | '' = '';
  /** The last thrown slot (the throw cam), −1 = none. */
  lastThrown = -1;
  stats = { grabs: 0, lifts: 0, throws: 0, snaps: 0, slams: 0, impacts: 0, tooHeavy: 0 };

  private kinematic = false;
  /** DOWN held: the downward drift speed he drives it down with (m/s). */
  private diveV = 0;
  /** The held ship's own D01 owner (its plough never hits itself) and the plough's next tick (s). */
  private self: unknown = null;
  private sweepT = 0;
  private yaw = 0;
  private tiltX = 0;
  private tiltZ = 0;
  private readonly prevV = new THREE.Vector3();
  private form = 1;
  private readonly rbT = { x: 0, y: 0, z: 0 };
  private readonly rbQ = { x: 0, y: 0, z: 0, w: 1 };
  private readonly rbV = { x: 0, y: 0, z: 0 };
  readonly thrown: Thrown[] = [];
  private readonly watched: Watched[] = [];
  // ── visuals (frame) ──
  /** The ship the waterfall pours from (held, or just thrown), its dims, seconds of pouring left / total. */
  private drainVis: ShipVisualLike | null = null;
  private drainDims: ShipDims | null = null;
  private drainT = 0;
  private drainMax = 1;
  private drainAcc = 0;
  private mistAcc = 0;
  private readonly lastRoot = new THREE.Vector3();
  private readonly rootVel = new THREE.Vector3();
  private lastRootOk = false;
  /** The keel left the sea this step (the frame throws the surface-break splash). */
  private breakPending = false;
  private broke = false;
  /** Snap tearing sparks: real seconds left, and where (LOCAL). */
  private tearT = 0;
  readonly tearAt = new THREE.Vector3();

  constructor(
    private readonly ctx: GameContext,
    private readonly onEnd: (why: ShipEnd, name: string) => void,
    private readonly onImpact: (pos: THREE.Vector3, water: boolean, slot: number) => void,
  ) {
    for (let i = 0; i < 4; i++) {
      this.thrown.push({
        hold: null, id: '', name: '', kinematic: false, dims: null, pos: new THREE.Vector3(), vel: new THREE.Vector3(), q: new THREE.Quaternion(),
        w: new THREE.Vector3(), aim: new THREE.Vector3(), hasAim: false, aimKind: 'ground', t: 0, source: '', self: null, sweepT: 0,
      });
    }
    for (let i = 0; i < 6; i++) this.watched.push({ id: '', t: 0, H: 10 });
  }

  /** Lift speed etc. of the held ship (cheap). */
  private moves() {
    return shipMoves(this.type, this.dims?.massT ?? 1000);
  }

  // ─────────────────────────────── grab ───────────────────────────────
  /** Can his ki lift this ship in his form? '' = yes, else the reason (report text). */
  tooHeavy(hero: IHero, info: ShipInfoLike): string {
    if (!info.visual) return '';
    const d = shipDims(info.visual);
    const cap = liftCap(hero.state.form);
    if (d.massT <= cap) return '';
    const form = hero.state.form || 'base';
    return `error: ${info.name || 'that ship'} weighs ${fmtTonnes(d.massT)}: too heavy in ${form} form (${form === 'base' ? '1 Gold lifts 20 kt, ' : ''}2 Blue / 3 Violet lift any ship)`;
  }

  /** Take ship `info` (a real one: visual + body). Report text. */
  grab(hero: IHero, info: ShipInfoLike): string {
    const ctx = this.ctx;
    const ships = shipsOf(ctx);
    if (!ships) return 'error: no ships in this world yet';
    const vis = info.visual;
    if (!vis || !info.body) return 'error: that ship is still far (fly closer)';
    const heavy = this.tooHeavy(hero, info);
    if (heavy) {
      this.stats.tooHeavy++;
      return heavy;
    }
    // T7's grab hook (v324); a build without it answers here
    if (!ships.grab) return 'error: lifting ships needs the ship physics hook (T7, coming): beam it or puppet a plane into it meanwhile';
    if (this.active) this.drop();
    let hold: ShipHoldLike | null = null;
    try {
      hold = ships.grab(info.id);
    } catch (err) {
      reportError('[heroPlanes] ships.grab failed', err);
    }
    if (!hold || !bodyLive(ctx, hold.body)) return 'error: that ship cannot be lifted right now';
    const d = shipDims(hold.visual);
    const b = hold.body;
    const t = b.translation(this.rbT);
    const r = b.rotation(this.rbQ);
    this.pos.set(t.x, t.y, t.z);
    this.q.set(r.x, r.y, r.z, r.w);
    this.vel.set(0, 0, 0);
    this.yaw = yawOf(this.q);
    this.tiltX = 0;
    this.tiltZ = 0;
    this.kinematic = b.isKinematic();
    this.self = this.ownerOf(b);
    this.sweepT = 0.5;
    // the anchor: under the keel below the centre of mass (shifted a little toward him: he holds where he dived in)
    _l.subVectors(hero.state.position, this.pos).applyQuaternion(_q.copy(this.q).invert());
    this.anchor.set(0, d.y0, Math.min(d.L * 0.12, Math.max(-d.L * 0.12, _l.z)));
    this.hold = hold;
    this.id = hold.id;
    this.name = info.name || hold.visual.spec.name || 'the ship';
    this.type = hold.visual.type;
    this.dims = d;
    this.active = true;
    this.snapT = -1;
    this.dive = false;
    this.age = 0;
    this.lastEnd = '';
    this.form = hero.powerScale();
    this.prevV.copy(hero.state.velocity);
    hero.ignoreShip?.(this.id);
    // in the sea: the lift (he is posed under the keel until it clears the water), else straight to the carry
    const f = floorOf(ctx, this.pos.x, this.pos.z);
    this.waterY = f.water ? f.y : NaN;
    const keel = lowestShipY(d, this.pos, this.q);
    this.broke = false;
    if (f.water && keel < f.y + this.clearance(d)) {
      this.phase = 'lift';
      hero.external?.(OWNER, true);
      this.stats.lifts++;
    } else {
      this.phase = 'carry';
      this.broke = true;
      const mv = this.moves();
      hero.limit?.(OWNER, mv.carry * this.form, mv.turn * Math.sqrt(this.form));
    }
    this.drainVis = hold.visual;
    this.drainDims = d;
    this.drainT = 0;
    this.drainMax = HP.ships.drainS + d.L * HP.ships.drainK;
    this.lastRootOk = false;
    this.stats.grabs++;
    return `✊ ${this.name}: ${fmtTonnes(d.massT)} on your hands${this.phase === 'lift' ? ' · lifting it out of the sea' : ''}`;
  }

  private clearance(d: ShipDims): number {
    return HP.ships.clear + d.L * HP.ships.clearK;
  }

  // ─────────────────────────────── every hero step ───────────────────────────────
  /** After the hero's controller moved him (HeroPower fixedUpdate). */
  step(hero: IHero, dt: number): void {
    const hold = this.hold;
    if (!this.active || !hold) return;
    if (hold.active === false || !bodyLive(this.ctx, hold.body)) {
      // split / sunk / despawned / grabbed by someone else under his hands
      this.drainVis = null;
      this.end('lost', hero);
      return;
    }
    this.age += dt;
    const form = hero.powerScale();
    if (form !== this.form) {
      this.form = form;
      if (this.phase === 'carry') {
        const mv = this.moves();
        hero.limit?.(OWNER, mv.carry * form, mv.turn * Math.sqrt(form));
      }
    }
    if (this.phase === 'lift') this.stepLift(hero, dt);
    else this.stepCarry(hero, dt);
  }

  private stepLift(hero: IHero, dt: number): void {
    const d = this.dims!;
    const mv = this.moves();
    // the strain: it starts slow, then rises at the lift speed
    const k = Math.min(1, this.age / 0.8);
    const vy = mv.lift * Math.sqrt(this.form) * (0.2 + 0.8 * k * k);
    this.vel.set(0, vy, 0);
    this.pos.y += vy * dt;
    // level it out, keep the heading
    _qa.setFromAxisAngle(UP, this.yaw);
    this.q.slerp(_qa, 1 - Math.exp(-1.2 * dt));
    driveBody(this.hold!.body, this.kinematic, this.pos, this.q, this.vel, dt, this.rbT);
    // the hero is under the keel, arms up
    _a.copy(this.anchor).applyQuaternion(this.q).add(this.pos);
    _a.y -= HP.ships.hands;
    hero.setPose?.(_a, this.vel, 0);
    const keel = lowestShipY(d, this.pos, this.q);
    const wy = this.waterY === this.waterY ? this.waterY : floorOf(this.ctx, this.pos.x, this.pos.z).y;
    if (!this.broke && keel > wy - 0.3) {
      this.broke = true;
      this.breakPending = true;
      this.drainT = this.drainMax;
    }
    if (keel > wy + this.clearance(d) || this.age > 30) {
      // free: he flies with it now
      this.phase = 'carry';
      hero.external?.(OWNER, false);
      hero.setPose?.(_a, this.vel, Math.max(0, _a.y - wy));
      hero.limit?.(OWNER, mv.carry * this.form, mv.turn * Math.sqrt(this.form));
      this.prevV.copy(this.vel);
      if (this.drainT <= 0) this.drainT = this.drainMax;
    }
  }

  private stepCarry(hero: IHero, dt: number): void {
    const ctx = this.ctx;
    const d = this.dims!;
    const mv = this.moves();
    const C = HP.ships;
    const s = hero.state;
    const v = s.velocity;
    // ── tray sway: the hull lags his acceleration like a broom balanced on a hand (bow rises when he speeds off,
    // dips when he brakes; the superstructure leans out of his turns) ──
    _a.subVectors(v, this.prevV).multiplyScalar(1 / Math.max(1e-4, dt));
    this.prevV.copy(v);
    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    const aF = _a.x * fx + _a.z * fz;
    const aP = _a.x * fz - _a.z * fx; // toward port (+X of the ship)
    const tx = Math.max(-C.swayMax, Math.min(C.swayMax, -aF * C.sway));
    const tz = Math.max(-C.swayMax, Math.min(C.swayMax, aP * C.sway));
    const kk = 1 - Math.exp(-2.5 * dt);
    this.tiltX += (tx - this.tiltX) * kk;
    this.tiltZ += (tz - this.tiltZ) * kk;
    // he balances it: a slow wobble, bigger on small boats
    const wob = C.wobble * DEG * Math.min(2.5, Math.max(0.4, 60 / d.L));
    const wx = Math.sin(this.age * 1.9) * wob * 0.6;
    const wz = Math.sin(this.age * 1.3 + 1.7) * wob;
    // ── heading: bow (or stern, whichever is nearer) swings into his flight at the turn cap ──
    if (s.speed > 6) {
      let dy = wrap(Math.atan2(v.x, v.z) - this.yaw);
      if (Math.abs(dy) > Math.PI / 2) dy = wrap(dy - Math.PI);
      const max = mv.turn * 0.6 * Math.sqrt(this.form) * DEG * dt * Math.min(1, s.speed / 30);
      this.yaw = wrap(this.yaw + Math.max(-max, Math.min(max, dy)));
    }
    this.q.setFromAxisAngle(UP, this.yaw);
    _qa.setFromAxisAngle(XA, this.tiltX + wx);
    _qb.setFromAxisAngle(ZA, this.tiltZ + wz);
    this.q.multiply(_qa).multiply(_qb);
    // ── the root so the keel anchor sits on his raised hands ──
    _b.copy(this.anchor).applyQuaternion(this.q);
    _c.copy(s.position);
    _c.y += C.hands;
    _c.sub(_b);
    // never through the ground; on the sea it may skim (a third of its height in the water)
    const low = lowestShipY(d, _c, this.q);
    const f = floorOf(ctx, _c.x, _c.z);
    const minLow = f.water ? f.y - d.H * 0.3 : f.y + 0.5;
    if (low < minLow) _c.y += minLow - low;
    this.vel.subVectors(_c, this.pos).multiplyScalar(1 / Math.max(1e-4, dt));
    if (this.vel.lengthSq() > 1500 * 1500) this.vel.copy(v);
    this.pos.copy(_c);
    driveBody(this.hold!.body, this.kinematic, this.pos, this.q, this.vel, dt, this.rbT);
    // a hull dragged through the city: it ploughs (D01 along the keel, 4 Hz)
    this.sweepT -= dt;
    if (this.sweepT <= 0) {
      this.sweepT = 0.25;
      this.plough(this.pos, this.q, d, this.vel, this.self, 'hero.shipCarry');
    }
    // dipping into the sea again: it drinks, then pours again when it comes out
    if (f.water && low < f.y + 0.5) this.drainT = this.drainMax;
    // ── DOWN: he drives it down (a growing downward drift: input would cancel an autopilot) and lets go just above
    // the surface; it keeps the dive ──
    if (this.dive) {
      this.diveV = Math.min(C.diveMax * Math.sqrt(this.form), this.diveV + C.diveAccel * dt);
      hero.drift?.(_w.set(0, -this.diveV, 0));
    } else if (this.diveV > 0) {
      this.diveV = 0;
      hero.drift?.(null);
    }
    const vy = this.vel.y;
    if (this.dive && vy < -8 && low - f.y < C.letGo + -vy * dt * 3) {
      this.slam(hero);
      return;
    }
    // ── ALT held: snap it ──
    if (this.snapT >= 0) {
      this.snapT += dt;
      this.tearAt.copy(this.pos);
      if (this.snapT >= C.snapHold) this.snap(hero);
    }
  }

  // ─────────────────────────────── endings ───────────────────────────────
  /**
   * Throw where he aims: his velocity + aim × the type's throw speed × √form; a target (LOCAL, within the assist
   * range, or any range when `force`) bends the arc onto it. Report text.
   */
  throw(hero: IHero, aim: THREE.Vector3, target: THREE.Vector3 | null, assistK: number, kind: ShipAimKind, force = false): string {
    if (!this.active || !this.hold) return 'error: holding no ship';
    if (this.phase === 'lift') {
      // hurled straight out of the sea: he lets go from under the keel
      this.phase = 'carry';
      hero.external?.(OWNER, false);
      if (this.drainT <= 0) this.drainT = this.drainMax;
    }
    const mv = this.moves();
    const S = mv.throw * Math.sqrt(this.form);
    _v.copy(hero.state.velocity).addScaledVector(aim, S);
    // a little loft: a heave, not a shove
    _v.y += S * 0.12;
    let assisted = false;
    if (target && assistK > 0) {
      const dd = this.pos.distanceTo(target);
      if ((dd < HP.ships.assist || force) && dd > 10) {
        const sp = Math.max(40, _v.length());
        const tt = Math.max(1.2, Math.min(dd / sp, force ? 14 : 9));
        _w.subVectors(target, this.pos).multiplyScalar(1 / tt);
        _w.y += 0.5 * G * tt;
        _v.lerp(_w, Math.min(1, assistK));
        assisted = true;
      }
    }
    const i = this.toThrown(_v, assisted ? target : null, kind, 'hero.shipThrow');
    this.lastThrown = i;
    this.stats.throws++;
    const kmh = Math.round(_v.length() * 3.6);
    const name = this.name;
    this.end('throw', hero);
    return `💥 ${name} thrown at ${kmh} km/h${assisted ? ' (on target)' : ''}`;
  }

  /** DOWN: he lets go just above the surface, it keeps his dive. */
  private slam(hero: IHero): void {
    _v.copy(this.vel);
    _v.y = Math.min(_v.y, -12);
    this.lastThrown = this.toThrown(_v, null, 'ground', 'hero.shipSlam');
    this.stats.slams++;
    const hv = hero.state.velocity;
    hv.x *= 0.5;
    hv.z *= 0.5;
    hv.y = Math.max(hv.y, 25);
    this.end('slam', hero);
  }

  /** ALT held 1 s: tear it in two (SH03 split), else a D01 beam across midships. */
  snap(hero: IHero): void {
    const hold = this.hold;
    const ctx = this.ctx;
    if (!this.active || !hold) return;
    const d = this.dims!;
    this.snapT = -1;
    this.tearAt.copy(this.pos);
    this.tearT = 1.2;
    this.stats.snaps++;
    const ships = shipsOf(ctx);
    let pieces: string[] | null = null;
    if (ships?.split) {
      try {
        pieces = ships.split(hold.id, 0.5);
      } catch (err) {
        reportError('[heroPlanes] ships.split failed', err);
      }
    }
    if (pieces && pieces.length) {
      // T7: the hold ended; the halves fall on their own (we watch them for the splash)
      for (const id of pieces) this.watch(id, d.H);
      this.hold = null;
      this.drainVis = null;
      this.end('snap', hero);
      return;
    }
    // no split (too small a hull, or a build without the hook): the spec's fallback, a D01 'beam' capsule across midships (SH05 splits a hull
    // a beam crosses), and he keeps holding whatever is left
    try {
      _a.set(d.x0 - 3, (d.y0 + d.y1) * 0.5, 0).applyQuaternion(this.q).add(this.pos);
      _b.set(-1, 0, 0).applyQuaternion(this.q);
      ctx.damage?.apply({
        position: _a, dir: _b, length: d.B + 6, radius: Math.max(6, d.H * 0.5), kind: 'beam', impulse: 60, source: 'hero.shipSnap', falloff: 'none',
        damage: 2000 + d.massT * 0.05,
      });
      ships?.damage?.(hold.id, { point: this.tearAt, area: Math.min(60, d.B * 1.2), energy: 1e9 });
    } catch (err) {
      reportError('[heroPlanes] snap beam failed', err);
    }
    this.onEnd('snap', this.name);
  }

  /** Let go (reset, Become, release): the ship falls on its own (T7 gets it back with this velocity). */
  drop(hero?: IHero): void {
    const hold = this.hold;
    if (!this.active || !hold) return;
    this.releaseHold(hold, this.vel, ZERO);
    this.watch(hold.id, this.dims?.H ?? 10);
    this.hold = null;
    this.end('drop', hero);
  }

  private releaseHold(hold: ShipHoldLike, v: { x: number; y: number; z: number }, w: { x: number; y: number; z: number }): void {
    try {
      hold.release({ x: v.x, y: v.y, z: v.z }, { x: w.x, y: w.y, z: w.z });
    } catch (err) {
      reportError('[heroPlanes] ship release failed', err);
    }
  }

  /** Bookkeeping: limits off, the hero's sweeps see the hull again (after a beat), the link's callback. */
  end(why: ShipEnd, hero?: IHero): void {
    if (!this.active) return;
    const h = hero ?? this.ctx.hero ?? null;
    const lifting = this.phase === 'lift';
    this.active = false;
    this.snapT = -1;
    this.dive = false;
    this.lastEnd = why;
    this.hold = null;
    if (h) {
      h.limit?.(OWNER, null);
      if (lifting) h.external?.(OWNER, false);
      if (this.diveV > 0) h.drift?.(null);
    }
    this.diveV = 0;
    this.phase = 'carry';
    this.onEnd(why, this.name);
  }

  /** The ship's own D01 destructible owner (SH01 registers each ship): its plough must not hit itself. */
  private ownerOf(b: RAPIER_T.RigidBody): unknown {
    const D = this.ctx.damage;
    if (!D) return null;
    try {
      const n = b.numColliders();
      for (let i = 0; i < n; i++) {
        const h = D.byCollider(b.collider(i).handle);
        if (h) return h.spec.owner ?? null;
      }
    } catch {
      /* body gone */
    }
    return null;
  }

  /**
   * A hull moving through the world (held low, or thrown): a D01 capsule along its keel line, so buildings, trees,
   * cars and other ships it passes through take the hit (kinematic bodies pass static colliders untouched). Only
   * within 320 m of the ground (above the tallest towers it is pointless) and when it moves.
   */
  private plough(pos: THREE.Vector3, q: THREE.Quaternion, d: ShipDims, vel: THREE.Vector3, self: unknown, source: string): void {
    const ctx = this.ctx;
    const D = ctx.damage;
    if (!D) return;
    const sp = vel.length();
    if (sp < 10) return;
    const low = lowestShipY(d, pos, q);
    if (low - skyGround(ctx, pos.x, pos.z) > 320) return;
    _a.set(0, d.y0 + (d.y1 - d.y0) * 0.35, d.z0).applyQuaternion(q).add(pos);
    _b.copy(ZA).applyQuaternion(q);
    try {
      D.apply({
        position: _a, dir: _b, length: d.L, radius: Math.max(4, d.B * 0.55), kind: 'impact', impulse: Math.min(45, 8 + sp * 0.4),
        source, sourceRef: self ?? undefined, velocity: vel, falloff: 'smooth',
      });
    } catch (err) {
      reportError('[heroPlanes] ship plough failed', err);
    }
  }

  // ─────────────────────────────── thrown ships (feature step: they fly on without the hero) ───────────────────────────────
  private toThrown(vel: THREE.Vector3, aim: THREE.Vector3 | null, kind: ShipAimKind, source: string): number {
    let k = 0;
    for (let i = 0; i < this.thrown.length; i++) {
      if (!this.thrown[i].hold) {
        k = i;
        break;
      }
      if (this.thrown[i].t > this.thrown[k].t) k = i;
    }
    const th = this.thrown[k];
    // a slot still flying: it falls on its own now
    if (th.hold) this.releaseHold(th.hold, th.vel, th.w);
    th.hold = this.hold;
    th.id = this.id;
    th.name = this.name;
    th.kinematic = this.kinematic;
    th.dims = this.dims;
    th.pos.copy(this.pos);
    th.vel.copy(vel);
    th.q.copy(this.q);
    // tumble end over end about its beam (short hulls spin faster), a little yaw
    const L = Math.max(5, this.dims?.L ?? 50);
    const tu = HP.ships.tumble * Math.min(5, Math.sqrt(100 / L)) * (Math.random() < 0.5 ? -1 : 1);
    th.w.set(tu, (Math.random() - 0.5) * tu * 0.4, 0).applyQuaternion(this.q);
    th.hasAim = !!aim;
    if (aim) th.aim.copy(aim);
    th.aimKind = kind;
    th.t = 0;
    th.source = source;
    th.self = this.self;
    th.sweepT = 0.1;
    return k;
  }

  /** Feature fixed step: fly the thrown ships along their arcs, land them (analytic: no colliders needed far away). */
  stepThrown(dt: number): void {
    const ctx = this.ctx;
    for (let i = 0; i < this.thrown.length; i++) {
      const th = this.thrown[i];
      const hold = th.hold;
      if (!hold) continue;
      th.t += dt;
      if (hold.active === false || !bodyLive(ctx, hold.body)) {
        th.hold = null;
        continue;
      }
      th.vel.y -= G * dt;
      th.pos.addScaledVector(th.vel, dt);
      const wl = th.w.length();
      if (wl > 1e-5) {
        _q.setFromAxisAngle(_a.copy(th.w).multiplyScalar(1 / wl), wl * dt);
        th.q.premultiply(_q);
      }
      driveBody(hold.body, th.kinematic, th.pos, th.q, th.vel, dt, this.rbT);
      const d = th.dims;
      if (!d) continue;
      th.sweepT -= dt;
      if (th.sweepT <= 0) {
        th.sweepT = 0.2;
        this.plough(th.pos, th.q, d, th.vel, th.self, th.source);
      }
      let hit = false;
      let building = false;
      if (th.hasAim && th.aimKind === 'building' && th.pos.distanceTo(th.aim) < Math.max(25, d.L * 0.4)) {
        hit = true;
        building = true;
      } else {
        const low = lowestShipY(d, th.pos, th.q);
        if (th.vel.y < 0 && low < skySurface(ctx, th.pos.x, th.pos.z) + 0.5) hit = true;
      }
      if (hit) {
        this.impact(i, building);
        continue;
      }
      if (th.t > HP.ships.maxFlight) {
        this.releaseHold(hold, th.vel, th.w);
        th.hold = null;
      }
    }
    this.stepWatched(dt);
  }

  /** A thrown ship lands: D01 impact, SH03 hole, the water wall / the fireball, then T7 gets it back. */
  private impact(i: number, building: boolean): void {
    const ctx = this.ctx;
    const th = this.thrown[i];
    const hold = th.hold!;
    const d = th.dims!;
    const C = HP.ships;
    const v = th.vel;
    const speed = v.length();
    const massKg = d.massT * 1000;
    const E = 0.5 * massKg * speed * speed;
    const f = floorOf(ctx, th.pos.x, th.pos.z);
    const water = !building && f.water;
    const r = Math.min(C.rMax, Math.max(C.rBase, C.rBase + d.L * C.rK));
    // the contact point: under the hull, on the surface (a building: the aim point)
    const P = _c.copy(building ? th.aim : th.pos);
    if (!building) P.y = f.y;
    try {
      ctx.damage?.apply({
        position: P, radius: r, impulse: speed * Math.sqrt(Math.min(2000, d.massT)), kind: 'impact', source: th.source, velocity: v,
        dir: speed > 1 ? _v.copy(v).multiplyScalar(1 / speed) : undefined, falloff: 'smooth',
      });
    } catch (err) {
      reportError('[heroPlanes] ship impact damage failed', err);
    }
    const ships = shipsOf(ctx);
    try {
      ships?.damage?.(th.id, { point: P, area: Math.min(60, Math.max(0.1, E / 4e6)), energy: E });
    } catch (err) {
      reportError('[heroPlanes] ships.damage failed', err);
    }
    const kit = kitOf(ctx);
    // the hull's long axis on the water (for the wall)
    _a.copy(ZA).applyQuaternion(th.q);
    _a.y = 0;
    const hl = _a.length();
    if (hl > 1e-3) _a.multiplyScalar(1 / hl);
    else _a.set(0, 0, 1);
    if (water) {
      const h = Math.min(150, 12 + (speed * speed) / 55 * Math.min(2, Math.pow(d.L / 100, 0.35)));
      if (kit) {
        _b.set(th.pos.x, f.y, th.pos.z);
        waterWall(kit, _b, _a, d.L * 0.5 * hl, d.B * 0.5, v, h, f.y);
      }
      try {
        _b.copy(_a).multiplyScalar(d.L * 0.45).add(th.pos);
        _b.y = f.y;
        ctx.fx.splash?.({ position: _b, velocity: v, size: Math.max(6, d.B * 0.6) });
        _b.copy(_a).multiplyScalar(-d.L * 0.45).add(th.pos);
        _b.y = f.y;
        ctx.fx.splash?.({ position: _b, velocity: v, size: Math.max(6, d.B * 0.6) });
      } catch {
        /* fx gone */
      }
      // it plunges, then floats up (T7's buoyancy)
      _v.set(v.x * 0.25, Math.max(v.y * 0.3, -14), v.z * 0.25);
    } else {
      // on land / a building: a fireball (bunker fuel; a tanker's cargo is the big one), dust, chunks, the shock ring
      const tier: 'huge' | 'medium' | 'small' = hold.visual.type === 'tanker' || d.L > 150 ? 'huge' : d.L > 30 ? 'medium' : 'small';
      try {
        ctx.fx.blast?.({ position: P, velocity: _v.copy(v).multiplyScalar(0.3), tier, radius: r, damage: false, source: th.source });
      } catch (err) {
        reportError('[heroPlanes] ship impact blast failed', err);
      }
      // the shore: the end that hangs over the water throws a wall
      if (kit) {
        for (let e = -1; e <= 1; e += 2) {
          _b.copy(_a).multiplyScalar(e * d.L * 0.45).add(th.pos);
          const fe = floorOf(ctx, _b.x, _b.z);
          if (!fe.water) continue;
          _b.y = fe.y;
          waterWall(kit, _b, _a, 0, Math.max(6, d.B * 0.7), v, Math.min(90, 10 + speed * 0.8), fe.y);
        }
      }
      // a hard landing breaks a long hull in two
      if (speed > C.splitSpeed && d.L > C.splitMinL && ships?.split) {
        try {
          const pieces = ships.split(th.id, 0.5);
          if (pieces?.length) {
            for (const id of pieces) this.watch(id, d.H);
            th.hold = null;
          }
        } catch (err) {
          reportError('[heroPlanes] ships.split failed', err);
        }
      }
      // it skids a little and stops (T7's beaching / wreck)
      _v.set(v.x * 0.2, 0, v.z * 0.2);
    }
    if (th.hold) {
      _w.copy(th.w).multiplyScalar(0.3);
      this.releaseHold(hold, _v, _w);
    }
    th.hold = null;
    this.stats.impacts++;
    if (this.drainVis === hold.visual) this.drainT = 0;
    this.onImpact(P, water, i);
  }

  // ─────────────────────────────── free ships we only watch (snapped halves, drops) ───────────────────────────────
  private watch(id: string, H: number): void {
    let k = 0;
    for (let i = 0; i < this.watched.length; i++) {
      if (!this.watched[i].id) {
        k = i;
        break;
      }
      if (this.watched[i].t > this.watched[k].t) k = i;
    }
    const w = this.watched[k];
    w.id = id;
    w.t = 0;
    w.H = Math.max(2, H);
  }

  private stepWatched(dt: number): void {
    const ctx = this.ctx;
    for (const w of this.watched) {
      if (!w.id) continue;
      w.t += dt;
      const info = w.t > 20 ? null : realShip(ctx, w.id);
      if (!info || !info.body) {
        w.id = '';
        continue;
      }
      const t = info.body.translation(this.rbT);
      const lv = info.body.linvel(this.rbV);
      if (lv.y > -8) continue;
      _a.set(t.x, t.y, t.z);
      const f = floorOf(ctx, _a.x, _a.z);
      if (_a.y - w.H * 0.5 > f.y + 1) continue;
      // it lands: a wall on the sea, dust and the shock on land (T7's physics does the rest)
      w.id = '';
      _v.set(lv.x, lv.y, lv.z);
      const kit = kitOf(ctx);
      const vis = info.visual;
      const d = vis ? shipDims(vis) : null;
      if (f.water) {
        if (kit && d) {
          _b.copy(ZA).applyQuaternion(vis!.root.quaternion);
          _b.y = 0;
          const hl = _b.length();
          if (hl > 1e-3) _b.multiplyScalar(1 / hl);
          else _b.set(0, 0, 1);
          _a.y = f.y;
          waterWall(kit, _a, _b, d.L * 0.25 * hl, d.B * 0.5, _v, Math.min(110, 10 + (lv.y * lv.y) / 50), f.y);
        }
      } else {
        try {
          _a.y = f.y;
          ctx.fx.blast?.({ position: _a, velocity: _v.multiplyScalar(0.2), tier: 'medium', radius: d ? Math.min(30, 6 + d.L * 0.08) : 15, damage: true, source: 'hero.shipHalf' });
        } catch {
          /* fx gone */
        }
      }
      this.onImpact(_a, f.water, -1);
    }
  }

  // ─────────────────────────────── visuals (every frame) ───────────────────────────────
  /** The rendered keel point on his hands (LOCAL) → out; false = not holding. */
  gripPoint(out: THREE.Vector3): boolean {
    const hold = this.hold;
    if (!this.active || !hold) return false;
    const root = hold.visual.root;
    out.copy(this.anchor).applyQuaternion(root.quaternion).add(root.position);
    return true;
  }

  /** Every frame while the world simulates: the waterfall off the hull, the surface break, the snap's tearing. */
  frame(dt: number, realDt: number): void {
    const kit = kitOf(this.ctx);
    if (!kit) return;
    if (this.breakPending) {
      this.breakPending = false;
      this.surfaceBreak(kit);
    }
    // the waterfall: from the held ship, or the one he just threw while it still pours
    const vis = this.drainVis;
    if (vis && this.drainDims) {
      const root = vis.root;
      if (this.lastRootOk && dt > 1e-4) this.rootVel.subVectors(root.position, this.lastRoot).multiplyScalar(1 / dt);
      else this.rootVel.set(0, 0, 0);
      if (this.rootVel.lengthSq() > 1500 * 1500) this.rootVel.set(0, 0, 0);
      this.lastRoot.copy(root.position);
      this.lastRootOk = true;
      const lifting = this.active && this.phase === 'lift';
      if (this.drainT > 0 || lifting) {
        if (!lifting) this.drainT -= dt;
        this.pour(kit, vis, this.drainDims, lifting ? 1 : Math.max(0, this.drainT / this.drainMax), dt);
      } else if (!this.active) {
        this.drainVis = null;
        this.lastRootOk = false;
      }
    }
    if (this.tearT > 0) {
      this.tearT -= realDt;
      this.tear(kit, realDt);
    }
  }

  /** Water streaming off the hull sides and the keel, falling back into the sea (sheets, drops, mist where it lands). */
  private pour(kit: FxKit, vis: ShipVisualLike, d: ShipDims, k: number, dt: number): void {
    if (k <= 0.01) return;
    const s = kit.s;
    const root = vis.root;
    const C = HP.ships;
    const Ls = Math.min(3, Math.pow(Math.max(5, d.L) / 100, 0.8));
    this.drainAcc += C.drainRate * kit.q * Ls * k * dt;
    let n = Math.min(40, Math.floor(this.drainAcc));
    this.drainAcc -= n;
    const sz = Math.min(3, Math.max(0.35, d.L / 90));
    const v = this.rootVel;
    const lifting = this.active && this.phase === 'lift';
    const wy = this.waterY === this.waterY ? this.waterY : NaN;
    // one floor for this frame's drops: the sea / ground under the hull's centre
    const fl = floorOf(this.ctx, root.position.x, root.position.z);
    const floor = fl.y;
    const overWater = fl.water;
    while (n-- > 0) {
      const keel = Math.random() < 0.3;
      const side = Math.random() < 0.5 ? -1 : 1;
      const z = d.z0 + (d.z1 - d.z0) * (0.04 + 0.92 * Math.random());
      if (keel) _a.set(d.x0 + (d.x1 - d.x0) * Math.random(), d.y0, z);
      else _a.set(side > 0 ? d.x1 : d.x0, d.y0 + (d.y1 - d.y0) * (0.05 + 0.3 * Math.random()), z);
      _a.applyQuaternion(root.quaternion).add(root.position);
      // lifting: only what is already out of the water pours
      if (lifting && wy === wy && _a.y < wy + 0.3) {
        if (Math.random() < 0.35) _a.y = wy + 0.2;
        else continue;
      }
      // outward (the hull side's normal, horizontal)
      _b.set(keel ? 0 : side, 0, 0).applyQuaternion(root.quaternion);
      const fall = Math.max(0.5, _a.y - floor);
      s.reset();
      s.x = _a.x;
      s.y = _a.y;
      s.z = _a.z;
      const out = keel ? 0.3 : 0.6 + Math.random() * 2.2;
      s.vx = v.x * 0.92 + _b.x * out + (Math.random() - 0.5) * 0.6;
      s.vy = Math.min(v.y, 6) * 0.85 - Math.random() * 1.5;
      s.vz = v.z * 0.92 + _b.z * out + (Math.random() - 0.5) * 0.6;
      s.air(0.18, kit.wind, kit.gravity);
      s.floor = floor - 0.2;
      s.life = Math.min(7, Math.sqrt((2 * fall) / Math.abs(kit.gravity)) + 0.6);
      s.size0 = (0.5 + Math.random() * 0.7) * sz;
      s.size1 = (2.2 + Math.random() * 2.8) * sz;
      s.stretch = keel ? 0 : 0.02;
      s.rot = Math.random() * 6.28;
      s.spin = (Math.random() - 0.5) * 0.8;
      s.turb = 0.06 * sz;
      s.cell = Math.random() < 0.3 ? CELL.DROP : CELL.WISP;
      s.ramp = RAMP.WATER;
      kit.main.emit(s, kit.time);
    }
    // where the falling water hits the sea: mist puffs (a few per second)
    if (!overWater) return;
    this.mistAcc += dt * 9 * k * kit.q * Math.min(2.5, Ls + 0.4);
    let m = Math.min(4, Math.floor(this.mistAcc));
    this.mistAcc -= m;
    while (m-- > 0) {
      _a.set(d.x0 + (d.x1 - d.x0) * (Math.random() < 0.5 ? -0.05 : 1.05), d.y0, d.z0 + (d.z1 - d.z0) * Math.random()).applyQuaternion(root.quaternion).add(root.position);
      s.reset();
      s.x = _a.x;
      s.y = floor + 0.4;
      s.z = _a.z;
      s.vx = v.x * 0.3 + (Math.random() - 0.5) * 2;
      s.vy = 0.6 + Math.random() * 1.2;
      s.vz = v.z * 0.3 + (Math.random() - 0.5) * 2;
      s.air(1.1, kit.wind, 0.1);
      s.floor = floor;
      s.life = 2.5 + Math.random() * 2;
      s.size0 = 1.5 * sz;
      s.size1 = (6 + Math.random() * 5) * sz;
      s.rot = Math.random() * 6.28;
      s.spin = (Math.random() - 0.5) * 0.3;
      s.cell = Math.random() < 0.5 ? CELL.SMOKE_A : CELL.WISP;
      s.ramp = RAMP.MIST;
      kit.main.emit(s, kit.time);
    }
  }

  /** The keel left the water: splashes along both sides, the sea collapsing into the hole (a low wall). */
  private surfaceBreak(kit: FxKit): void {
    const hold = this.hold;
    const d = this.dims;
    if (!hold || !d) return;
    const root = hold.visual.root;
    const wy = this.waterY === this.waterY ? this.waterY : root.position.y;
    _a.copy(ZA).applyQuaternion(root.quaternion);
    _a.y = 0;
    if (_a.lengthSq() < 1e-6) _a.set(0, 0, 1);
    _a.normalize();
    _b.set(root.position.x, wy, root.position.z);
    _v.set(0, 6, 0);
    waterWall(kit, _b, _a, d.L * 0.45, d.B * 0.5, _v, Math.min(45, 6 + d.H * 0.35), wy);
    const n = Math.min(8, 2 + Math.round(d.L / 50));
    for (let i = 0; i < n; i++) {
      const u = n > 1 ? i / (n - 1) : 0.5;
      for (let side = -1; side <= 1; side += 2) {
        _c.set(side > 0 ? d.x1 : d.x0, 0, d.z0 + (d.z1 - d.z0) * (0.1 + 0.8 * u)).applyQuaternion(root.quaternion).add(root.position);
        _c.y = wy;
        try {
          this.ctx.fx.splash?.({ position: _c, velocity: _v, size: Math.max(2, d.B * 0.25) });
        } catch {
          /* fx gone */
        }
      }
    }
  }

  /** The snap: sparks and steel shards spray from midships while he tears (real time). */
  private tear(kit: FxKit, realDt: number): void {
    const s = kit.s;
    const d = this.dims;
    const at = this.tearAt;
    let n = Math.min(30, Math.floor(realDt * 220 * kit.q));
    const w = d ? d.B * 0.5 : 8;
    const h = d ? d.H * 0.5 : 6;
    while (n-- > 0) {
      s.reset();
      s.x = at.x + (Math.random() - 0.5) * w * 2;
      s.y = at.y + (Math.random() - 0.5) * h;
      s.z = at.z + (Math.random() - 0.5) * 3;
      const sp = 8 + Math.random() * 30;
      s.vx = (Math.random() - 0.5) * sp;
      s.vy = Math.random() * sp * 0.8;
      s.vz = (Math.random() - 0.5) * sp;
      s.air(0.15, kit.wind, kit.gravity);
      s.life = 0.5 + Math.random() * 0.8;
      s.size0 = 0.12 + Math.random() * 0.15;
      s.size1 = 0.04;
      s.stretch = 0.03;
      s.cell = CELL.SPARK;
      s.ramp = RAMP.SPARK;
      s.heat = 1.3;
      kit.glow.emit(s, kit.time);
    }
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.lastRoot.x -= dx;
    this.lastRoot.z -= dz;
    this.tearAt.x -= dx;
    this.tearAt.z -= dz;
    for (const t of this.thrown) {
      t.pos.x -= dx;
      t.pos.z -= dz;
      t.aim.x -= dx;
      t.aim.z -= dz;
    }
  }

  /** Reset / Become: let go of everything (thrown ships fall on their own). */
  clear(): void {
    if (this.active) this.drop();
    for (const th of this.thrown) {
      if (th.hold) this.releaseHold(th.hold, th.vel, th.w);
      th.hold = null;
    }
    for (const w of this.watched) w.id = '';
    this.drainVis = null;
    this.drainT = 0;
    this.tearT = 0;
  }
}
