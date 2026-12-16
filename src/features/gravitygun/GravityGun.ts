import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { len3 } from '../../core/math';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { RagdollRayHit } from '../ragdolls/types';
import { missileSystem } from '../weapons/compat';
import type { Tracers } from '../weapons/Tracers';
import type { HostKind, WeaponDef, WeaponHost, WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { GG } from './config';
import { GravitySound } from './Sound';
import { AnimalGrip, type AnimalPick } from './AnimalGrip';
import { Uproot } from './Uproot';

/**
 * X07 · GRAVITY GUN (T7). A humming cyan beam that picks up anything with a body.
 * State: idle → seeking (ALT held: the beam reaches out, 10 Hz ray + assist ball) → holding (a PD spring per fixed
 * step pulls the body's centre to muzzle + aim·(d + r), heavy things lag and swing) → thrown (velocity set, CCD and our
 * own impact detection for 4 s: a hard speed drop = a D01 'impact' apply ∝ ½mΔv², fully charged throws punch through).
 * People: C03 bodies steered by the pelvis (`ragdolls.pin`, T7 hook). Sky planes: markHit first (P04), held in
 * `traffic.held` (never recycled while held). Nothing world-space cached across frames except the beam (redrawn
 * every frame into X01's tracer batch: 0 extra draw calls).
 */

export const GRAVITY_ID = 'gravityGun';
export type GrabKind = 'car' | 'truck' | 'prop' | 'piece' | 'plane' | 'person' | 'thing' | 'animal' | 'tree';

declare module '../../core/events' {
  interface GameEvents {
    /** X07: something was grabbed (F11 hum). mass kg (people ~70). */
    'gravitygun.grab': { kind: GrabKind; mass: number };
    /** X07: the held thing was thrown at `speed` m/s (charge 0..1: 1 = the sonic crack). */
    'gravitygun.throw': { kind: GrabKind; speed: number; charge: number };
    /** X07: a thrown body hit something (damage points dp). position REUSED. */
    'gravitygun.impact': { kind: GrabKind; position: THREE.Vector3; speed: number; dp: number; punched: boolean };
  }
}

const RAY_GROUPS = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE);
const BODY_GROUPS = groups(G.ALL, G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE);
const WORLD_GROUPS = groups(G.ALL, G.WORLD);

const _muz = new THREE.Vector3();
const _aim = new THREE.Vector3();
const _o = new THREE.Vector3();
const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _v = new THREE.Vector3();
const _hv = new THREE.Vector3();
const _a = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Vector3();
const _n = new THREE.Vector3();
const _s = new THREE.Vector3();
const _t = new THREE.Vector3();
const _r1 = new THREE.Vector3();
const _r2 = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _ra = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _he = { x: 0, y: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);

/** What the beam is on (seeking: the candidate; holding: the grip). */
interface Target {
  /** 'body' (any dynamic / wakeable Rapier body, incl. sky planes) or 'person' (C03 body / NPC). */
  type: 'body' | 'person' | 'anchored' | 'none' | 'animal' | 'promote';
  /** Rapier body handle (bit-cast f64: keep in a plain number). */
  body: number;
  collider: number;
  /** C03 body id (-1 = not a ragdoll yet: an NPC to knock loose at `point`). */
  rag: number;
  sky: SkyPlane | null;
  /** X07-b: C05 animal slot + its herd id ('animal'); 'promote' = a fixed thing the beam rips loose first. */
  animal: number;
  herd: number;
  promo: 'tree' | 'prop' | null;
  /** LOCAL point where the ray touched it (rewritten every seek). */
  readonly point: THREE.Vector3;
  dist: number;
}

interface Grip {
  kind: GrabKind;
  person: boolean;
  body: number;
  rag: number;
  sky: SkyPlane | null;
  /** X07-b: C05 animal slot (-1 = not an animal) + its herd id. */
  animal: number;
  herd: number;
  mass: number;
  radius: number;
  /** 0 light … 1 heaviest (log mass). */
  heavy: number;
  linDamp: number;
  angDamp: number;
  grav: number;
  ccd: boolean;
  /** Seconds held. */
  t: number;
  /** Agent grabs: held without ALT until throw / drop. */
  latched: boolean;
  /** Interpolation of the body's position for the beam (LOCAL; shifted on originShift). */
  readonly prev: THREE.Vector3;
  readonly cur: THREE.Vector3;
}

interface Thrown {
  body: number;
  kind: GrabKind;
  mass: number;
  radius: number;
  charge: number;
  t: number;
  vx: number;
  vy: number;
  vz: number;
  ccd: boolean;
  cool: number;
  punches: number;
  /** Trail interpolation (LOCAL, shifted). */
  readonly prev: THREE.Vector3;
  readonly cur: THREE.Vector3;
}

/** X07-b: a thrown C05 animal (slot + herd id), swept for walls. */
interface Flying {
  i: number;
  herd: number;
  t: number;
  mass: number;
  radius: number;
  charge: number;
  hits: number;
  readonly prev: THREE.Vector3;
  readonly cur: THREE.Vector3;
}

export interface GravityInfo {
  state: 'idle' | 'seeking' | 'holding';
  armed: boolean;
  host: HostKind | null;
  reach: number;
  candidate: string | null;
  held: { kind: GrabKind; mass: number; radius: number; distance: number; holdDistance: number; offset: number; speed: number; spin: boolean; charge: number; t: number; sky: number | null } | null;
  thrown: number;
  /** X07-b: scatter trees uprooted this session (bodies live: ≤ 8). */
  uprooted: number;
  last: { grabs: number; throws: number; drops: number; impacts: number; lastThrowSpeed: number; lastImpactDp: number; lastImpactKind: string | null; punches: number; settleS: number | null; overshoot: number; restored: string | null; anchored: number };
}

export class GravityGun implements FeatureSystem {
  readonly name = 'gravitygun';
  readonly def: WeaponDef;
  private sound: GravitySound;
  state: 'idle' | 'seeking' | 'holding' = 'idle';
  private cand: Target = { type: 'none', body: -1, collider: -1, rag: -1, sky: null, animal: -1, herd: -1, promo: null, point: new THREE.Vector3(), dist: 0 };
  /** X07-b: C05 animals (pick / pin / fling adapter) and uprooted scatter trees. */
  readonly animals: AnimalGrip;
  readonly uproot: Uproot;
  private apick: AnimalPick = { i: -1, dist: 0, point: new THREE.Vector3() };
  /** Thrown animals (no Rapier body): swept each step for walls → D01 impacts. */
  private flying: Flying[] = [];
  grip: Grip | null = null;
  private thrown: Thrown[] = [];
  private seekT = 0;
  private beamLen = 0;
  holdDist = GG.holdDefault;
  spinOn = false;
  private spinNow = false;
  charge = -1;
  private fireWas = false;
  private altWas = false;
  private armed = false;
  private hostKind: HostKind | null = null;
  private reach = GG.reachFoot;
  /** NPC knocked loose by the beam: retry finding its C03 body for a few steps. */
  private pendingPerson = { tries: 0, point: new THREE.Vector3(), latched: false };
  /** Agent throw aim (ABSOLUTE target, NaN = along the aim). */
  private throwAt = new THREE.Vector3(NaN, NaN, NaN);
  private ball: RAPIER_T.Ball | null = null;
  private rh: RagdollRayHit = { id: -1, point: new THREE.Vector3(), normal: new THREE.Vector3(), distance: 0, owner: null };
  private offs: (() => void)[] = [];
  private spinBtn: HudButtonHandle | null = null;
  private counterStr: string | null = 'READY';
  private counterKey = -1;
  private altEl: HTMLElement | null = null;
  private altY = NaN;
  private slowT = 0;
  private toastT = 0;
  private clock = 0;
  /** Settle measurement of the current grip (acceptance logs). */
  private settle = { t0: 0, max: 0, settled: -1, done: false };
  readonly stats = { grabs: 0, throws: 0, drops: 0, impacts: 0, lastThrowSpeed: 0, lastImpactDp: 0, lastImpactKind: null as string | null, punches: 0, settleS: null as number | null, overshoot: 0, restored: null as string | null, anchored: 0 };

  constructor(private ctx: GameContext) {
    this.sound = new GravitySound(ctx);
    this.animals = new AnimalGrip(ctx);
    this.uproot = new Uproot(ctx);
    this.def = {
      id: GRAVITY_ID, name: 'Gravity gun', icon: '🧲',
      hosts: ['foot', 'hero', 'heli'], category: 'tool',
      fire: { mode: 'semi', rate: 6, spreadRad: 0 }, alt: 'beam', mag: 999, reloadS: 0.1, aim: 'camera',
      projectile: { kind: 'hitscan', speed: 1, life: 0.1, range: 10 },
      hit: { kind: 'impact', radius: 0, impulse: 0, fx: 'none' },
      color: 0x5ef2ff, sound: 'none',
      blurb: 'Hold ALT: grab anything with a body (cars, buses, people, wreck pieces, a low airliner). FIRE throws it (hold up to 2 s: 600 km/h), wheel / [ ] = distance, Shift = spin.',
      // FIRE is read by the gun itself (charge on hold, throw on release); with nothing held a tap is a gravity punt
      custom: () => {},
      onCycle: (d, src) => this.onCycle(d, src),
      onWheel: (d) => {
        if (!this.grip) return false;
        this.nudge(d > 0 ? -GG.holdStep : GG.holdStep);
        return true;
      },
      counter: () => this.counter(),
      progress: () => (this.grip && this.charge >= 0 ? Math.min(1, this.charge / GG.maxChargeS) : -1),
    };
    // pad D-pad ↑ = farther while holding on foot (D-pad ↓ = the WHEEL tap: closer, wraps at the minimum)
    ctx.input.registerAction('gravitygun.far', { label: 'Gravity gun: push the held thing farther', pad: ['SPECIAL3'], modes: ['foot'], when: () => !!this.grip });
    this.spinBtn = ctx.ui.addButton({
      id: 'gravitygun.spin', slot: 'context', label: 'SPIN', icon: '🌀', modes: 'all', touchOnly: true,
      visible: () => !!this.grip && this.armed,
      active: () => this.spinOn,
      onPress: () => {
        this.spinOn = !this.spinOn;
      },
    });
  }

