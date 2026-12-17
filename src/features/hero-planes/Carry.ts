import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { skySurface } from '../../missiles/ground';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import type { CrashOutcome, ImpactSurface, PlaneTypeId } from '../../plane/types';
import type { IHero } from '../hero/types';
import { HP } from './config';
import { floorOf, planeAftermath } from './crash';
import { lowestY, nearestOnBoxes } from './geo';

/**
 * H05 slice A · GRAB, CARRY, THROW, DRAG, SNAP (owner T8). Kestrel holds a sky plane by the nearest point of its part
 * boxes (the anchor, root space): P04 `skyTraffic.control(id, noop)` keeps AirTraffic's hands off, and every fixed step
 * (right after the hero's controller moved him) the plane's orientation slerps so anchor → centre of mass points
 * against his velocity (+ gravity sag; hovering = it hangs), and its velocity is set so the anchor ends the physics
 * step at his hand. Grab a wingtip and circle: the jumbo swings around him like a hammer. He flies at most the type's
 * carry speed (× form) and turns at most its turn rate. DOWN swings it in front and below (a hammer blow): drag it
 * into the ground (he lets go 4 m above contact); E / FIRE throws it where he aims (aim assist bends the arc onto the
 * crosshair's target within 3 km); ALT held 1 s snaps it in half. A carried plane that touches a tower or the ground
 * crashes physically (P03 breakup). Thrown / dragged planes are watched for the analytic impact where no colliders are.
 */

const OWNER = 'heroPlanes.carry';
const ZERO = { x: 0, y: 0, z: 0 };
const G_PLANE = 9.81;
const DOWN = new THREE.Vector3(0, -1, 0);

const _t = new THREE.Vector3();
const _c = new THREE.Vector3();
const _R = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _l = new THREE.Vector3();
const _dq = new THREE.Quaternion();
const _qt = new THREE.Quaternion();
const _qi = new THREE.Quaternion();

export type TypeKey = 'prop' | 'bizjet' | 'airliner' | 'jumbo' | 'jet';
export function typeKey(t: PlaneTypeId): TypeKey {
  return t === 'viper' || t === 'hammerhead' || t === 'wraith' ? 'jet' : t === 'bomber' || t === 'cargo' || t === 'gyre' ? 'airliner' : t === 'flyingboat' ? 'jumbo' : t === 'seaplane' || t === 'glider' ? 'prop' : t; // T7 hook (P06/P07): bomber / cargo carry like an airliner, the flying boat like a jumbo, seaplane / glider like the prop
}

export function bodyOf(ctx: GameContext, p: SkyPlane): RAPIER_T.RigidBody | null {
  const b = p.tracked?.body;
  if (!b) return null;
  try {
    return ctx.physics.world.bodies.contains(b.handle) ? b : null;
  } catch {
    return null;
  }
}

/** A thrown / dragged plane watched for its analytic impact (far targets, no colliders streamed). */
interface Thrown {
  p: SkyPlane | null;
  readonly aim: THREE.Vector3;
  hasAim: boolean;
  aimKind: 'building' | 'ground' | 'water' | 'plane';
  /** Sky plane id of a mid-air target, else -1. */
  aimId: number;
  t: number;
  source: string;
}

export type CarryEnd = 'throw' | 'drag' | 'snap' | 'drop' | 'broke' | 'lost' | 'ride';

export class Carry {
  active = false;
  plane: SkyPlane | null = null;
  id = -1;
  /** Root-space anchor (the nearest point of the part boxes to where he caught it) and its part. */
  readonly anchor = new THREE.Vector3();
  part = '';
  /** LOCAL grip point at the end of this step (the tether's far end is drawn from the interpolated visual). */
  readonly grip = new THREE.Vector3();
  /** DOWN held: the plane swings below / in front (drag it into the ground). */
  dive = false;
  /** ALT held since (s), −1 = not snapping. */
  snapT = -1;
  age = 0;
  /** How it ended last (status / the link's camera). */
  lastEnd: CarryEnd | '' = '';
  /** The last thrown plane (throw cam) and when (game s). */
  lastThrown: SkyPlane | null = null;
  stats = { grabs: 0, throws: 0, drags: 0, snaps: 0, impacts: 0 };