  init(): void {
    const w = this.weapons;
    if (!w) return;
    w.registerWeapon(this.def);
    this.uproot.init();
    const off = w.addRenderHook?.((T, now) => this.render(T, now));
    if (off) this.offs.push(off);
    const ev = this.ctx.events;
    this.offs.push(ev.on('originShift', ({ delta }) => {
      this.cand.point.sub(delta);
      this.pendingPerson.point.sub(delta);
      if (this.grip) {
        this.grip.prev.sub(delta);
        this.grip.cur.sub(delta);
      }
      for (const r of this.thrown) {
        r.prev.sub(delta);
        r.cur.sub(delta);
      }
      for (const f of this.flying) {
        f.prev.sub(delta);
        f.cur.sub(delta);
      }
    }));
    this.offs.push(ev.on('carReset', () => this.drop('reset')));
    this.offs.push(ev.on('modeChanged', () => this.drop('mode')));
    this.offs.push(ev.on('weaponSwitched', ({ id }) => {
      if (id !== GRAVITY_ID) this.drop('switch');
    }));
  }

  get weapons(): Weapons | null {
    return (this.ctx.weapons as Weapons | undefined) ?? null;
  }

  private reachFor(k: HostKind | null): number {
    return k === 'foot' ? GG.reachFoot : k === 'hero' ? GG.reachHero : k === 'heli' ? GG.reachHeli : GG.reachOther;
  }

  // ───────────────────────────── input helpers ─────────────────────────────
  private onCycle(d: 1 | -1, src?: 'key' | 'pad' | 'touch'): boolean {
    if (!this.grip) return false;
    if (src === 'pad') {
      // D-pad ↓: closer; at the minimum it wraps out to the far end
      if (this.holdDist <= GG.holdMin + 0.01) this.holdDist = GG.holdMax;
      else this.nudge(-GG.holdStep * 2);
      return true;
    }
    if (src === 'touch') return false; // the phone WEAPON chip still switches weapons
    this.nudge(d > 0 ? GG.holdStep : -GG.holdStep);
    return true;
  }

  nudge(dm: number): void {
    this.holdDist = THREE.MathUtils.clamp(this.holdDist + dm, GG.holdMin, GG.holdMax);
  }

  private counter(): string | null {
    if (!this.grip) {
      if (this.counterKey !== -1) {
        this.counterKey = -1;
        this.counterStr = this.state === 'seeking' ? 'BEAM' : 'READY';
      }
      return this.counterStr;
    }
    const k = Math.round(this.holdDist) + (this.spinOn || this.spinNow ? 1000 : 0);
    if (k !== this.counterKey) {
      this.counterKey = k;
      this.counterStr = `${Math.round(this.holdDist)} m${k >= 1000 ? ' 🌀' : ''}`;
    }
    return this.counterStr;
  }

  /** Phone: a thumb sliding up / down on the ALT (BEAM) button moves the held thing out / in. */
  private hookAltSlide(): void {
    const el = this.weapons?.altButtonEl ?? null;
    if (!el || el === this.altEl) return;
    this.altEl = el;
    const down = (e: PointerEvent) => {
      this.altY = e.clientY;
    };
    const move = (e: PointerEvent) => {
      if (Number.isNaN(this.altY)) return;
      const dy = this.altY - e.clientY;
      this.altY = e.clientY;
      if (this.grip) this.nudge(dy * GG.holdPerPx);
    };
    const up = () => {
      this.altY = NaN;
    };
    el.addEventListener('pointerdown', down, { passive: true });
    window.addEventListener('pointermove', move, { passive: true });
    window.addEventListener('pointerup', up, { passive: true });
    window.addEventListener('pointercancel', up, { passive: true });
    this.offs.push(() => {
      el.removeEventListener('pointerdown', down);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    });
  }

  // ───────────────────────────── per fixed step ─────────────────────────────
  fixedUpdate(dt: number): void {
    const { ctx } = this;
    if (ctx.game.state !== 'driving' || ctx.replay?.active) return;
    this.clock += dt;
    this.stepThrown(dt);
    const w = this.weapons;
    const host = w?.host ?? null;
    const usable = !!(w && host && w.current?.id === GRAVITY_ID);
    const armed = usable && !!w?.armed;
    this.armed = armed;
    this.hostKind = host?.kind ?? null;
    if (!usable || !w || !host) {
      if (this.grip) this.drop('lost');
      this.state = 'idle';
      this.fireWas = this.altWas = false;
      this.charge = -1;
      return;
    }
    this.reach = this.reachFor(host.kind);
    this.muzzle(host, _muz);
    _aim.copy(w.aimDir);
    // input blocked (a menu): no presses; a player's grip drops (ALT reads up), an agent's grip keeps hanging
    const fire = armed && w.fireHeld();
    const alt = armed && w.altHeld();
    const firePress = fire && !this.fireWas;
    const fireRelease = !fire && this.fireWas;
    this.fireWas = fire;
    const altPress = alt && !this.altWas;
    this.altWas = alt;
    if (ctx.input.pressed('gravitygun.far')) this.nudge(GG.holdStep * 2);

    if (this.pendingPerson.tries > 0) this.retryPerson();

    const g = this.grip;
    if (g) {
      if (!alt && !g.latched) {
        this.drop('released');
        return;
      }
      if (altPress && g.latched) g.latched = false; // the player took over: release ALT drops it
      const s = ctx.input.state as { boost?: boolean; run?: boolean };
      this.spinNow = this.spinOn || (armed && !!(s.boost || s.run));
      if (firePress) this.charge = 0;
      if (fire && this.charge >= 0) this.charge = Math.min(GG.maxChargeS, this.charge + dt);
      if (fireRelease && this.charge >= 0) {
        this.throw(host, this.charge);
        return;
      }
      this.hold(host, dt);
      this.state = 'holding';
      return;
    }
    this.charge = -1;
    this.spinNow = false;
    // seek: the beam reaches out while ALT is held (10 Hz picks); without ALT the candidate only highlights (5 Hz)
    this.seekT -= dt;
    if (this.seekT <= 0) {
      this.seekT = 1 / Math.max(1, alt ? GG.seekHz : GG.seekHz * 0.5);
      this.seek(host);
    }
    if (alt) {
      this.state = 'seeking';
      this.beamLen = Math.min(this.reach, this.beamLen + GG.beamSpeed * dt);
      const c = this.cand;
      if (c.type !== 'none' && this.beamLen >= c.dist) {
        if (c.type === 'anchored') {
          if (this.clock - this.toastT > 2) {
            this.toastT = this.clock;
            ctx.events.emit('toast', { text: '🧲 anchored to the world', ms: 1200 });
            this.sound.fizz();
          }
          this.stats.anchored++;
          c.type = 'none';
        } else this.grab(host, c, false);
      }
    } else {
      this.state = 'idle';
      this.beamLen = 0;
      if (firePress) this.punt(host);
    }
  }

  postStep(dt: number): void {
    this.uproot.postStep(dt);
    const g = this.grip;
    if (g && !g.person && g.animal < 0) {
      const b = this.bodyOf(g.body);
      if (b) {
        g.prev.copy(g.cur);
        const t = b.translation(_rt);
        g.cur.set(t.x, t.y, t.z);
      }
    }
    for (const r of this.thrown) {
      const b = this.bodyOf(r.body);
      if (!b) continue;
      r.prev.copy(r.cur);
      const t = b.translation(_rt);
      r.cur.set(t.x, t.y, t.z);
    }
  }

  private bodyOf(h: number): RAPIER_T.RigidBody | null {
    if (!(h >= 0)) return null;
    const w = this.ctx.physics.world;
    if (!w) return null;
    try {
      return w.getRigidBody(h) ?? null;
    } catch {
      return null;
    }
  }

  /** The beam leaves the host's gun mount (foot / hero: the right hand; heli: the first mount). */
  private muzzle(host: WeaponHost, out: THREE.Vector3): THREE.Vector3 {
    const ms = host.mounts;
    let m = ms[0];
    for (let i = 0; i < ms.length; i++) if (ms[i].name.startsWith('gun')) { m = ms[i]; break; }
    if (m) out.copy(m.local).applyMatrix4(host.object.matrixWorld);
    else out.setFromMatrixPosition(host.object.matrixWorld);
    return out;
  }