  private controlled = false;
  /** The form scale the caps were set for (a form change mid-carry re-sets them). */
  private form = 1;
  private readonly ctrl: SkyCtrl = () => {
    /* held: AirTraffic skips its own steering; the hero's step flies it */
  };
  private readonly lastR = new THREE.Vector3();
  /** The catch: the grip starts where the anchor was and reels into his hand (decays ~6 / s). */
  private readonly reel = new THREE.Vector3();
  private readonly q = new THREE.Quaternion();
  private readonly rbT = { x: 0, y: 0, z: 0 };
  private readonly rbQ = { x: 0, y: 0, z: 0, w: 1 };
  private readonly rbV = { x: 0, y: 0, z: 0 };
  private readonly res = { part: '' };
  private readonly thrown: Thrown[] = [];

  constructor(
    private readonly ctx: GameContext,
    private readonly onEnd: (why: CarryEnd, p: SkyPlane | null) => void,
  ) {
    for (let i = 0; i < 4; i++) this.thrown.push({ p: null, aim: new THREE.Vector3(), hasAim: false, aimKind: 'ground', aimId: -1, t: 0, source: '' });
  }

  get typeKey(): TypeKey {
    return this.plane ? typeKey(this.plane.type) : 'airliner';
  }

  /** Grab sky plane p at the LOCAL point `at` (the nearest box point to it becomes the anchor). Report text. */
  grab(hero: IHero, p: SkyPlane, at: THREE.Vector3): string {
    const ctx = this.ctx;
    const body = bodyOf(ctx, p);
    if (!body || p.gone) return 'error: that plane is gone';
    if (this.active) this.end('drop');
    const t = body.translation(this.rbT);
    const r = body.rotation(this.rbQ);
    this.q.set(r.x, r.y, r.z, r.w);
    _l.set(at.x - t.x, at.y - t.y, at.z - t.z).applyQuaternion(_qi.copy(this.q).invert());
    nearestOnBoxes(p.visual, p.visual.root, _l, this.anchor, this.res);
    this.part = this.res.part || 'fuselageCenter';
    // take the controls (a falling plane just gets held: gravity stays on, we set its velocity every step)
    this.controlled = !p.hit && !!ctx.skyTraffic?.control(p.id, this.ctrl);
    try {
      ctx.skyTraffic?.pin(p.id, 120);
    } catch {
      /* sky gone */
    }
    this.active = true;
    this.plane = p;
    this.id = p.id;
    this.dive = false;
    this.snapT = -1;
    this.age = 0;
    this.lastR.set(t.x, t.y, t.z);
    // the reel-in: from the anchor's world point now to where the grip will be (hand + gap below him)
    _R.copy(this.anchor).applyQuaternion(this.q).add(_l.set(t.x, t.y, t.z));
    this.reel.subVectors(_R, hero.state.position);
    this.reel.y -= 0.3;
    const k = typeKey(p.type);
    const form = hero.powerScale();
    const cap = HP.grab.speed[k] * form;
    this.form = form;
    hero.limit?.(OWNER, cap, HP.grab.turn[k] * Math.sqrt(form));
    hero.ignoreSky?.(p.id);
    // the catch: he is yanked along with it (at most the carry speed), lights out, gear up
    const hv = hero.state.velocity;
    const pv = p.vel;
    const ps = pv.length();
    if (ps > hero.state.speed) {
      _v.copy(pv).multiplyScalar(Math.min(1, cap / Math.max(1, ps)));
      hv.copy(_v);
    }
    try {
      p.visual.setLights({ nav: false, strobe: false, beacon: !p.hit, landing: false });
    } catch {
      /* disposed */
    }
    this.stats.grabs++;
    return `✊ Grabbed the ${p.name.split(' · ')[0]} by the ${this.partLabel(this.part)}`;
  }

  /** Every fixed step after the hero's controller moved him (his position is the end of this step). */
  step(hero: IHero, dt: number): void {
    const p = this.plane;
    if (!this.active || !p) return;
    const ctx = this.ctx;
    if (p.gone) {
      this.end('lost');
      return;
    }
    const body = bodyOf(ctx, p);
    if (!body) {
      // it broke apart in his hands (smashed into a tower, shot, snapped by someone else)
      this.end('broke');
      return;
    }
    if (this.controlled && !p.hit && p.ctrl !== this.ctrl) {
      // someone else took the controls (a puppet, boarding)
      this.end('lost');
      return;
    }
    this.age += dt;
    const form = hero.powerScale();
    if (form !== this.form) {
      this.form = form;
      const k = typeKey(p.type);
      hero.limit?.(OWNER, HP.grab.speed[k] * form, HP.grab.turn[k] * Math.sqrt(form));
    }
    const s = hero.state;
    const v = s.velocity;
    const sp = s.speed;
    // ── the trail: against the motion with gravity sag; hovering it hangs; DOWN swings it below / ahead ──
    const k = Math.min(1, sp / 25);
    const kk = k * k * (3 - 2 * k);
    if (sp > 1e-3) _t.copy(v).multiplyScalar(1 / sp);
    else _t.set(0, 0, 0);
    if (this.dive) _t.multiplyScalar(0.75 * kk).add(DOWN);
    else _t.multiplyScalar(-kk).addScaledVector(DOWN, HP.grab.sag * kk + (1 - kk));
    if (_t.lengthSq() < 1e-6) _t.copy(DOWN);
    _t.normalize();
    this.grip.copy(s.position).addScaledVector(_t, HP.grab.gap);
    this.grip.y += 0.3;
    // reel the catch in over ~0.5 s (no one-step snap of a 400 t plane)
    this.reel.multiplyScalar(Math.exp(-6 * dt));
    this.grip.add(this.reel);
    // ── orientation: swing anchor → COM toward the trail (about the grip) ──
    const r = body.rotation(this.rbQ);
    this.q.set(r.x, r.y, r.z, r.w);
    _c.copy(this.anchor).negate();
    const al = _c.length();
    if (al > 0.5) {
      _c.multiplyScalar(1 / al).applyQuaternion(this.q);
      _dq.setFromUnitVectors(_c, _t);
      _qt.copy(_dq).multiply(this.q);
      const light = Math.min(1, Math.max(0, (400000 - p.visual.mass) / 390000));
      const rate = (HP.grab.swingHeavy + (HP.grab.swingLight - HP.grab.swingHeavy) * light) * (this.dive ? 2.2 : 1);
      _qi.copy(this.q);
      this.q.slerp(_qt, 1 - Math.exp(-rate * dt));
      if (!this.dive) {
        // low and slow (a parked plane lifted off the apron): never swing it down into the ground
        _R.copy(this.anchor).applyQuaternion(this.q);
        _R.subVectors(this.grip, _R);
        const fl = floorOf(ctx, _R.x, _R.z).y + 3;
        const low = lowestY(p.visual, _R, this.q);
        if (low < fl) {
          _w.copy(this.anchor).applyQuaternion(_qi);
          _w.subVectors(this.grip, _w);
          if (low < lowestY(p.visual, _w, _qi)) this.q.copy(_qi);
        }
      }
    }
    // ── where the root must be at the end of this step: the anchor at the grip ──
    _R.copy(this.anchor).applyQuaternion(this.q);
    _R.subVectors(this.grip, _R);
    const tr = body.translation(this.rbT);
    _v.set(_R.x - tr.x, _R.y - tr.y, _R.z - tr.z).multiplyScalar(1 / Math.max(1e-4, dt));
    if (_v.lengthSq() > 1500 * 1500) {
      // a blink / teleport: the plane comes along at once
      body.setTranslation({ x: _R.x - v.x * dt, y: _R.y - v.y * dt, z: _R.z - v.z * dt }, true);
      _v.copy(v);
    }
    body.setLinvel(_v, true);
    body.setRotation(this.q, true);
    body.setAngvel(ZERO, true);
    // P04 readers (missile leads, the map, info): the root's true motion
    _w.subVectors(_R, this.lastR).multiplyScalar(1 / Math.max(1e-4, dt));
    if (_w.lengthSq() > 1500 * 1500) _w.copy(v);
    p.vel.copy(_w);
    const ws = _w.length();
    if (ws > 1) p.yaw = Math.atan2(_w.x, _w.z);
    p.speed = ws;
    p.alt = _R.y;
    this.lastR.copy(_R);
    // ── drag into the ground: diving, its lowest point near the floor → he lets go and pulls up ──
    if ((this.dive || v.y < -25) && p.vel.y < -4) {
      const low = lowestY(p.visual, _R, this.q);
      const f = floorOf(ctx, _R.x, _R.z);
      if (low - f.y < HP.grab.letGo + -p.vel.y * dt * 3) {
        this.letGoDrag(hero, f.y, f.water);
        return;
      }
    }
    // ── snap: ALT held ──
    if (this.snapT >= 0) {
      this.snapT += dt;
      if (this.snapT >= HP.grab.snapHold) this.snap(hero);
    }
  }