  // ───────────────────────────── seek ─────────────────────────────
  /** One pick along the aim: the first body / person / sky plane within reach (thin ray, then an assist ball). */
  private seek(host: WeaponHost): void {
    const { ctx } = this;
    const w = this.weapons!;
    const c = this.cand;
    c.type = 'none';
    c.body = c.collider = c.rag = c.animal = -1;
    c.sky = null;
    c.promo = null;
    // start where the aim line passes the muzzle (third person: never the player's own back)
    const along = Math.max(0, _o.copy(_muz).sub(w.aimOrigin).dot(_aim));
    _o.copy(w.aimOrigin).addScaledVector(_aim, along);
    const reach = this.reach;
    const hit = w.hs.cast(_o, _aim, reach, host.excludeBody ?? null, false, RAY_GROUPS);
    let best = hit ? hit.distance : Infinity;
    if (hit && hit.collider >= 0 && this.classify(hit.collider, hit.body, c)) {
      c.point.copy(hit.point);
      c.dist = _muz.distanceTo(hit.point);
    }
    // people (standing NPCs + C03 bodies): a person in front of what the ray hit wins
    const pr = ctx.npcs.personRay?.(_o, _aim, Math.min(best, reach), 0.25) ?? null;
    if (pr && pr.distance < best) {
      best = pr.distance;
      c.type = 'person';
      c.rag = pr.ragdoll;
      c.body = -1;
      c.sky = null;
      c.point.copy(pr.point);
      c.dist = _muz.distanceTo(pr.point);
    }
    // X07-b: animals (C05 herds: no colliders, a sphere per animal) in front of anything else
    const ap = this.apick;
    if (this.animals.ray(_o, _aim, Math.min(best, reach), 0.35, ap) && ap.dist < best) {
      best = ap.dist;
      c.type = 'animal';
      c.animal = ap.i;
      c.herd = this.animals.herdOf(ap.i);
      c.body = -1;
      c.sky = null;
      c.promo = null;
      c.point.copy(ap.point);
      c.dist = _muz.distanceTo(ap.point);
    }
    const found = c.type as Target['type'] as string;
    if (found === 'body' || found === 'person' || found === 'animal' || found === 'promote') return;
    // assist: a fat ball along the ray finds the car you almost pointed at (static world not included)
    const world = ctx.physics.world;
    if (!world) return;
    if (!this.ball) this.ball = new RAPIER.Ball(GG.assistRadius);
    else this.ball.radius = GG.assistRadius;
    _rt.x = _o.x;
    _rt.y = _o.y;
    _rt.z = _o.z;
    _rv.x = _aim.x;
    _rv.y = _aim.y;
    _rv.z = _aim.z;
    let sh: RAPIER_T.ColliderShapeCastHit | null = null;
    try {
      sh = world.castShape(_rt, _rot, _rv, this.ball, 0, Math.min(best, reach), false, undefined, BODY_GROUPS, undefined, host.excludeBody ?? undefined);
    } catch {
      sh = null;
    }
    if (!sh) return;
    const col = sh.collider;
    const tmp = c.type;
    if (this.classify(col.handle, col.parent(), c)) {
      const toi = sh.time_of_impact;
      c.point.copy(_o).addScaledVector(_aim, toi);
      const b = col.parent();
      if (b) {
        const t = b.translation(_rt);
        c.point.set(t.x, t.y, t.z);
      }
      c.dist = _muz.distanceTo(c.point);
    } else c.type = tmp;
  }

  /** What a collider is to the beam: a grabbable body (incl. sky planes / wakeable traffic), a person, or anchored. */
  private classify(collider: number, body: RAPIER_T.RigidBody | null, c: Target): boolean {
    const { ctx } = this;
    const tag = ctx.physics.tagOf(collider);
    c.collider = collider;
    c.sky = null;
    if (tag?.kind === 'npc') {
      c.type = 'person';
      c.rag = -1;
      c.body = -1;
      return true;
    }
    const sky = missileSystem(ctx)?.traffic.byCollider(collider) ?? null;
    if (sky && !sky.gone) {
      c.type = 'body';
      c.sky = sky;
      c.body = body ? body.handle : -1;
      return c.body >= 0;
    }
    if (body && (body.isDynamic() || body.isKinematic())) {
      if (this.grip && body.handle === this.grip.body) return false;
      c.type = 'body';
      c.body = body.handle;
      return true;
    }
    // X07-b: fixed things the beam can rip loose — scatter trees (uprooted), heavy props (signs, lamps, city trees)
    c.promo = null;
    if (this.uproot.isTree(collider)) c.promo = 'tree';
    else if (tag?.kind === 'staticProp' && isPropTag(tag) && body && ctx.props.topple) c.promo = 'prop';
    if (c.promo) {
      c.type = 'promote';
      c.body = body ? body.handle : -1;
      return true;
    }
    c.type = 'anchored';
    c.body = -1;
    return true;
  }

  // ───────────────────────────── grab ─────────────────────────────
  /** Take hold of the candidate. latched = an agent grab (no ALT needed). */
  grab(host: WeaponHost, c: Target, latched: boolean): boolean {
    const { ctx } = this;
    if (c.type === 'person') return this.grabPerson(host, c.rag, c.point, latched);
    if (c.type === 'animal') return this.grabAnimal(c.animal, c.herd, latched);
    if (c.type === 'promote' && !this.promote(c)) {
      this.toast('🧲 anchored to the world');
      this.stats.anchored++;
      c.type = 'none';
      return false;
    }
    if (c.type !== 'body') return false;
    let b = this.bodyOf(c.body);
    if (!b) return false;
    // sky planes: an intact plane below 400 m stops flying (marked hit) and hangs from the beam
    const ms = missileSystem(ctx);
    if (c.sky && ms) {
      const p = c.sky;
      if (!p.hit) {
        const t = b.translation(_rt);
        const agl = t.y - ctx.world.groundHeightAt(t.x, t.z);
        if (agl > GG.skyMaxAgl) {
          this.toast(`🧲 too high: ${Math.round(agl)} m (below ${GG.skyMaxAgl} m)`);
          c.type = 'none';
          return false;
        }
        ms.traffic.markHit(p);
        ctx.events.emit('toast', { text: '🧲 You caught an airliner. Its engines scream.', ms: 2200 });
      }
      ms.traffic.held.add(p.id);
      b = ms.traffic.body(p) ?? b;
    }
    if (b.isKinematic()) {
      // traffic cars are kinematic until something wakes them (V01 / R04 traffic.wake)
      let ok = false;
      try {
        ok = !!ctx.features.traffic?.wake(c.collider);
      } catch {
        ok = false;
      }
      if (!ok || !b.isDynamic()) {
        this.toast('🧲 anchored to the world');
        this.stats.anchored++;
        c.type = 'none';
        return false;
      }
    }
    if (!b.isDynamic()) {
      this.toast('🧲 anchored to the world');
      this.stats.anchored++;
      c.type = 'none';
      return false;
    }
    if (this.grip) this.drop('regrab');
    // it was flying from an earlier throw: hand its CCD back first
    for (let i = this.thrown.length - 1; i >= 0; i--) if (this.thrown[i].body === b.handle) this.endThrown(i);
    const mass = Math.max(1, b.mass() || 1000);
    const radius = this.radiusOf(b, mass, c.sky);
    const heavy = THREE.MathUtils.clamp(Math.log(mass / GG.lightMass) / Math.log(GG.heavyMass / GG.lightMass), 0, 1);
    const tag = ctx.physics.tagOf(c.collider);
    const kind: GrabKind = this.uproot.logOf(b.handle) ? 'tree' : c.sky || tag?.kind === 'plane' ? 'plane' : tag?.kind === 'wreck' || tag?.kind === 'debris' ? 'piece' : mass > 6000 ? 'truck' : mass >= 500 ? 'car' : mass > 5 ? 'prop' : 'thing';
    const t = b.translation(_rt);
    const g: Grip = {
      kind, person: false, body: b.handle, rag: -1, sky: c.sky, animal: -1, herd: -1, mass, radius, heavy,
      linDamp: b.linearDamping(), angDamp: b.angularDamping(), grav: b.gravityScale(), ccd: b.isCcdEnabled(),
      t: 0, latched, prev: new THREE.Vector3(t.x, t.y, t.z), cur: new THREE.Vector3(t.x, t.y, t.z),
    };
    this.grip = g;
    b.setAngularDamping(GG.holdAngDamping);
    b.setGravityScale(0, true);
    b.enableCcd(true);
    // the hold distance: where it is now, pulled in to at most default + 8 m (a car plucked from 100 m flies to you)
    const d = _muz.distanceTo(_p.set(t.x, t.y, t.z)) - radius;
    this.holdDist = THREE.MathUtils.clamp(d, GG.holdMin, Math.min(GG.holdMax, GG.holdDefault + 8));
    // the lift: a wobble off the ground (light things hop, heavy ones heave)
    const lin = b.linvel(_rv);
    _imp.x = 0;
    _imp.y = (3.5 - 1.5 * heavy) * mass;
    _imp.z = 0;
    if (lin.y < 2) b.applyImpulse(_imp, true);
    const tq = mass * radius * radius * 0.4 * (1.2 - heavy * 0.6);
    _imp.x = (Math.random() - 0.5) * tq;
    _imp.y = (Math.random() - 0.5) * tq * 0.5;
    _imp.z = (Math.random() - 0.5) * tq;
    b.applyTorqueImpulse(_imp, true);
    this.afterGrab(g, _p.set(t.x, t.y, t.z));
    return true;
  }

  private afterGrab(g: Grip, at: THREE.Vector3): void {
    const { ctx } = this;
    this.state = 'holding';
    this.charge = -1;
    this.beamLen = 0;
    this.cand.type = 'none';
    this.stats.grabs++;
    this.settle.t0 = this.clock;
    this.settle.max = 0;
    this.settle.settled = -1;
    this.settle.done = false;
    this.sound.grab(g.heavy);
    ctx.events.emit('gravitygun.grab', { kind: g.kind, mass: g.mass });
    // dust where it leaves the ground
    const gy = ctx.world.groundHeightAt(at.x, at.z);
    if (at.y - gy < g.radius + 1.5) ctx.fx.dust(_p2.set(at.x, gy + 0.3, at.z), Math.min(1.6, 0.5 + g.heavy * 1.4 + g.radius * 0.1));
    if (g.heavy > 0.35) ctx.cameraRig.shake(0.15 + g.heavy * 0.35, 0.35);
    ctx.events.emit('vibrate', { pattern: [18] });
  }