  /**
   * Throw where he aims: hero velocity + aim × the type's throw speed × form, tumbling. `target` (LOCAL, within the
   * assist range) bends the arc onto it by `assistK` (1 = the crosshair is on it). Report text.
   */
  throw(hero: IHero, aim: THREE.Vector3, target: THREE.Vector3 | null, assistK: number, targetKind: Thrown['aimKind'] = 'ground', targetId = -1, force = false): string {
    const p = this.plane;
    const ctx = this.ctx;
    if (!this.active || !p) return 'error: holding nothing';
    const body = bodyOf(ctx, p);
    if (!body) {
      this.end('broke');
      return 'error: it fell apart';
    }
    const k = typeKey(p.type);
    const S = HP.grab.throw[k] * hero.powerScale();
    _v.copy(hero.state.velocity).addScaledVector(aim, S);
    const tr = body.translation(this.rbT);
    _R.set(tr.x, tr.y, tr.z);
    let assisted = false;
    if (target && assistK > 0) {
      const d = _R.distanceTo(target);
      if ((d < HP.grab.assist || force) && d > 5) {
        // ballistic: reach the target in t (at the throw speed, faster up to boostMax × for far ones; a named target
        // from a command always connects: a lob of at most 14 s)
        const sp = Math.max(60, _v.length());
        const tt = force ? Math.max(1.5, Math.min(d / sp, 14)) : Math.min(d / sp, Math.max(9, d / (sp * HP.grab.boostMax)));
        _w.subVectors(target, _R).multiplyScalar(1 / tt);
        _w.y += 0.5 * G_PLANE * tt;
        _v.lerp(_w, Math.min(1, assistK));
        assisted = true;
      }
    }
    // it becomes a hit plane: gravity on, the breakup crashes it on contact
    try {
      if (!p.hit) ctx.skyTraffic?.markHit(p);
    } catch {
      /* sky gone */
    }
    body.setLinvel(_v, true);
    const tu = HP.grab.tumble;
    body.setAngvel({ x: (Math.random() - 0.5) * 2 * tu, y: (Math.random() - 0.5) * tu, z: (Math.random() - 0.5) * 2 * tu }, true);
    p.vel.copy(_v);
    this.watch(p, assisted && target ? target : null, targetKind, targetId, 'hero.throw');
    this.lastThrown = p;
    this.stats.throws++;
    const kmh = Math.round(_v.length() * 3.6);
    this.end('throw');
    return `💥 Thrown at ${kmh} km/h${assisted ? ' (on target)' : ''}`;
  }

  /** DOWN released / pressed (the link reads the input). */
  setDive(on: boolean): void {
    this.dive = on;
  }

  /** Drop it (reset, Become, E with nothing aimed while hovering): it falls as a hit plane. */
  drop(): void {
    const p = this.plane;
    if (!this.active || !p) return;
    try {
      if (!p.hit && !p.gone) this.ctx.skyTraffic?.markHit(p);
    } catch {
      /* sky gone */
    }
    if (!p.gone) this.watch(p, null, 'ground', -1, 'hero.drop');
    this.end('drop');
  }

  // ─────────────────────────────── endings ───────────────────────────────
  private letGoDrag(hero: IHero, floorY: number, water: boolean): void {
    const p = this.plane!;
    try {
      if (!p.hit) this.ctx.skyTraffic?.markHit(p);
    } catch {
      /* sky gone */
    }
    // the plane keeps its swing straight into the ground (the physical crash where colliders are, else the floor
    // check); he pulls up
    this.watch(p, null, water ? 'water' : 'ground', -1, 'hero.drag');
    void floorY;
    const hv = hero.state.velocity;
    hv.x *= 0.5;
    hv.z *= 0.5;
    hv.y = Math.max(hv.y, 22);
    this.stats.drags++;
    this.end('drag');
  }

  /** ALT held 1 s: the plane snaps in half at its middle joints; both halves fall. */
  snap(hero: IHero): void {
    const p = this.plane;
    const ctx = this.ctx;
    if (!this.active || !p) return;
    const tracked = p.tracked;
    const vis = p.visual;
    const ids: string[] = [];
    for (const id of vis.breakModes.middle) if (!tracked.brokenJoints.has(id)) ids.push(id);
    try {
      if (!p.hit) ctx.skyTraffic?.markHit(p);
    } catch {
      /* sky gone */
    }
    _R.copy(vis.root.position);
    try {
      if (ids.length) ctx.breakup.breakJoints(tracked, ids, { center: _R.clone(), energy: 600, kind: 'middle' });
    } catch (err) {
      reportError('[heroPlanes] snap failed', err);
    }
    this.watch(p, null, 'ground', -1, 'hero.snap');
    this.stats.snaps++;
    void hero;
    this.end('snap');
  }