  /** A person: their C03 body (an NPC hit by the beam is knocked loose first) steered by the pelvis. */
  private grabPerson(host: WeaponHost, rag: number, point: THREE.Vector3, latched: boolean): boolean {
    const { ctx } = this;
    const R = ctx.ragdolls;
    if (!R?.pin) {
      this.toast('🧲 people slip through (ragdolls off)');
      return false;
    }
    let id = rag >= 0 && R.alive(rag) ? rag : -1;
    if (id < 0) id = R.nearest(point.x, point.y, point.z, 0.8, this.rh);
    if (id < 0) {
      // knock the NPC loose (zero velocity, a small hop): the C03 body appears this step or the next
      ctx.npcs.ragdollHit?.(point.x, point.y, point.z, 0.9, 0, 2.5, 0);
      id = R.nearest(point.x, point.y, point.z, 1.6, this.rh);
    }
    if (id < 0) {
      this.pendingPerson.tries = 8;
      this.pendingPerson.point.copy(point);
      this.pendingPerson.latched = latched;
      this.cand.type = 'none';
      return false;
    }
    void host;
    if (this.grip) this.drop('regrab');
    const p = R.pelvisOf(id, _p) ?? _p.copy(point);
    const g: Grip = {
      kind: 'person', person: true, body: -1, rag: id, sky: null, animal: -1, herd: -1, mass: 70, radius: 0.6, heavy: 0,
      linDamp: 0, angDamp: 0, grav: 1, ccd: false, t: 0, latched,
      prev: new THREE.Vector3().copy(p), cur: new THREE.Vector3().copy(p),
    };
    this.grip = g;
    this.holdDist = THREE.MathUtils.clamp(_muz.distanceTo(p) - 0.6, GG.holdMin, GG.holdDefault);
    this.afterGrab(g, p);
    return true;
  }

  /** X07-b: a C05 animal — popped into its ragdoll (or a tumble) and steered by its centre. */
  private grabAnimal(i: number, herd: number, latched: boolean): boolean {
    const A = this.animals;
    const inf = A.info(i);
    if (!inf || A.herdOf(i) !== herd) return false;
    if (!A.alive(i, herd) && !A.lift(i)) return false;
    const p = A.pointOf(i, herd, _p);
    if (!p) return false;
    if (this.grip) this.drop('regrab');
    for (let k = this.flying.length - 1; k >= 0; k--) if (this.flying[k].i === i) this.flying.splice(k, 1);
    const heavy = THREE.MathUtils.clamp(Math.log(inf.mass / GG.lightMass) / Math.log(GG.heavyMass / GG.lightMass), 0, 1);
    const g: Grip = {
      kind: 'animal', person: false, body: -1, rag: -1, sky: null, animal: i, herd, mass: inf.mass, radius: inf.radius, heavy,
      linDamp: 0, angDamp: 0, grav: 1, ccd: false, t: 0, latched,
      prev: new THREE.Vector3().copy(p), cur: new THREE.Vector3().copy(p),
    };
    this.grip = g;
    this.holdDist = THREE.MathUtils.clamp(_muz.distanceTo(p) - inf.radius, GG.holdMin, GG.holdDefault + 4);
    this.afterGrab(g, p);
    if (this.clock - this.toastT > 2) {
      this.toastT = this.clock;
      this.ctx.events.emit('toast', { text: `${inf.icon} ${inf.name.toUpperCase()} LEVITATED`, ms: 1300 });
    }
    return true;
  }

  /**
   * X07-b: rip a fixed thing loose so the grab can take it — a scatter tree is uprooted (Uproot: a new dynamic body),
   * a heavy prop (sign, lamp, city tree) snaps off its base (T5 hook `props.topple`). c becomes a 'body' target.
   */
  private promote(c: Target): boolean {
    const { ctx } = this;
    _d.copy(_muz).sub(c.point).setY(0);
    if (_d.lengthSq() < 1e-6) _d.set(0, 0, 1);
    _d.normalize();
    if (c.promo === 'tree') {
      const b = this.uproot.uproot(c.collider, _d);
      if (!b) return false;
      c.type = 'body';
      c.body = b.handle;
      c.promo = null;
      this.sound.rip(true, 0.7);
      ctx.cameraRig.shake(0.3, 0.45);
      ctx.events.emit('vibrate', { pattern: [30, 20, 40] });
      return true;
    }
    if (c.promo === 'prop') {
      const tag = ctx.physics.tagOf(c.collider);
      const id = tag?.id;
      if (typeof id !== 'number' || !ctx.props.topple?.(id, _d, GG.ripKick)) return false;
      const b = this.bodyOf(c.body);
      if (!b || !b.isDynamic()) return false;
      c.type = 'body';
      c.promo = null;
      const t = b.translation(_rt);
      const gy = ctx.world.groundHeightAt(t.x, t.z);
      _p.set(t.x, Number.isFinite(gy) ? gy + 0.2 : t.y, t.z);
      const wood = tag!.material === 'foliage' || tag!.material === 'wood';
      this.sound.rip(wood, 0.3);
      if (!wood) ctx.fx.sparks(_p, UP, 0.9);
      ctx.fx.dust(_p, 0.9, wood ? 0x7a5a3a : 0xb8b0a4);
      ctx.damage?.debris?.burst(_p, { count: 8, size: 0.25, look: wood ? 'dirt' : 'concrete', velocity: _v.set(0, 5, 0), speed: 4 });
      ctx.cameraRig.shake(0.12, 0.25);
      return true;
    }
    return false;
  }

  private retryPerson(): void {
    const pp = this.pendingPerson;
    pp.tries--;
    const R = this.ctx.ragdolls;
    const w = this.weapons;
    if (!R || !w?.host) {
      pp.tries = 0;
      return;
    }
    const id = R.nearest(pp.point.x, pp.point.y, pp.point.z, 2.2, this.rh);
    if (id >= 0) {
      pp.tries = 0;
      this.grabPerson(w.host, id, pp.point, pp.latched);
    }
  }

  /** Bounding radius from the body's colliders (cuboids / balls / capsules), sky planes from their span. */
  private radiusOf(b: RAPIER_T.RigidBody, mass: number, sky: SkyPlane | null): number {
    if (sky) {
      const dims = sky.visual.dims;
      return Math.max(4, Math.max(dims.span, dims.length) * 0.5);
    }
    let r = 0;
    const bt = b.translation(_rt);
    const bx = bt.x, by = bt.y, bz = bt.z;
    const n = b.numColliders();
    for (let i = 0; i < n; i++) {
      const c = b.collider(i);
      if (!c) continue;
      const ct = c.translation();
      const off = len3(ct.x - bx, ct.y - by, ct.z - bz);
      let e = 0;
      const st = c.shapeType();
      if (st === RAPIER.ShapeType.Cuboid || st === RAPIER.ShapeType.RoundCuboid) {
        const h = c.halfExtents(_he);
        e = h ? len3(h.x, h.y, h.z) : 1;
      } else if (st === RAPIER.ShapeType.Ball) e = c.radius();
      else if (st === RAPIER.ShapeType.Capsule || st === RAPIER.ShapeType.Cylinder || st === RAPIER.ShapeType.Cone) e = c.halfHeight() + c.radius();
      else e = Math.cbrt(mass / 250);
      r = Math.max(r, off + e);
    }
    return THREE.MathUtils.clamp(r || Math.cbrt(mass / 250), 0.3, 40);
  }

  // ───────────────────────────── hold ─────────────────────────────
  private hold(host: WeaponHost, dt: number): void {
    const g = this.grip!;
    const { ctx } = this;
    g.t += dt;
    host.velocity(_hv);
    if (_hv.lengthSq() > 1e6) _hv.setScalar(0);
    // the hold point: muzzle + aim · (d + r)
    _t.copy(_muz).addScaledVector(_aim, this.holdDist + g.radius);
    if (g.person) {
      const R = ctx.ragdolls;
      if (!R?.pin || !R.pin(g.rag, _t.x, _t.y, _t.z, GG.personRate, GG.personMaxV)) {
        this.drop('lost');
        return;
      }
      const p = R.pelvisOf(g.rag, _p);
      if (p) {
        g.prev.copy(g.cur);
        g.cur.copy(p);
      }
      return;
    }
    if (g.animal >= 0) {
      const spin = this.spinNow ? GG.animalSpin : 0;
      if (!this.animals.pin(g.animal, g.herd, _t, _hv, GG.animalRate, GG.animalMaxV, spin ? _aim : null, spin)) {
        this.drop('lost');
        return;
      }
      const p = this.animals.pointOf(g.animal, g.herd, _p);
      if (p) {
        g.prev.copy(g.cur);
        g.cur.copy(p);
      }
      return;
    }
    let b = this.bodyOf(g.body);
    if (!b) b = this.recover(g);
    if (!b || !b.isDynamic()) {
      this.drop('lost');
      return;
    }
    if (g.sky) {
      g.sky.hitT = 0;
      if (g.sky.gone) g.sky = null;
    }
    const t = b.translation(_rt);
    const v = b.linvel(_rv);
    const k = g.heavy;
    const w = GG.omegaLight + (GG.omegaHeavy - GG.omegaLight) * k;
    const z = GG.zetaLight + (GG.zetaHeavy - GG.zetaLight) * k;
    _a.set(
      w * w * (_t.x - t.x) - 2 * z * w * (v.x - _hv.x),
      w * w * (_t.y - t.y) - 2 * z * w * (v.y - _hv.y),
      w * w * (_t.z - t.z) - 2 * z * w * (v.z - _hv.z),
    );
    const al = _a.length();
    if (al > GG.accelMax) _a.multiplyScalar(GG.accelMax / al);
    const J = g.mass * dt;
    _imp.x = _a.x * J;
    _imp.y = _a.y * J;
    _imp.z = _a.z * J;
    b.applyImpulse(_imp, true);
    // spin about the aim axis (heavy bodies turn slower)
    const av = b.angvel(_ra);
    if (this.spinNow) {
      b.setAngularDamping(GG.spinDamping);
      const want = GG.spinRate * (1 - k * (1 - GG.spinHeavyK));
      const cur = av.x * _aim.x + av.y * _aim.y + av.z * _aim.z;
      const dw = THREE.MathUtils.clamp(want - cur, -10 * dt, 10 * dt);
      const I = 0.4 * g.mass * g.radius * g.radius * 0.5;
      _imp.x = _aim.x * I * dw;
      _imp.y = _aim.y * I * dw;
      _imp.z = _aim.z * I * dw;
      b.applyTorqueImpulse(_imp, true);
    } else b.setAngularDamping(GG.holdAngDamping);
    // settle log (acceptance: overshoot / settle time)
    const err = len3(_t.x - t.x, _t.y - t.y, _t.z - t.z);
    const S = this.settle;
    if (!S.done) {
      if (g.t > 0.3) S.max = Math.max(S.max, err);
      if (err < 1) {
        if (S.settled < 0) S.settled = g.t;
        else if (g.t - S.settled > 0.5) {
          S.done = true;
          this.stats.settleS = Math.round(S.settled * 100) / 100;
          this.stats.overshoot = Math.round(S.max * 100) / 100;
        }
      } else S.settled = -1;
    }
  }

  /** The held body split / was replaced (a sky plane breaking up): the biggest piece near where it was. */
  private recover(g: Grip): RAPIER_T.RigidBody | null {
    const world = this.ctx.physics.world;
    if (!world) return null;
    if (g.sky && !g.sky.gone) {
      const b = missileSystem(this.ctx)?.traffic.body(g.sky) ?? null;
      if (b) {
        g.body = b.handle;
        return b;
      }
    }
    if (!this.ball) this.ball = new RAPIER.Ball(1);
    this.ball.radius = Math.max(2, g.radius * 0.8);
    _rt.x = g.cur.x;
    _rt.y = g.cur.y;
    _rt.z = g.cur.z;
    let best: RAPIER_T.RigidBody | null = null;
    let bestM = 0;
    try {
      world.intersectionsWithShape(_rt, _rot, this.ball, (col) => {
        const b = col.parent();
        if (b && b.isDynamic()) {
          const m = b.mass();
          if (m > bestM) {
            bestM = m;
            best = b;
          }
        }
        return true;
      }, undefined, BODY_GROUPS);
    } catch {
      best = null;
    }
    const nb = best as RAPIER_T.RigidBody | null;
    if (!nb) return null;
    g.body = nb.handle;
    g.mass = Math.max(1, bestM);
    g.linDamp = nb.linearDamping();
    g.angDamp = nb.angularDamping();
    g.grav = nb.gravityScale();
    g.ccd = nb.isCcdEnabled();
    nb.setGravityScale(0, true);
    nb.enableCcd(true);
    return nb;
  }

  // ───────────────────────────── release ─────────────────────────────
  /** Let go: damping, gravity and CCD back to what they were. */
  drop(reason: string): void {
    this.pendingPerson.tries = 0;
    const g = this.grip;
    this.cand.type = 'none';
    this.beamLen = 0;
    this.charge = -1;
    if (!g) {
      this.state = 'idle';
      return;
    }
    this.grip = null;
    this.state = 'idle';
    this.restore(g, false);
    this.stats.drops++;
    if (reason !== 'regrab') this.sound.drop();
  }

  private restore(g: Grip, keepCcd: boolean): void {
    const ms = missileSystem(this.ctx);
    if (g.sky && ms) ms.traffic.held.delete(g.sky.id);
    if (g.person || g.animal >= 0) return;
    const b = this.bodyOf(g.body);
    if (!b) return;
    b.setLinearDamping(g.linDamp);
    b.setAngularDamping(g.angDamp);
    b.setGravityScale(g.grav, true);
    if (!keepCcd) b.enableCcd(g.ccd);
    this.stats.restored = `damping ${round2(b.angularDamping())} (was ${round2(g.angDamp)}), gravity ×${round2(b.gravityScale())}, ccd ${b.isCcdEnabled() ? 'on' : 'off'}${keepCcd ? ` (thrown: back to ${g.ccd ? 'on' : 'off'} after ${GG.thrownS} s)` : ''}`;
  }

  /** FIRE: the held thing leaves along the aim (or at the agent's target) at 83…167 m/s by the charge (0…2 s). */
  throw(host: WeaponHost, chargeS: number): void {
    const { ctx } = this;
    const g = this.grip;
    if (!g) return;
    const k = THREE.MathUtils.clamp(chargeS / GG.maxChargeS, 0, 1);
    const speed = GG.throwMin + (GG.throwMax - GG.throwMin) * k;
    host.velocity(_hv);
    if (_hv.lengthSq() > 1e6) _hv.setScalar(0);
    // direction: the aim, or the agent's target (a touch of loft for the drop over the distance)
    _d.copy(_aim);
    const from = g.cur;
    if (!Number.isNaN(this.throwAt.x)) {
      const o = ctx.origin.offset;
      _d.set(this.throwAt.x - o.x - from.x, this.throwAt.y - from.y, this.throwAt.z - o.z - from.z);
      const dist = _d.length();
      if (dist > 1) {
        _d.multiplyScalar(1 / dist);
        const tof = dist / speed;
        _d.y += (0.5 * 9.81 * tof * tof) / Math.max(1, dist);
        _d.normalize();
      } else _d.copy(_aim);
      this.throwAt.set(NaN, NaN, NaN);
    }
    this.grip = null;
    this.state = 'idle';
    this.charge = -1;
    this.beamLen = 0;
    this.stats.throws++;
    this.stats.lastThrowSpeed = Math.round(speed);
    if (g.person) {
      ctx.ragdolls?.fling?.(g.rag, _hv.x + _d.x * speed, _hv.y + _d.y * speed, _hv.z + _d.z * speed, GG.throwSpin);
    } else if (g.animal >= 0) {
      if (this.animals.fling(g.animal, g.herd, _hv.x + _d.x * speed, _hv.y + _d.y * speed, _hv.z + _d.z * speed, GG.throwSpin * 2)) {
        this.flying.push({ i: g.animal, herd: g.herd, t: 0, mass: g.mass, radius: g.radius, charge: chargeS, hits: 0, prev: new THREE.Vector3().copy(g.cur), cur: new THREE.Vector3().copy(g.cur) });
        if (this.flying.length > 8) this.flying.shift();
      }
    } else {
      const b = this.bodyOf(g.body);
      if (b) {
        this.restore(g, true);
        _imp.x = _hv.x + _d.x * speed;
        _imp.y = _hv.y + _d.y * speed;
        _imp.z = _hv.z + _d.z * speed;
        b.setLinvel(_imp, true);
        if (!this.spinNow) {
          const s = GG.throwSpin * (1 - g.heavy * 0.6);
          _imp.x = (Math.random() - 0.5) * 2 * s;
          _imp.y = (Math.random() - 0.5) * 2 * s;
          _imp.z = (Math.random() - 0.5) * 2 * s;
          b.setAngvel(_imp, true);
        }
        b.enableCcd(true);
        this.thrown.push({
          body: b.handle, kind: g.kind, mass: g.mass, radius: g.radius, charge: chargeS, t: 0,
          vx: _hv.x + _d.x * speed, vy: _hv.y + _d.y * speed, vz: _hv.z + _d.z * speed, ccd: g.ccd, cool: 0.1, punches: 0,
          prev: new THREE.Vector3().copy(g.cur), cur: new THREE.Vector3().copy(g.cur),
        });
        if (this.thrown.length > 12) this.endThrown(0);
      }
    }
    this.sound.throw(k);
    ctx.events.emit('gravitygun.throw', { kind: g.kind, speed, charge: k });
    ctx.cameraRig.shake(0.12 + 0.35 * k, 0.3);
    if (k > 0.9) {
      // the sonic crack: F15's vapour cone + boom, a breath of slow motion
      _v.set(_d.x * speed, _d.y * speed, _d.z * speed);
      ctx.events.emit('sonicBoom', { position: g.cur.clone(), velocity: _v.clone() });
      if (!ctx.agent && !ctx.engine.filming) {
        ctx.game.holdTimeScale('gravitygun.crack', 0.35);
        this.slowT = 0.35;
      }
      ctx.fx.dust(g.cur, 1.2);
    }
  }

  /** FIRE with nothing held: a gravity punt (Δv along the aim to the body under the crosshair). */
  private punt(host: WeaponHost): void {
    const c = this.cand;
    const { ctx } = this;
    if (c.type === 'person') {
      ctx.npcs.ragdollHit?.(c.point.x, c.point.y, c.point.z, 1.2, _aim.x * GG.puntDv, 4 + _aim.y * GG.puntDv, _aim.z * GG.puntDv);
    } else if (c.type === 'animal') {
      // a gravity punt sends the cow over the barn
      const k = GG.puntDv * 0.8;
      if (this.animals.herdOf(c.animal) !== c.herd || !this.animals.lift(c.animal, _aim.x * k, 6 + Math.max(0, _aim.y) * k, _aim.z * k)) return;
    } else if (c.type === 'body') {
      if (c.sky) return;
      const b = this.bodyOf(c.body);
      if (!b) return;
      if (b.isKinematic()) {
        try {
          ctx.features.traffic?.wake(c.collider);
        } catch {
          /* traffic off */
        }
      }
      if (!b.isDynamic()) return;
      const m = Math.max(1, b.mass());
      const dv = GG.puntDv * Math.sqrt(Math.min(4, 1500 / m));
      _imp.x = _aim.x * dv * m;
      _imp.y = (_aim.y + 0.25) * dv * m;
      _imp.z = _aim.z * dv * m;
      b.applyImpulse(_imp, true);
    } else return;
    void host;
    this.sound.throw(0.2);
    ctx.fx.sparks(c.point, _n.copy(_aim).negate(), 0.6);
    ctx.cameraRig.shake(0.1, 0.15);
  }

  // ───────────────────────────── thrown bodies: impacts ─────────────────────────────
  private stepThrown(dt: number): void {
    if (this.flying.length) this.stepFlying(dt);
    for (let i = this.thrown.length - 1; i >= 0; i--) {
      const r = this.thrown[i];
      const b = this.bodyOf(r.body);
      if (!b) {
        this.thrown.splice(i, 1);
        continue;
      }
      r.t += dt;
      if (r.cool > 0) r.cool -= dt;
      const v = b.linvel(_rv);
      const ps = len3(r.vx, r.vy, r.vz);
      const sp = len3(v.x, v.y, v.z);
      const dv = len3(v.x - r.vx, v.y - r.vy, v.z - r.vz);
      if (r.cool <= 0 && dv > GG.impactDv && sp < ps - GG.impactDv * 0.5) this.impact(r, b, dv, ps);
      else {
        r.vx = v.x;
        r.vy = v.y;
        r.vz = v.z;
      }
      if (r.t > GG.thrownS) this.endThrown(i);
    }
  }