  /** Let go (bookkeeping + the link's callback): limits off, the sky gets it back unless it was thrown / hit. */
  end(why: CarryEnd): void {
    if (!this.active) return;
    const p = this.plane;
    this.active = false;
    this.snapT = -1;
    this.dive = false;
    this.lastEnd = why;
    // still intact and ours (ride: he stands on it now; drop / lost keep their state): the sky flies it again
    if (p && !p.gone && !p.hit && this.controlled && p.ctrl === this.ctrl) {
      try {
        this.ctx.skyTraffic?.control(p.id, null);
      } catch {
        /* sky gone */
      }
    }
    this.controlled = false;
    this.plane = null;
    this.id = -1;
    this.onEnd(why, p);
  }

  // ─────────────────────────────── thrown planes (feature step: they fly on without the hero) ───────────────────────────────
  private watch(p: SkyPlane, aim: THREE.Vector3 | null, kind: Thrown['aimKind'], aimId: number, source: string): void {
    let slot = this.thrown[0];
    for (const t of this.thrown) {
      if (t.p === p) {
        slot = t;
        break;
      }
      if (!t.p) slot = t;
      else if (slot.p && t.t > slot.t) slot = t;
    }
    slot.p = p;
    slot.hasAim = !!aim;
    if (aim) slot.aim.copy(aim);
    slot.aimKind = kind;
    slot.aimId = aimId;
    slot.t = 0;
    slot.source = source;
  }

  /** Feature fixed step: analytic impacts of thrown planes (aim point within 25 m, or the floor + 2 m). */
  stepThrown(dt: number): void {
    const ctx = this.ctx;
    for (const th of this.thrown) {
      const p = th.p;
      if (!p) continue;
      th.t += dt;
      const body = p.gone ? null : bodyOf(ctx, p);
      // gone, already crashed physically (pieces), or too long
      if (!body || p.down || th.t > 40) {
        th.p = null;
        continue;
      }
      const tr = body.translation(this.rbT);
      const lv = body.linvel(this.rbV);
      _v.set(lv.x, lv.y, lv.z);
      const L = Math.max(8, p.visual.dims.length);
      let hit = false;
      let surface: ImpactSurface = 'ground';
      let outcome: CrashOutcome = 'groundCrash';
      _R.set(tr.x, tr.y, tr.z);
      if (th.hasAim && th.aimKind !== 'plane' && _R.distanceTo(th.aim) < Math.max(25, L * 0.4)) {
        hit = true;
        if (th.aimKind === 'building') {
          surface = 'building';
          outcome = 'building';
        } else if (th.aimKind === 'water') {
          surface = 'water';
          outcome = 'waterCrash';
        }
      } else if (th.aimId >= 0) {
        const q = ctx.skyTraffic?.byId(th.aimId) ?? null;
        if (q && !q.gone && q.visual.root.position.distanceTo(_R) < 30 + 0.5 * (L + q.visual.dims.length)) {
          hit = true;
          surface = 'other';
          if (!q.hit) ctx.skyTraffic?.markHit(q);
          try {
            ctx.breakup.explodeTotal(q.tracked);
          } catch {
            /* gone */
          }
        }
      }
      if (!hit) {
        const f = skySurface(ctx, _R.x, _R.z);
        if (_R.y < f + 2) {
          hit = true;
          const fl = floorOf(ctx, _R.x, _R.z);
          if (fl.water && _R.y < fl.y + 3) {
            surface = 'water';
            outcome = 'waterCrash';
          }
        }
      }
      if (!hit) continue;
      th.p = null;
      p.down = true;
      planeAftermath(ctx, p, _R.clone(), _v.clone(), surface, outcome, th.source);
      this.stats.impacts++;
      ctx.events.emit('heroAction', { kind: 'planeSmash', position: _R, id: p.id, size: p.visual.dims.span, power: Math.min(1, _v.length() / 200) });
    }
  }

  shift(dx: number, dz: number): void {
    for (const v of [this.grip, this.lastR]) {
      v.x -= dx;
      v.z -= dz;
    }
    for (const t of this.thrown) {
      t.aim.x -= dx;
      t.aim.z -= dz;
    }
  }

  partLabel(part: string): string {
    if (part.startsWith('wing')) return `${part[4] === 'L' ? 'left' : 'right'} wing${part.endsWith('3') ? 'tip' : ''}`;
    if (part.startsWith('engine')) return `engine ${part.slice(6)}`;
    if (part === 'fin' || part.startsWith('tail')) return 'tail';
    if (part === 'nose' || part === 'cockpit') return 'nose';
    return 'fuselage';
  }
}