  /** X07-b: thrown animals have no collider — sweep each step's path against the static world for impacts. */
  private stepFlying(dt: number): void {
    const A = this.animals;
    const hs = this.weapons?.hs;
    for (let k = this.flying.length - 1; k >= 0; k--) {
      const f = this.flying[k];
      f.t += dt;
      const p = A.pointOf(f.i, f.herd, _p);
      if (!p || f.t > GG.thrownS) {
        this.flying.splice(k, 1);
        continue;
      }
      f.prev.copy(f.cur);
      f.cur.copy(p);
      const v = A.velocityOf(f.i, f.herd, _v);
      if (!v || !hs || f.hits >= 3) continue;
      const sp = v.length();
      if (sp < GG.animalImpactV) continue;
      _d.copy(v).multiplyScalar(1 / sp);
      const hit = hs.cast(f.prev, _d, sp * dt + f.radius, null, false, WORLD_GROUPS);
      if (!hit) continue;
      f.hits++;
      this.animalImpact(f, hit.point, hit.normal, v, sp, hit.collider, hit.tag?.kind ?? null);
    }
  }

  private animalImpact(f: Flying, at: THREE.Vector3, n: THREE.Vector3, v: THREE.Vector3, sp: number, col: number, tagKind: string | null): void {
    const { ctx } = this;
    const dp = Math.min(GG.impactDpMax, (0.5 * f.mass * sp * sp) / GG.impactJPerDp);
    _c.copy(at);
    _d.copy(v).multiplyScalar(1 / sp);
    const chargeK = Math.min(1, f.charge / GG.maxChargeS);
    ctx.damage?.apply({
      position: _c, radius: f.radius + 1.5 + chargeK, impulse: Math.min(30, sp * 0.3), kind: 'impact',
      source: 'gravitygun.animal', damage: dp, dir: _d, velocity: v, collider: col >= 0 ? col : undefined,
    });
    ctx.npcs.ragdollHit?.(_c.x, _c.y, _c.z, f.radius + 1.5, v.x * 0.3, 4, v.z * 0.3);
    ctx.fx.dust(_c, Math.min(1.8, 0.6 + dp / 1500), 0x9a8a70);
    this.animals.thud(_c.x, _c.y, _c.z, Math.min(1, sp / 30));
    const camD = ctx.engine.camera.position.distanceTo(_c);
    ctx.cameraRig.shake(Math.min(0.5, (dp / 2500) * (40 / (40 + camD))), 0.3);
    this.stats.impacts++;
    this.stats.lastImpactDp = Math.round(dp);
    this.stats.lastImpactKind = `animal → ${tagKind ?? 'ground'}`;
    // the cow cannon: fully charged it goes THROUGH a wall (blasts along its path), else it bounces off
    const punch = f.charge >= GG.punchCharge && (tagKind === 'building' || tagKind === 'staticProp' || tagKind === 'misc');
    if (punch) {
      this.stats.punches++;
      const dmg = ctx.damage;
      if (dmg) {
        for (let k = 1; k <= 2; k++) {
          _s.copy(_c).addScaledVector(_d, 5 * k);
          dmg.schedule({ position: _s.clone(), radius: f.radius + 2.5, impulse: 15, kind: 'impact', source: 'gravitygun.punch', damage: dp * 0.7, dir: _d.clone() }, 0.04 * k);
        }
      }
      ctx.fx.glassShards(_c, 16);
    } else this.animals.bounce(f.i, f.herd, n, 0.25);
    ctx.events.emit('gravitygun.impact', { kind: 'animal', position: _c, speed: sp, dp, punched: punch });
  }

  private endThrown(i: number): void {
    const r = this.thrown[i];
    const b = this.bodyOf(r.body);
    if (b) b.enableCcd(r.ccd);
    this.thrown.splice(i, 1);
  }

  private impact(r: Thrown, b: RAPIER_T.RigidBody, dv: number, preSpeed: number): void {
    const { ctx } = this;
    r.cool = 0.12;
    const t = b.translation(_rt);
    _p.set(t.x, t.y, t.z);
    _d.set(r.vx, r.vy, r.vz);
    if (preSpeed > 0.1) _d.multiplyScalar(1 / preSpeed);
    const E = 0.5 * r.mass * dv * dv;
    const dp = Math.min(GG.impactDpMax, E / GG.impactJPerDp);
    let punched = false;
    if (dp >= 8) {
      // what did it hit? a short ray along the old path (building / structure = the punch-through candidate)
      const w = this.weapons;
      _o.copy(_p).addScaledVector(_d, -r.radius - 1.5);
      const hit = w?.hs.cast(_o, _d, r.radius * 2 + 6, b, false, WORLD_GROUPS) ?? null;
      const col = hit ? hit.collider : -1;
      const tagKind = hit?.tag?.kind ?? null;
      _c.copy(_p).addScaledVector(_d, r.radius * 0.6);
      _v.set(r.vx, r.vy, r.vz);
      const chargeK = Math.min(1, r.charge / GG.maxChargeS);
      ctx.damage?.apply({
        position: _c, radius: r.radius + 1.5 + 2 * chargeK, impulse: Math.min(40, dv * 0.5), kind: 'impact',
        source: 'gravitygun.throw', damage: dp, dir: _d, velocity: _v, collider: col >= 0 ? col : undefined,
      });
      // people in the way go flying
      ctx.npcs.ragdollHit?.(_c.x, _c.y, _c.z, r.radius + 1.5, r.vx * 0.35, 4 + Math.abs(r.vy) * 0.2, r.vz * 0.35);
      ctx.fx.sparks(_c, _n.copy(_d).negate(), Math.min(1.5, dv / 50));
      ctx.fx.dust(_c, Math.min(1.8, 0.4 + dp / 1500));
      const camD = ctx.engine.camera.position.distanceTo(_c);
      ctx.cameraRig.shake(Math.min(0.6, (dp / 3000) * (40 / (40 + camD))), 0.35);
      this.stats.impacts++;
      this.stats.lastImpactDp = Math.round(dp);
      this.stats.lastImpactKind = tagKind ?? 'body';
      // fully charged: it punches straight through the ground floor (velocity kept, blasts along the path)
      if (r.charge >= GG.punchCharge && r.punches < 3 && r.t < 1.6 && (tagKind === 'building' || tagKind === 'staticProp' || tagKind === 'misc')) {
        punched = true;
        r.punches++;
        this.stats.punches++;
        const keep = GG.punchKeep;
        _imp.x = r.vx * keep;
        _imp.y = r.vy * keep;
        _imp.z = r.vz * keep;
        b.setLinvel(_imp, true);
        r.vx = _imp.x;
        r.vy = _imp.y;
        r.vz = _imp.z;
        const dmg = ctx.damage;
        if (dmg) {
          for (let k = 1; k <= 3; k++) {
            _s.copy(_c).addScaledVector(_d, 6 * k);
            dmg.schedule({ position: _s.clone(), radius: r.radius + 3, impulse: 20, kind: 'impact', source: 'gravitygun.punch', damage: dp * 0.8, dir: _d.clone() }, 0.04 * k);
          }
        }
        ctx.fx.glassShards(_c, 24);
        ctx.events.emit('gravitygun.impact', { kind: r.kind, position: _c, speed: preSpeed, dp, punched });
        return;
      }
    }
    ctx.events.emit('gravitygun.impact', { kind: r.kind, position: _p, speed: preSpeed, dp, punched });
    const v = b.linvel(_rv);
    r.vx = v.x;
    r.vy = v.y;
    r.vz = v.z;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(_dt: number, alpha?: number): void {
    this.uproot.update(alpha ?? this.weapons?.frameAlpha ?? 1);
    // hum: seeking soft, holding by weight, charge raises it
    const lvl = this.grip ? 0.7 + (this.charge > 0 ? 0.3 : 0) : this.state === 'seeking' ? 0.35 : 0;
    this.sound.humTo(lvl, this.grip && this.charge > 0 ? Math.min(1, this.charge / GG.maxChargeS) : 0, this.grip?.heavy ?? 0);
  }

  uiUpdate(realDt: number): void {
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('gravitygun.crack', null);
    }
    if (!this.altEl) this.hookAltSlide();
  }

  // ───────────────────────────── beam (X01 tracer batch: 0 extra draw calls) ─────────────────────────────
  private render(T: Tracers, now: number): void {
    const w = this.weapons;
    const host = w?.host;
    const alpha = w?.frameAlpha ?? 1;
    // thrown: a motion-blur streak behind charged throws
    for (const r of this.thrown) {
      if (r.t > 1.4 || r.charge < 0.4) continue;
      _p.lerpVectors(r.prev, r.cur, alpha);
      _v.subVectors(r.cur, r.prev);
      const l = _v.length();
      if (l < 0.05) continue;
      _v.multiplyScalar(1 / l);
      const fade = 1 - r.t / 1.4;
      const k = Math.min(1, r.charge / GG.maxChargeS);
      T.streak(_p.x, _p.y, _p.z, _v.x, _v.y, _v.z, Math.min(60, l * 60 * 0.25), r.radius * (0.8 + k), 0.6 * fade, 1.6 * fade * (0.6 + k), 2.2 * fade);
    }
    for (const f of this.flying) {
      if (f.t > 1.2 || f.charge < 0.4) continue;
      _p.lerpVectors(f.prev, f.cur, alpha);
      _v.subVectors(f.cur, f.prev);
      const l = _v.length();
      if (l < 0.05) continue;
      _v.multiplyScalar(1 / l);
      const fade = 1 - f.t / 1.2;
      T.streak(_p.x, _p.y, _p.z, _v.x, _v.y, _v.z, Math.min(50, l * 15), f.radius, 0.6 * fade, 1.6 * fade, 2.2 * fade);
    }
    if (!host || !this.armed) return;
    this.muzzle(host, _muz);
    const aim = w!.aimDir;
    const g = this.grip;
    const flick = 0.85 + 0.15 * Math.sin(now * 53) * Math.sin(now * 31);
    if (g) {
      _p.lerpVectors(g.prev, g.cur, alpha);
      const ck = this.charge > 0 ? Math.min(1, this.charge / GG.maxChargeS) : 0;
      this.curve(T, _muz, aim, _p, now, 1 + ck * 1.8, 1 - ck * 0.55, flick);
      // the object glows; the charge tightens into a white core
      const pulse = 0.75 + 0.25 * Math.sin(now * 9);
      T.sprite(_p.x, _p.y, _p.z, g.radius * (1.9 - ck * 0.6) * pulse, 0.12, 0.55 + ck * 0.6, 0.8 + ck * 0.5, now * 0.7);
      T.sprite(_muz.x, _muz.y, _muz.z, 0.55 + ck * 0.5, 0.6 + ck, 1.8 + ck, 2.4 + ck, now * 3);
      if (ck > 0.95) T.sprite(_muz.x, _muz.y, _muz.z, 1.6 * flick, 1.2, 1.6, 2.2, -now * 5);
      return;
    }
    const c = this.cand;
    let has = false;
    if (c.type === 'body') {
      const b = this.bodyOf(c.body);
      if (b) {
        const t = b.translation(_rt);
        _p.set(t.x, t.y, t.z);
        has = true;
      }
    } else if (c.type === 'person') {
      if (c.rag >= 0 && this.ctx.ragdolls?.pelvisOf(c.rag, _p)) has = true;
      else {
        _p.copy(c.point);
        has = true;
      }
    } else if (c.type === 'animal' || c.type === 'promote') {
      _p.copy(c.point);
      has = true;
    }
    if (has) {
      // highlight: four motes circling what the beam would take
      const rr = c.type === 'person' ? 0.8 : c.type === 'animal' ? 1.3 : 1.6;
      for (let i = 0; i < 4; i++) {
        const a = now * 2.4 + i * Math.PI * 0.5;
        T.sprite(_p.x + Math.cos(a) * rr, _p.y + 0.4 * Math.sin(now * 3 + i), _p.z + Math.sin(a) * rr, 0.32, 0.25, 1.3, 1.8);
      }
      T.sprite(_p.x, _p.y, _p.z, rr * 1.4, 0.05, 0.25, 0.35, now);
    }
    if (this.state === 'seeking' && this.beamLen > 0.5) {
      // the beam reaching out
      const len = has ? Math.min(this.beamLen, _muz.distanceTo(_p)) : this.beamLen;
      _p2.copy(_muz).addScaledVector(aim, len);
      T.beam(_p2.x, _p2.y, _p2.z, aim.x, aim.y, aim.z, len, 0.05, 0.4 * flick, 1.5 * flick, 2.1 * flick);
      T.beam(_p2.x, _p2.y, _p2.z, aim.x, aim.y, aim.z, len, 0.22, 0.04, 0.22, 0.32);
      T.sprite(_p2.x, _p2.y, _p2.z, 0.7 * flick, 0.4, 1.4, 2);
      T.sprite(_muz.x, _muz.y, _muz.z, 0.4, 0.5, 1.6, 2.2, now * 3);
    }
  }

  /** The held beam: a quadratic curve muzzle → object bending toward the aim (it sags when heavy things lag), a
   * bright core + a soft sheath in 24 segments and a double helix of motes flowing in toward the gun. */
  private curve(T: Tracers, a: THREE.Vector3, aim: THREE.Vector3, b: THREE.Vector3, now: number, bright: number, width: number, flick: number): void {
    const dist = a.distanceTo(b);
    _c.copy(a).addScaledVector(aim, dist * 0.55);
    const N = 24;
    _r1.copy(a);
    // a side vector for the helix
    _n.copy(b).sub(a);
    if (_n.lengthSq() < 1e-6) return;
    _n.normalize();
    _s.crossVectors(_n, UP);
    if (_s.lengthSq() < 1e-4) _s.set(1, 0, 0);
    _s.normalize();
    _t.crossVectors(_s, _n).normalize();
    for (let i = 1; i <= N; i++) {
      const u = i / N;
      const iu = 1 - u;
      _r2.set(
        iu * iu * a.x + 2 * iu * u * _c.x + u * u * b.x,
        iu * iu * a.y + 2 * iu * u * _c.y + u * u * b.y,
        iu * iu * a.z + 2 * iu * u * _c.z + u * u * b.z,
      );
      _d.subVectors(_r2, _r1);
      const l = _d.length();
      if (l > 1e-4) {
        _d.multiplyScalar(1 / l);
        const wob = 1 + 0.25 * Math.sin(now * 22 - u * 14);
        T.beam(_r2.x, _r2.y, _r2.z, _d.x, _d.y, _d.z, l, 0.07 * width * wob, 0.45 * bright * flick, 1.5 * bright * flick, 2.1 * bright * flick);
        if (i % 2 === 0) T.beam(_r2.x, _r2.y, _r2.z, _d.x, _d.y, _d.z, l * 2, 0.34 * width, 0.035 * bright, 0.2 * bright, 0.3 * bright);
      }
      _r1.copy(_r2);
    }
    // helix motes flowing from the object into the gun
    const M = 10;
    for (let j = 0; j < M; j++) {
      const u = 1 - ((now * 0.9 + j / M) % 1);
      const iu = 1 - u;
      const x = iu * iu * a.x + 2 * iu * u * _c.x + u * u * b.x;
      const y = iu * iu * a.y + 2 * iu * u * _c.y + u * u * b.y;
      const z = iu * iu * a.z + 2 * iu * u * _c.z + u * u * b.z;
      const ang = now * 7 + u * 18 + (j & 1) * Math.PI;
      const rad = (0.18 + 0.25 * Math.sin(u * Math.PI)) * width;
      const cs = Math.cos(ang) * rad, sn = Math.sin(ang) * rad;
      T.sprite(x + _s.x * cs + _t.x * sn, y + _s.y * cs + _t.y * sn, z + _s.z * cs + _t.z * sn, 0.16 + 0.1 * bright, 0.3 * bright, 1.2 * bright, 1.8 * bright);
    }
  }

  // ───────────────────────────── agent / commands ─────────────────────────────
  /** Grab something specific now (agent): no beam travel, held without ALT until throw / drop. */
  grabTarget(what: string, id?: number): string {
    const { ctx } = this;
    const w = this.weapons;
    if (!w) return 'error: weapons off';
    if (w.current?.id !== GRAVITY_ID) w.select(GRAVITY_ID);
    const host = w.host;
    if (!host) return 'error: no weapon host (be on foot, the hero or in a heli: "become foot")';
    if (w.current?.id !== GRAVITY_ID) return `error: the gravity gun is not in the ${host.kind} loadout (on foot, hero, heli)`;
    host.object.updateMatrixWorld(true);
    this.muzzle(host, _muz);
    this.reach = this.reachFor(host.kind);
    const reach = this.reach * 2.5;
    const c = this.cand;
    c.type = 'none';
    c.sky = null;
    c.rag = -1;
    c.body = -1;
    c.animal = -1;
    c.promo = null;
    const ms = missileSystem(ctx);
    if (what === 'plane' || id !== undefined) {
      let best: SkyPlane | null = null;
      let bd = Infinity;
      if (id !== undefined) best = ms?.traffic.byId(id) ?? null;
      else for (const p of ms?.traffic.planes ?? []) {
        if (p.gone || !ms!.traffic.body(p)) continue;
        const d = p.pos.distanceTo(_muz);
        if (d < bd) {
          bd = d;
          best = p;
        }
      }
      if (!best || best.gone) return id !== undefined ? `error: no sky plane #${id} (real tier: "traffic" lists them)` : 'error: no real sky plane around ("traffic" / "skytraffic" spawn some)';
      const b = ms!.traffic.body(best);
      if (!b) return 'error: that plane has no body (split?)';
      const d = best.pos.distanceTo(_muz);
      if (d > Math.max(reach, 600)) return `error: #${best.id} is ${Math.round(d)} m away (reach ${Math.round(this.reach)} m; fly closer)`;
      c.type = 'body';
      c.sky = best;
      c.body = b.handle;
      c.collider = b.numColliders() ? b.collider(0).handle : -1;
      c.point.copy(best.pos);
    } else if (what === 'person') {
      const R = ctx.ragdolls;
      const pid = R ? R.nearest(_muz.x, _muz.y, _muz.z, 8, this.rh) : -1;
      if (pid >= 0) {
        c.type = 'person';
        c.rag = pid;
        c.point.copy(this.rh.point);
      } else {
        const fx = _aim.copy(w.aimDir).x, fz = _aim.z;
        const d = ctx.npcs.nearestPerson?.(_muz.x, _muz.y - 1, _muz.z, reach, fx, fz, -2, _p) ?? -1;
        if (d < 0) return 'error: nobody within reach ("ragdoll here 10 8" puts people in front of you)';
        c.type = 'person';
        c.point.set(_p.x, _p.y + 1, _p.z);
      }
    } else if (what === 'animal' || what.startsWith('animal:')) {
      const sp = what.startsWith('animal:') ? what.slice(7) : null;
      if (!this.animals.ready) return 'error: animals are off (C05)';
      const i = this.animals.nearest(_muz, Math.max(reach, 150), sp);
      if (i < 0) return `error: no ${sp ?? 'animal'} within ${Math.round(Math.max(reach, 150))} m ("herd add cow" / "farm here" puts some near you)`;
      c.type = 'animal';
      c.animal = i;
      c.herd = this.animals.herdOf(i);
      const h = this.animals.herds()!;
      c.point.set(h.x[i], h.y[i] + 0.8, h.z[i]);
    } else if (what === 'tree' || what === 'sign') {
      if (!this.nearestStatic(what, reach)) return `error: no ${what === 'tree' ? 'standing tree (forest pine / round tree / palm, or a city tree prop)' : 'sign / lamp / post'} within ${Math.round(reach)} m`;
    } else {
      const found = this.nearestBody(what, reach);
      if (!found) return `error: no ${what === 'any' ? 'body' : what} within ${Math.round(reach)} m`;
    }
    c.dist = _muz.distanceTo(c.point);
    const ok = this.grab(host, c, true);
    if (!ok) return this.pendingPerson.tries > 0 ? 'grabbing: knocking them loose…' : 'error: could not grab it (anchored or gone)';
    const g = this.grip!;
    if (g.animal >= 0) {
      const inf = this.animals.info(g.animal);
      return `grabbed a ${inf?.name ?? 'animal'} (${Math.round(g.mass)} kg) at ${Math.round(c.dist)} m: it flails in the beam; hold ${Math.round(this.holdDist)} m`;
    }
    return `grabbed ${g.kind}${g.sky ? ` #${g.sky.id}` : ''} (${Math.round(g.mass)} kg, r ${round2(g.radius)} m) at ${Math.round(c.dist)} m; hold ${Math.round(this.holdDist)} m (allow 1–2 s to settle)`;
  }

  /** Nearest dynamic / wakeable body of a kind within r of the muzzle → this.cand. */
  private nearestBody(what: string, r: number): boolean {
    const { ctx } = this;
    const world = ctx.physics.world;
    if (!world) return false;
    if (!this.ball) this.ball = new RAPIER.Ball(r);
    this.ball.radius = r;
    _rt.x = _muz.x;
    _rt.y = _muz.y;
    _rt.z = _muz.z;
    const host = this.weapons?.host;
    const own = host?.excludeBody?.handle;
    let best = -1, bestCol = -1;
    let bd = Infinity;
    const seen = new Set<number>();
    try {
      world.intersectionsWithShape(_rt, _rot, this.ball, (col) => {
        const b = col.parent();
        if (!b || seen.has(b.handle) || b.handle === own) return true;
        seen.add(b.handle);
        if (!(b.isDynamic() || b.isKinematic())) return true;
        const m = b.mass();
        const tag = ctx.physics.tagOf(col.handle);
        const k = tag?.kind;
        if (k === 'npc' || k === 'player') return true;
        let ok = false;
        if (what === 'car') ok = (m >= 500 && m <= 6000 && k !== 'wreck' && k !== 'plane') || k === 'parkedCar';
        else if (what === 'truck') ok = m > 6000 && k !== 'wreck' && k !== 'plane';
        else if (what === 'piece') ok = k === 'wreck' || k === 'debris' || (k === 'plane' && !missileSystem(ctx)?.traffic.byCollider(col.handle));
        else if (what === 'prop') ok = m < 500 && k !== 'wreck';
        else ok = true;
        if (!ok) return true;
        const t = b.translation(_ra);
        const d = len3(t.x - _muz.x, t.y - _muz.y, t.z - _muz.z);
        if (d < bd) {
          bd = d;
          best = b.handle;
          bestCol = col.handle;
        }
        return true;
      }, undefined, BODY_GROUPS);
    } catch {
      return false;
    }
    if (!(best >= 0)) return false;
    const b = this.bodyOf(best);
    if (!b) return false;
    const c = this.cand;
    c.type = 'body';
    c.body = best;
    c.collider = bestCol;
    c.sky = missileSystem(ctx)?.traffic.byCollider(bestCol) ?? null;
    const t = b.translation(_rt);
    c.point.set(t.x, t.y, t.z);
    return true;
  }

  /** X07-b: the nearest fixed tree ('tree': scatter trunks + foliage props) or sign / lamp / post ('sign': other heavy
   * props) within r of the muzzle → this.cand as a 'promote' target. */
  private nearestStatic(what: 'tree' | 'sign', r: number): boolean {
    const { ctx } = this;
    const world = ctx.physics.world;
    if (!world) return false;
    if (!this.ball) this.ball = new RAPIER.Ball(r);
    this.ball.radius = r;
    _rt.x = _muz.x;
    _rt.y = _muz.y;
    _rt.z = _muz.z;
    let bestCol = -1, bd = Infinity;
    let promo: 'tree' | 'prop' | null = null;
    try {
      world.intersectionsWithShape(_rt, _rot, this.ball, (col) => {
        const h = col.handle;
        const tag = ctx.physics.tagOf(h);
        if (tag?.kind !== 'staticProp') return true;
        let p: 'tree' | 'prop' | null = null;
        if (this.uproot.isTree(h)) p = what === 'tree' ? 'tree' : null;
        else if (isPropTag(tag) && col.parent() && ctx.props.topple) {
          const foliage = tag.material === 'foliage' || tag.material === 'wood';
          if (what === 'tree' ? foliage : !foliage) p = 'prop';
        }
        if (!p) return true;
        const t = col.translation();
        const d = len3(t.x - _muz.x, t.y - _muz.y, t.z - _muz.z);
        if (d < bd) {
          bd = d;
          bestCol = h;
          promo = p;
          _p2.set(t.x, t.y, t.z);
        }
        return true;
      }, undefined, WORLD_GROUPS);
    } catch {
      return false;
    }
    if (bestCol < 0 || !promo) return false;
    const c = this.cand;
    const col = world.getCollider(bestCol);
    const b = col?.parent() ?? null;
    c.type = 'promote';
    c.promo = promo;
    c.collider = bestCol;
    c.body = b ? b.handle : -1;
    c.point.copy(_p2);
    return true;
  }

  /** Agent throw: at an ABSOLUTE point (x, y, z) or along the aim (null), charge 0..2 s. */
  throwNow(at: THREE.Vector3 | null, chargeS: number): string {
    const w = this.weapons;
    const host = w?.host;
    if (!this.grip || !host) return 'error: nothing held ("grab nearest car" first)';
    if (at) this.throwAt.copy(at);
    else this.throwAt.set(NaN, NaN, NaN);
    host.object.updateMatrixWorld(true);
    this.muzzle(host, _muz);
    _aim.copy(w!.aimDir);
    const kind = this.grip.kind;
    this.throw(host, THREE.MathUtils.clamp(chargeS, 0, GG.maxChargeS));
    return `threw the ${kind} at ${this.stats.lastThrowSpeed} m/s (${Math.round(this.stats.lastThrowSpeed * 3.6)} km/h, charge ${round2(chargeS)} s)${at ? ' toward the target' : ' along the aim'}`;
  }

  /** The nearest building (X01 target source) → ABSOLUTE centre. */
  nearestBuilding(out: THREE.Vector3): string | null {
    const w = this.weapons;
    if (!w) return null;
    const from = this.grip ? this.grip.cur : (w.host?.object.getWorldPosition(_p2) ?? this.ctx.engine.camera.position);
    const list: WeaponTarget[] = [];
    w.targets(from, 400, list);
    let best: WeaponTarget | null = null;
    let bd = Infinity;
    for (const t of list) {
      if (t.kind !== 'building' && t.kind !== 'structure') continue;
      const d = t.pos.distanceTo(from);
      if (d < bd && d > 8) {
        bd = d;
        best = t;
      }
    }
    if (!best) return null;
    const o = this.ctx.origin.offset;
    out.set(best.pos.x + o.x, Math.max(from.y - 2, best.pos.y - best.radius * 0.6, this.ctx.world.groundHeightAt(best.pos.x, best.pos.z) + 3), best.pos.z + o.z);
    return best.label || 'the nearest building';
  }

  private toast(text: string): void {
    if (this.clock - this.toastT < 1.5) return;
    this.toastT = this.clock;
    this.ctx.events.emit('toast', { text, ms: 1400 });
    this.sound.fizz();
  }

  info(): GravityInfo {
    const g = this.grip;
    let held: GravityInfo['held'] = null;
    if (g) {
      _t.copy(_muz).addScaledVector(_aim, this.holdDist + g.radius);
      const b = g.person || g.animal >= 0 ? null : this.bodyOf(g.body);
      const v = b ? b.linvel(_rv) : g.animal >= 0 ? this.animals.velocityOf(g.animal, g.herd, _v) : null;
      held = {
        kind: g.kind, mass: Math.round(g.mass), radius: round2(g.radius), distance: round2(g.cur.distanceTo(_muz)), holdDistance: round2(this.holdDist),
        offset: round2(g.cur.distanceTo(_t)), speed: v ? round2(len3(v.x, v.y, v.z)) : 0, spin: this.spinNow || this.spinOn,
        charge: round2(Math.max(0, this.charge)), t: round2(g.t), sky: g.sky ? g.sky.id : null,
      };
    }
    const c = this.cand;
    return {
      state: this.state, armed: this.armed, host: this.hostKind, reach: this.reach,
      candidate: c.type === 'none' ? null : c.type === 'body' ? (c.sky ? `plane #${c.sky.id}` : 'body') : c.type === 'promote' ? `${c.promo} (rips loose)` : c.type === 'animal' ? (this.animals.info(c.animal)?.name ?? 'animal') : c.type,
      held, thrown: this.thrown.length + this.flying.length, uprooted: this.uproot.uprooted, last: { ...this.stats },
    };
  }

  dispose(): void {
    this.drop('dispose');
    for (let i = this.thrown.length - 1; i >= 0; i--) this.endThrown(i);
    this.flying.length = 0;
    this.uproot.dispose();
    for (const f of this.offs) f();
    this.offs = [];
    this.spinBtn?.remove();
    this.ctx.game.holdTimeScale('gravitygun.crack', null);
    this.sound.dispose();
  }
}

/** A collider tagged by the city props (PropPhysics: id = item index, data = { prop }), not some other staticProp. */
function isPropTag(tag: { id?: number; data?: unknown }): boolean {
  const d = tag.data;
  return typeof tag.id === 'number' && !!d && typeof d === 'object' && 'prop' in d && !('scatterCol' in d);
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
