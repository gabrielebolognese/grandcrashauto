import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DamageInput } from '../damage/types';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import { missileSystem } from '../weapons/compat';
import { POWER_ACTION } from '../god/GodMenu';
import { playerBody } from '../god-strings/Ends';
import { ST, sizeRadius, type DomeSize } from './config';
import { GHOST, Look, SLOTS } from './Look';
import { StasisSound } from './Sound';

export const DROP_ACTION = 'stasis.drop';
/** Slot capacity (ST.total is clamped to it). */
const CAP = 320;
const KINEMATIC = RAPIER.RigidBodyType.KinematicPositionBased;
const DYNAMIC = RAPIER.RigidBodyType.Dynamic;
const CFE = RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS;
const QUERY = groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
const AIM = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE);

export interface DomeInfo {
  id: number;
  /** ABSOLUTE centre. */
  ax: number;
  ay: number;
  az: number;
  r: number;
  bodies: number;
  fireballs: number;
  /** Stored kinetic energy (J) of everything inside (stored velocity + loads) and the held blast reach (m). */
  energy: number;
  reach: number;
  age: number;
  popping: boolean;
}

export interface StasisApi {
  /** Live domes (a fresh list per call). */
  readonly domes: DomeInfo[];
  /** Radius of the next dome (m). */
  readonly radius: number;
  freezeMe: boolean;
  /** Drop a dome at a LOCAL point (r default = the current size). Report text ("error: …" on failure). */
  drop(at: THREE.Vector3, r?: number, opts?: { around?: boolean; quiet?: boolean }): string;
  /** Pop one dome (id), the nearest to the camera ('near') or all. */
  pop(id: number | 'all' | 'near', opts?: { quiet?: boolean; instant?: boolean }): string;
  /** Stored energy (J) of a dome (-1 = no such dome). */
  stored(id: number): number;
  setRadius(r: number): string;
  /** D01 / F01 pre-hook: a blast whose LOCAL centre is inside a live dome is swallowed (true) and held as a fireball. */
  swallow(p: THREE.Vector3, reach: number, impulse: number, fireball: number, source: string): boolean;
  /** Load every frozen body within r of a LOCAL point with Δv (m/s) along (dx, dy, dz) (0 = away from the point). */
  hit(p: THREE.Vector3, r: number, dv: number, dx: number, dy: number, dz: number): number;
}

interface Dome {
  id: number;
  slot: number;
  x: number;
  y: number;
  z: number;
  r: number;
  ball: RAPIER_T.Ball;
  age: number;
  pollT: number;
  /** Real clock time the pop starts (NaN = not asked). */
  popAt: number;
  /** Real seconds since the pop started (-1 = live). */
  popT: number;
  quiet: boolean;
  bodies: number;
  flash: number;
  born: number;
  // the held fireball (merged blasts)
  fbN: number;
  fbX: number;
  fbY: number;
  fbZ: number;
  fbW: number;
  fbReach: number;
  fbR: number;
  fbMax: number;
  fbImp: number;
  fbPulse: number;
  energy: number;
}

const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _v = { x: 0, y: 0, z: 0 };
const _nt = { x: 0, y: 0, z: 0 };
const _nr = { x: 0, y: 0, z: 0, w: 1 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _cen = { x: 0, y: 0, z: 0 };
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _p = new THREE.Vector3();

/**
 * T2-N08 · Stasis domes: the system. A dome polls its sphere at 10 Hz; every dynamic body newly inside becomes a slot
 * (stored linear / angular velocity, a Δv accumulator, mass) and turns KinematicPositionBased, crawling at stored
 * velocity × `crawl` (eased in over the outer shell, so things fly in and thicken to a stop). Rams (contact-force
 * events on the frozen colliders), D01 hits and outside explosions load the accumulator; blasts whose centre is
 * inside are SWALLOWED (F01 / D01 pre-hook) and hang as one merged fireball. Pop = a release wave from the centre
 * (Dynamic again, stored v + loads), the held fireball goes off through fx.blast, shell shards, F02 ring, hit-stop +
 * slow-mo + a director cut when it is big. Cleanup / dispose / leaving release everything quietly.
 */
export class Stasis implements FeatureSystem, StasisApi {
  readonly name = 'stasis';
  private readonly list: Dome[] = [];
  private serial = 0;
  radius = ST.radius;
  freezeMe = ST.freezeMe;
  readonly look: Look;
  readonly sound: StasisSound;
  private readonly phone: boolean;
  private clock = 0;
  private time = 0;
  // ── frozen slots ──
  private readonly hnd = new Float64Array(CAP).fill(NaN);
  private readonly dom = new Int32Array(CAP);
  private readonly sv = new Float32Array(CAP * 3);
  private readonly sw = new Float32Array(CAP * 3);
  private readonly acc = new Float32Array(CAP * 3);
  private readonly mass = new Float32Array(CAP);
  private readonly rad = new Float32Array(CAP);
  private readonly easeT = new Float32Array(CAP);
  private readonly easeD = new Float32Array(CAP);
  private readonly pulse = new Float32Array(CAP);
  private readonly hits = new Uint16Array(CAP);
  private readonly sky = new Int32Array(CAP).fill(-1);
  private readonly relAt = new Float32Array(CAP).fill(-1);
  private hi = 0;
  private frozen = 0;
  private readonly bodySlot = new Map<number, number>();
  private readonly colSlot = new Map<number, number>();
  private readonly colFlags = new Map<number, number>();
  private readonly colThr = new Map<number, number>();
  // ── poll scratch ──
  private readonly qCols: Float64Array;
  private qN = 0;
  private readonly qCap: number;
  private readonly qCb = (c: RAPIER_T.Collider): boolean => {
    this.qCols[this.qN++] = c.handle;
    return this.qN < this.qCap;
  };
  private readonly cand: number[] = [];
  private readonly candScore = new Map<number, number>();
  private readonly byScore = (a: number, b: number): number => (this.candScore.get(a) ?? 0) - (this.candScore.get(b) ?? 0);
  // ── state ──
  private releasing = 0;
  private slowT = -1;
  private stopT = -1;
  private tickT = 0;
  private tickK = 0;
  private lost = 0;
  private released = 0;
  // ── input ──
  private keyDown = false;
  private keyT = 0;
  private keyUsed = false;
  private padDown = false;
  private padT = 0;
  private padUsed = false;
  private chip: HTMLDivElement | null = null;
  private chipT = 0;
  private chipSig = '';
  private readonly offs: (() => void)[] = [];
  private readonly onWheel = (e: WheelEvent) => this.wheel(e);
  private readonly holdSky: SkyCtrl = () => {
    /* held in stasis: our crawl moves the (kinematic) body */
  };

  constructor(readonly ctx: GameContext) {
    this.phone = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
    if (this.phone) this.radius = Math.min(this.radius, ST.sizeL);
    this.qCap = Math.max(64, Math.min(2048, ST.pollCap | 0));
    this.qCols = new Float64Array(this.qCap + 1);
    const low = ctx.quality.level === 'low';
    this.look = new Look(ctx, CAP, this.phone || low ? 0 : Math.max(0, ST.motes | 0), this.phone ? ST.shardsPhone : ST.shards);
    this.sound = new StasisSound(ctx);
    ctx.input.registerAction(DROP_ACTION, {
      label: 'Stasis dome: drop / pop (Shift = around you, hold = pop all, wheel = size)',
      keys: ['Digit8'],
      modes: 'all',
    });
    ctx.ui.addButton({
      id: 'stasis.pop',
      slot: 'context',
      label: 'POP',
      icon: '💥',
      modes: 'all',
      priority: 25,
      touchOnly: true,
      visible: () => this.liveCount() > 0,
      onPress: () => this.toast(this.pop('near')),
    });
  }

  init(): void {
    const ctx = this.ctx;
    this.look.init();
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
      ev.on('physicsBudget.cleanup', () => this.releaseAll()),
      ev.on('contact', (e) => this.onContact(e.h1, e.h2, e.force, e.dir.x, e.dir.y, e.dir.z)),
      ev.on('explosion', (e) => this.onExplosion(e.position, e.radius, e.force)),
      ev.on('damage.hit', (e) => this.onDamage(e.input)),
    );
    window.addEventListener('wheel', this.onWheel, { capture: true, passive: false });
  }

  // ─────────────────────────────── API ───────────────────────────────
  get domes(): DomeInfo[] {
    const o = this.ctx.origin.offset;
    return this.list.map((d) => ({
      id: d.id,
      ax: Math.round(d.x + o.x),
      ay: Math.round(d.y),
      az: Math.round(d.z + o.z),
      r: Math.round(d.r),
      bodies: d.bodies,
      fireballs: d.fbN,
      energy: Math.round(this.energyOf(d)),
      reach: Math.round(d.fbReach),
      age: Math.round(d.age * 10) / 10,
      popping: d.popT >= 0 || d.popAt === d.popAt,
    }));
  }

  private liveCount(): number {
    let n = 0;
    for (const d of this.list) if (d.popT < 0 && !(d.popAt === d.popAt)) n++;
    return n;
  }

  setRadius(r: number): string {
    const max = this.phone ? ST.sizeL : ST.sizeXL;
    this.radius = THREE.MathUtils.clamp(r, ST.minRadius, max);
    this.chipT = 1.6;
    return `⏸ dome size ${Math.round(this.radius)} m`;
  }

  setSize(s: DomeSize): string {
    return this.setRadius(sizeRadius(s));
  }

  get sizeName(): DomeSize {
    const r = this.radius;
    return r <= (ST.sizeS + ST.sizeM) / 2 ? 'S' : r <= (ST.sizeM + ST.sizeL) / 2 ? 'M' : r <= (ST.sizeL + ST.sizeXL) / 2 ? 'L' : 'XL';
  }

  stored(id: number): number {
    const d = this.list.find((x) => x.id === id);
    return d ? this.energyOf(d) : -1;
  }

  drop(at: THREE.Vector3, r = this.radius, opts?: { around?: boolean; quiet?: boolean }): string {
    if (!Number.isFinite(at.x) || !Number.isFinite(at.y) || !Number.isFinite(at.z)) return 'error: no point there';
    const maxR = this.phone ? ST.sizeL : ST.sizeXL;
    r = THREE.MathUtils.clamp(Number.isFinite(r) ? r : this.radius, ST.minRadius, maxR);
    const maxD = Math.max(1, Math.min(SLOTS, this.phone ? ST.maxDomesPhone : ST.maxDomes));
    // over the cap: the oldest live dome pops (now: its slot is needed)
    while (this.list.length >= maxD) {
      let old: Dome | null = null;
      for (const d of this.list) if (!old || d.born < old.born) old = d;
      if (!old) break;
      this.finishPop(old, false); // a real pop (blasts, loads), all at once: its slot is needed now
    }
    let slot = 0;
    for (; slot < SLOTS; slot++) if (!this.list.some((d) => d.slot === slot)) break;
    if (slot >= SLOTS) return 'error: no free dome';
    const d: Dome = {
      id: ++this.serial,
      slot,
      x: at.x,
      y: at.y,
      z: at.z,
      r,
      ball: new RAPIER.Ball(r),
      age: 0,
      pollT: 0,
      popAt: NaN,
      popT: -1,
      quiet: false,
      bodies: 0,
      flash: 1,
      born: this.clock,
      fbN: 0,
      fbX: at.x,
      fbY: at.y,
      fbZ: at.z,
      fbW: 0,
      fbReach: 0,
      fbR: 0,
      fbMax: 0,
      fbImp: 0,
      fbPulse: 0,
      energy: 0,
    };
    this.list.push(d);
    this.poll(d);
    if (!opts?.quiet) this.sound.drop();
    this.used();
    this.ctx.events.emit('stasis.dropped', { id: d.id, position: _a.set(d.x, d.y, d.z), radius: r });
    this.ctx.events.emit('vibrate', { pattern: [20, 30, 20] });
    return `⏸ dome #${d.id} · ${Math.round(r)} m${opts?.around ? ' around you' : ''} · ${d.bodies} frozen · 8 / 💥 POP lets go`;
  }

  pop(id: number | 'all' | 'near', opts?: { quiet?: boolean; instant?: boolean }): string {
    const live = this.list.filter((d) => d.popT < 0 && !(d.popAt === d.popAt));
    if (!live.length) return 'error: no dome to pop';
    let pick: Dome[];
    if (id === 'all') pick = live;
    else if (id === 'near') {
      const cam = this.ctx.engine.camera.getWorldPosition(_a);
      let best: Dome | null = null;
      let bd = Infinity;
      for (const d of live) {
        const dd = Math.max(0, len3(d.x - cam.x, d.y - cam.y, d.z - cam.z) - d.r);
        if (dd < bd) {
          bd = dd;
          best = d;
        }
      }
      pick = best ? [best] : [];
    } else pick = live.filter((d) => d.id === id);
    if (!pick.length) return `error: no dome #${id}`;
    let bodies = 0;
    let fb = 0;
    for (const d of pick) {
      bodies += d.bodies;
      fb += d.fbN;
      d.quiet = !!opts?.quiet;
      if (opts?.quiet || opts?.instant) this.startPop(d);
      else d.popAt = this.clock + ST.anticipation;
    }
    if (!opts?.quiet && !opts?.instant) this.sound.suck(ST.anticipation);
    this.used();
    return `💥 pop ${pick.length === 1 ? `#${pick[0].id}` : `${pick.length} domes`}: ${bodies} thing${bodies === 1 ? '' : 's'}${fb ? ` + ${fb} held blast${fb === 1 ? '' : 's'}` : ''} let go`;
  }

  swallow(p: THREE.Vector3, reach: number, impulse: number, fireball: number, source: string): boolean {
    if (this.releasing > 0 || !this.list.length || source === 'stasis') return false;
    if (!p || !Number.isFinite(p.x + p.y + p.z)) return false;
    let d: Dome | null = null;
    for (const x of this.list) {
      if (x.popT >= 0 || x.popAt === x.popAt) continue;
      const dd = len3(p.x - x.x, p.y - x.y, p.z - x.z);
      if (dd < x.r) {
        d = x;
        break;
      }
    }
    if (!d) return false;
    reach = Math.max(1, Number.isFinite(reach) ? reach : 8);
    const R = fireball > 0 && Number.isFinite(fireball) ? fireball : reach / 2.5;
    const w = reach * reach;
    d.fbX = (d.fbX * d.fbW + p.x * w) / (d.fbW + w);
    d.fbY = (d.fbY * d.fbW + p.y * w) / (d.fbW + w);
    d.fbZ = (d.fbZ * d.fbW + p.z * w) / (d.fbW + w);
    d.fbW += w;
    d.fbMax = Math.max(d.fbMax, reach);
    const cap = ST.fireballCap * d.fbMax;
    d.fbReach = Math.min(cap, Math.sqrt(d.fbReach * d.fbReach + w));
    d.fbR = Math.min(ST.fireballCap * Math.max(R, d.fbR), Math.sqrt(d.fbR * d.fbR + R * R));
    d.fbImp = Math.max(d.fbImp, Number.isFinite(impulse) ? impulse : 0);
    d.fbN++;
    d.fbPulse = 1;
    d.flash = Math.max(d.flash, 0.35);
    this.sound.swallow();
    this.ctx.fx.flash?.(p.x, p.y, p.z, Math.min(20000, 1500 * (R / 6) ** 2), 5, Math.max(30, R * 10));
    return true;
  }

  hit(p: THREE.Vector3, r: number, dv: number, dx: number, dy: number, dz: number): number {
    let n = 0;
    const w = this.ctx.physics.world;
    for (let i = 0; i < this.hi; i++) {
      if (!(this.hnd[i] === this.hnd[i])) continue;
      const b = w.getRigidBody(this.hnd[i]);
      if (!b) continue;
      const t = b.translation(_t);
      const ex = t.x - p.x, ey = t.y - p.y, ez = t.z - p.z;
      const d = len3(ex, ey, ez);
      if (d > r + this.rad[i]) continue;
      const f = 1 - Math.max(0, d - this.rad[i]) / Math.max(1, r);
      if (dx === 0 && dy === 0 && dz === 0) {
        const k = 1 / Math.max(0.01, d);
        this.load(i, ex * k, ey * k + 0.25, ez * k, dv * f, false);
      } else this.load(i, dx, dy, dz, dv * f, false);
      n++;
    }
    return n;
  }

  /** The god power chord follows the power used last. */
  private used(): void {
    this.ctx.features.god?.usePower?.('stasis');
  }

  toast(r: string): void {
    this.ctx.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 1900 });
  }

  // ─────────────────────────────── aim ───────────────────────────────
  /** The crosshair point (LOCAL) → out; the dome the aim ray meets first (or null). lift = a ground hit lifts the centre. */
  aim(out: THREE.Vector3, r = this.radius): Dome | null {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    cam.getWorldPosition(_b);
    cam.getWorldDirection(_c);
    let dist = ST.aimDefault;
    let ground = false;
    try {
      const me = playerBody(ctx);
      const h = ctx.physics.raycast(_b, _c, ST.aimRange, AIM, me ?? undefined);
      if (h) {
        dist = h.toi;
        const pb = h.collider.parent();
        ground = !pb || pb.isFixed();
      }
    } catch {
      /* no physics yet */
    }
    out.copy(_b).addScaledVector(_c, dist);
    if (ground) out.y += r * ST.groundLift;
    // the first live dome along the ray (camera inside one = that one)
    let best: Dome | null = null;
    let bt = Infinity;
    for (const d of this.list) {
      if (d.popT >= 0 || d.popAt === d.popAt) continue;
      const ox = d.x - _b.x, oy = d.y - _b.y, oz = d.z - _b.z;
      const oc2 = ox * ox + oy * oy + oz * oz;
      if (oc2 < d.r * d.r) return d;
      const tca = ox * _c.x + oy * _c.y + oz * _c.z;
      if (tca <= 0) continue;
      const d2 = oc2 - tca * tca;
      if (d2 > d.r * d.r) continue;
      const tHit = tca - Math.sqrt(d.r * d.r - d2);
      if (tHit < Math.min(bt, dist + d.r)) {
        bt = tHit;
        best = d;
      }
    }
    return best;
  }

  /** Where you are (LOCAL): your body, else the camera. */
  me(out: THREE.Vector3): THREE.Vector3 {
    const b = playerBody(this.ctx);
    if (b) {
      const t = b.translation(_t);
      return out.set(t.x, t.y, t.z);
    }
    return this.ctx.engine.camera.getWorldPosition(out);
  }

  dropAhead(): string {
    const p = _p;
    const d = this.aim(p);
    if (d) return this.pop(d.id);
    return this.drop(p.clone());
  }

  dropAround(): string {
    return this.drop(this.me(_p).clone(), this.radius, { around: true });
  }

  // ─────────────────────────────── slots ───────────────────────────────
  private freeSlot(): number {
    for (let i = 0; i < CAP; i++) {
      if (!(this.hnd[i] === this.hnd[i])) {
        if (i >= this.hi) this.hi = i + 1;
        return i;
      }
    }
    return -1;
  }

  private isPlayer(b: RAPIER_T.RigidBody, me: RAPIER_T.RigidBody | null): boolean {
    if (me && b.handle === me.handle) return true;
    if (b.numColliders() > 0 && ((b.collider(0).collisionGroups() >>> 16) & G.PLAYER) !== 0) return true;
    return false;
  }

  /** 10 Hz: every dynamic body newly inside the sphere freezes (moving things first, nearest first, up to the caps). */
  private poll(d: Dome): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const perDome = Math.min(CAP, this.phone ? ST.perDomePhone : ST.perDome);
    const total = Math.min(CAP, ST.total);
    const room = Math.min(perDome - d.bodies, total - this.frozen);
    if (room <= 0) return;
    this.qN = 0;
    _cen.x = d.x;
    _cen.y = d.y;
    _cen.z = d.z;
    try {
      world.intersectionsWithShape(_cen, _rot, d.ball, this.qCb, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, QUERY);
    } catch (err) {
      reportError('[stasis] dome query failed', err);
      return;
    }
    const me = this.freezeMe ? null : playerBody(ctx);
    const cand = this.cand;
    cand.length = 0;
    this.candScore.clear();
    for (let k = 0; k < this.qN; k++) {
      const c = world.getCollider(this.qCols[k]);
      const b = c?.parent();
      if (!b) continue;
      const h = b.handle;
      if (this.candScore.has(h) || this.bodySlot.has(h)) continue;
      if (!b.isDynamic() || !b.isEnabled()) continue;
      if (!this.freezeMe && this.isPlayer(b, me)) continue;
      const t = b.translation(_t);
      const dist = len3(t.x - d.x, t.y - d.y, t.z - d.z);
      let score = dist;
      if (!b.isSleeping()) {
        const v = b.linvel(_v);
        score -= 10000 + Math.min(200, len3(v.x, v.y, v.z)) * 10;
      }
      this.candScore.set(h, score);
      cand.push(h);
    }
    if (cand.length > room) cand.sort(this.byScore);
    const n = Math.min(room, cand.length);
    for (let k = 0; k < n; k++) {
      const b = world.getRigidBody(cand[k]);
      if (b) this.freeze(b, d);
    }
    cand.length = 0;
  }

  private freeze(b: RAPIER_T.RigidBody, d: Dome): void {
    const i = this.freeSlot();
    if (i < 0) return;
    const v = b.linvel(_v);
    this.sv[i * 3] = v.x;
    this.sv[i * 3 + 1] = v.y;
    this.sv[i * 3 + 2] = v.z;
    const w = b.angvel(_v);
    this.sw[i * 3] = w.x;
    this.sw[i * 3 + 1] = w.y;
    this.sw[i * 3 + 2] = w.z;
    this.acc[i * 3] = this.acc[i * 3 + 1] = this.acc[i * 3 + 2] = 0;
    // a budget-frozen body is Fixed inside Rapier (mass 0): sum its colliders' masses instead
    let m = b.mass();
    if (!(m > 1)) {
      m = 0;
      const nc0 = b.numColliders();
      for (let k = 0; k < nc0; k++) m += b.collider(k).mass() || 0;
      if (!(m > 1)) m = 1500;
    }
    this.mass[i] = m;
    this.rad[i] = THREE.MathUtils.clamp(Math.cbrt(m / 400), 0.4, 14);
    const sp = len3(this.sv[i * 3], this.sv[i * 3 + 1], this.sv[i * 3 + 2]);
    this.easeT[i] = 0;
    this.easeD[i] = THREE.MathUtils.clamp((2 * ST.shell) / Math.max(1, sp), 0.08, 0.6);
    this.pulse[i] = 0;
    this.hits[i] = 0;
    this.relAt[i] = -1;
    this.sky[i] = -1;
    // a sky-traffic plane: hold its autopilot while frozen
    const tr = missileSystem(this.ctx)?.traffic;
    if (tr) {
      for (const p of tr.planes) {
        if (p.gone || p.hit) continue;
        const pb = tr.body(p);
        if (pb && pb.handle === b.handle) {
          const st = this.ctx.skyTraffic;
          if (st) {
            st.pin(p.id, 900);
            if (st.control(p.id, this.holdSky)) this.sky[i] = p.id;
          }
          break;
        }
      }
    }
    try {
      b.setBodyType(KINEMATIC, true);
    } catch (err) {
      reportError('[stasis] freeze failed', err);
      return;
    }
    this.hnd[i] = b.handle;
    this.dom[i] = d.id;
    this.bodySlot.set(b.handle, i);
    const nc = b.numColliders();
    for (let k = 0; k < nc; k++) {
      const c = b.collider(k);
      const h = c.handle;
      this.colSlot.set(h, i);
      this.colFlags.set(h, c.activeEvents());
      this.colThr.set(h, c.contactForceEventThreshold());
      c.setActiveEvents(c.activeEvents() | CFE);
      c.setContactForceEventThreshold(ST.contactMin);
    }
    d.bodies++;
    this.frozen++;
  }

  /** Give a slot back: Dynamic again with its stored velocity (+ loads when `loaded`). */
  private release(i: number, loaded: boolean): void {
    const h = this.hnd[i];
    if (!(h === h)) return;
    const world = this.ctx.physics.world;
    const b = world.getRigidBody(h);
    this.dropCols(i, b);
    const d = this.domeById(this.dom[i]);
    if (d) d.bodies = Math.max(0, d.bodies - 1);
    this.bodySlot.delete(h);
    this.hnd[i] = NaN;
    this.dom[i] = 0;
    this.frozen = Math.max(0, this.frozen - 1);
    const o = i * 3;
    const ax = loaded ? this.acc[o] : 0, ay = loaded ? this.acc[o + 1] : 0, az = loaded ? this.acc[o + 2] : 0;
    // a held sky plane: give the autopilot back, or (loaded) it was hit: it falls with its momentum
    const sid = this.sky[i];
    this.sky[i] = -1;
    if (sid >= 0) {
      const st = this.ctx.skyTraffic;
      const p = st?.byId(sid) ?? null;
      try {
        if (p && p.ctrl === this.holdSky) st!.control(sid, null);
        if (p && loaded && len3(ax, ay, az) > 6) st!.markHit(p);
      } catch (err) {
        reportError('[stasis] sky plane release failed', err);
      }
    }
    if (!b) return;
    try {
      if (b.bodyType() === KINEMATIC) b.setBodyType(DYNAMIC, true);
      _nt.x = this.sv[o] + ax;
      _nt.y = this.sv[o + 1] + ay;
      _nt.z = this.sv[o + 2] + az;
      b.setLinvel(_nt, true);
      // loads also spin it (a cartwheel): torque-ish kick across the push
      const spin = loaded ? Math.min(3, len3(ax, ay, az) / Math.max(4, this.rad[i] * 6)) : 0;
      _nr.x = this.sw[o] + (spin ? az * spin * 0.08 : 0);
      _nr.y = this.sw[o + 1];
      _nr.z = this.sw[o + 2] - (spin ? ax * spin * 0.08 : 0);
      b.setAngvel(_nr, true);
      b.wakeUp();
      this.released++;
    } catch (err) {
      reportError('[stasis] release failed', err);
    }
  }

  private dropCols(i: number, b: RAPIER_T.RigidBody | null): void {
    if (b) {
      const nc = b.numColliders();
      for (let k = 0; k < nc; k++) {
        const c = b.collider(k);
        const h = c.handle;
        const f = this.colFlags.get(h);
        if (f !== undefined) {
          c.setActiveEvents(f);
          c.setContactForceEventThreshold(this.colThr.get(h) ?? 0);
        }
        this.colSlot.delete(h);
        this.colFlags.delete(h);
        this.colThr.delete(h);
      }
    }
    // colliders removed behind our back (rare): sweep the map
    for (const [h, s] of this.colSlot) {
      if (s !== i) continue;
      this.colSlot.delete(h);
      this.colFlags.delete(h);
      this.colThr.delete(h);
    }
  }

  private domeInSlot(s: number): Dome | null {
    for (const d of this.list) if (d.slot === s) return d;
    return null;
  }

  private domeById(id: number): Dome | null {
    for (const d of this.list) if (d.id === id) return d;
    return null;
  }

  /** Everything back, quietly (cleanup, dispose). */
  releaseAll(): void {
    for (let i = 0; i < this.hi; i++) if (this.hnd[i] === this.hnd[i]) this.release(i, false);
    for (const d of this.list) d.bodies = 0;
    this.list.length = 0;
    for (let s = 0; s < SLOTS; s++) {
      this.look.bubble(s, 0, 0, 0, 0, 0, 0, 0, 0);
      this.look.bubble(SLOTS + s, 1, 0, 0, 0, 0, 0, 0, 0);
      this.look.motesFor(s, 0, 0, 0, 0, 0, 0);
    }
  }

  // ─────────────────────────────── loading ───────────────────────────────
  private load(i: number, dx: number, dy: number, dz: number, dv: number, gain = true): void {
    if (!(dv > 0)) return;
    const l = len3(dx, dy, dz);
    if (!(l > 1e-6)) return;
    const k = (dv * (gain ? ST.loadGain : 1)) / l;
    const o = i * 3;
    let ax = this.acc[o] + dx * k, ay = this.acc[o + 1] + dy * k, az = this.acc[o + 2] + dz * k;
    const m = len3(ax, ay, az);
    if (m > ST.maxStoredSpeed) {
      const s = ST.maxStoredSpeed / m;
      ax *= s;
      ay *= s;
      az *= s;
    }
    this.acc[o] = ax;
    this.acc[o + 1] = ay;
    this.acc[o + 2] = az;
    this.pulse[i] = 1;
    if (this.hits[i] < 65535) this.hits[i]++;
    this.sound.tock(Math.min(1, m / 80));
  }

  private onContact(h1: number, h2: number, force: number, fx: number, fy: number, fz: number): void {
    if (!this.frozen || !(force > ST.contactMin)) return;
    let i = this.colSlot.get(h1);
    let other = h2;
    if (i === undefined) {
      i = this.colSlot.get(h2);
      other = h1;
    }
    if (i === undefined || this.colSlot.has(other)) return;
    const w = this.ctx.physics.world;
    const ob = w.getCollider(other)?.parent();
    if (!ob || !ob.isDynamic()) return;
    const om = Math.max(1, ob.mass());
    if (force < ST.contactWeightK * om * 9.81) return; // resting on it, not a ram
    const b = w.getRigidBody(this.hnd[i]);
    if (!b) return;
    const t = b.translation(_t);
    const ot = ob.translation(_v);
    const ex = t.x - ot.x, ey = t.y - ot.y, ez = t.z - ot.z;
    let dx = fx, dy = fy, dz = fz;
    if (dx * ex + dy * ey + dz * ez < 0) {
      dx = -dx;
      dy = -dy;
      dz = -dz;
    }
    const dv = Math.min(ST.hitCap, (force / 60) / this.mass[i]);
    this.load(i, dx, dy, dz, dv);
  }

  private onExplosion(p: THREE.Vector3, radius: number, force: number): void {
    if (!this.frozen || !p) return;
    const r = Math.max(2, radius || 0);
    const dv = THREE.MathUtils.clamp((force || 1) * 13, 2, 60);
    this.hit(p, r, dv * ST.loadGain, 0, 0, 0);
  }

  private onDamage(input: Readonly<DamageInput>): void {
    if (!this.frozen || !input) return;
    const k = input.kind;
    if (k === 'explosion' || k === 'fire' || k === 'flood' || k === 'lava') return; // blasts: the explosion event / swallowed
    const p = input.position;
    if (!p) return;
    const w = this.ctx.physics.world;
    const imp = Math.max(0, input.impulse || 0);
    if (!(imp > 0)) return;
    const dir = input.dir ?? input.velocity ?? null;
    // the collider hit directly (hitscan)
    if (input.collider !== undefined) {
      const i = this.colSlot.get(input.collider);
      if (i !== undefined) {
        this.loadHit(i, p, dir, imp, 1);
        return;
      }
    }
    const r = Math.min(40, Math.max(0.5, input.radius || 0));
    for (let i = 0; i < this.hi; i++) {
      if (!(this.hnd[i] === this.hnd[i])) continue;
      const b = w.getRigidBody(this.hnd[i]);
      if (!b) continue;
      const t = b.translation(_t);
      const d = len3(t.x - p.x, t.y - p.y, t.z - p.z);
      if (d > r + this.rad[i] * 1.3) continue;
      this.loadHit(i, p, dir, imp, 1 - Math.max(0, d - this.rad[i]) / Math.max(1, r + this.rad[i]));
    }
  }

  private loadHit(i: number, p: THREE.Vector3, dir: THREE.Vector3 | null, imp: number, f: number): void {
    // impulses over ~150 are N·s (bullets 700 / 2500), smaller ones are Δv (m/s: slaps, impacts)
    const dv = Math.min(ST.hitCap, (imp > 150 ? imp / this.mass[i] : imp * 0.5) * Math.max(0.1, f));
    let dx = 0, dy = 0, dz = 0;
    if (dir && dir.lengthSq() > 1e-6) {
      dx = dir.x;
      dy = dir.y;
      dz = dir.z;
    } else {
      const b = this.ctx.physics.world.getRigidBody(this.hnd[i]);
      if (!b) return;
      const t = b.translation(_t);
      dx = t.x - p.x;
      dy = t.y - p.y + 0.2;
      dz = t.z - p.z;
    }
    this.load(i, dx, dy, dz, dv);
  }

  // ─────────────────────────────── fixed step: the crawl ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.frozen) return;
    const w = this.ctx.physics.world;
    const crawl = Math.max(0, ST.crawl);
    for (let i = 0; i < this.hi; i++) {
      const h = this.hnd[i];
      if (!(h === h)) continue;
      const b = w.getRigidBody(h);
      if (!b) {
        // removed by its owner (cleanup, despawn): forget it
        this.dropCols(i, null);
        const d = this.domeById(this.dom[i]);
        if (d) d.bodies = Math.max(0, d.bodies - 1);
        this.bodySlot.delete(h);
        this.hnd[i] = NaN;
        this.frozen = Math.max(0, this.frozen - 1);
        this.lost++;
        continue;
      }
      if (b.bodyType() !== KINEMATIC) {
        // its owner took it back (set its own type): release our bookkeeping, keep their choice
        this.dropCols(i, b);
        const d = this.domeById(this.dom[i]);
        if (d) d.bodies = Math.max(0, d.bodies - 1);
        this.bodySlot.delete(h);
        this.hnd[i] = NaN;
        this.frozen = Math.max(0, this.frozen - 1);
        continue;
      }
      const e = Math.min(1, this.easeT[i] / this.easeD[i]);
      this.easeT[i] += dt;
      const s = e * e * (3 - 2 * e);
      const k = 1 - (1 - crawl) * s;
      const o = i * 3;
      const t = b.translation(_t);
      let jx = 0, jy = 0, jz = 0;
      const dm = this.domeById(this.dom[i]);
      if (dm && dm.popAt === dm.popAt) {
        // anticipation: everything strains against stopped time
        const a = 0.03 + 0.05 * Math.min(1, 1 - (dm.popAt - this.clock) / Math.max(0.05, ST.anticipation));
        jx = (Math.random() - 0.5) * a;
        jy = (Math.random() - 0.5) * a;
        jz = (Math.random() - 0.5) * a;
      }
      _nt.x = t.x + this.sv[o] * k * dt + jx;
      _nt.y = t.y + this.sv[o + 1] * k * dt + jy;
      _nt.z = t.z + this.sv[o + 2] * k * dt + jz;
      b.setNextKinematicTranslation(_nt);
      const wx = this.sw[o] * k, wy = this.sw[o + 1] * k, wz = this.sw[o + 2] * k;
      if (wx * wx + wy * wy + wz * wz > 1e-8) {
        const q = b.rotation(_r);
        const hd = 0.5 * dt;
        // q' = q + ½ dt (ω, 0) ⊗ q
        let nx = q.x + hd * (wx * q.w + wy * q.z - wz * q.y);
        let ny = q.y + hd * (wy * q.w + wz * q.x - wx * q.z);
        let nz = q.z + hd * (wz * q.w + wx * q.y - wy * q.x);
        let nw = q.w - hd * (wx * q.x + wy * q.y + wz * q.z);
        const l = Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw) || 1;
        nx /= l;
        ny /= l;
        nz /= l;
        nw /= l;
        _nr.x = nx;
        _nr.y = ny;
        _nr.z = nz;
        _nr.w = nw;
        b.setNextKinematicRotation(_nr);
      }
    }
  }

  // ─────────────────────────────── pop ───────────────────────────────
  private energyOf(d: Dome): number {
    let e = 0;
    for (let i = 0; i < this.hi; i++) {
      if (this.dom[i] !== d.id || !(this.hnd[i] === this.hnd[i])) continue;
      const o = i * 3;
      const vx = this.sv[o] + this.acc[o], vy = this.sv[o + 1] + this.acc[o + 1], vz = this.sv[o + 2] + this.acc[o + 2];
      e += 0.5 * this.mass[i] * (vx * vx + vy * vy + vz * vz);
    }
    return e + d.fbReach * d.fbReach * 4000 * Math.max(1, d.fbImp);
  }

  private startPop(d: Dome): void {
    if (d.popT >= 0) return;
    const ctx = this.ctx;
    d.popAt = NaN;
    d.popT = 0;
    d.flash = 1;
    const energy = this.energyOf(d);
    d.energy = energy;
    // the release wave: nearest to the centre first, over popSpread s
    const w = ctx.physics.world;
    for (let i = 0; i < this.hi; i++) {
      if (this.dom[i] !== d.id || !(this.hnd[i] === this.hnd[i])) continue;
      const b = w.getRigidBody(this.hnd[i]);
      if (!b) continue;
      const t = b.translation(_t);
      this.relAt[i] = d.quiet ? 0 : (Math.min(1, len3(t.x - d.x, t.y - d.y, t.z - d.z) / Math.max(1, d.r)) * ST.popSpread);
    }
    if (d.quiet) {
      for (let i = 0; i < this.hi; i++) if (this.dom[i] === d.id && this.hnd[i] === this.hnd[i]) this.release(i, false);
      d.fbN = 0;
      return;
    }
    const cam = ctx.engine.camera.getWorldPosition(_b);
    const near = len3(cam.x - d.x, cam.y - d.y, cam.z - d.z) < Math.max(1500, d.r * 4);
    const big = d.fbN > 0 || energy > ST.bigEnergy;
    // held fireball: everything goes off at once
    if (d.fbN > 0) {
      this.releasing++;
      try {
        _p.set(d.fbX, d.fbY, d.fbZ);
        const imp = d.fbImp * (1 + 0.12 * Math.min(10, d.fbN - 1));
        const fx = ctx.fx as unknown as { blast?: (o: { position: THREE.Vector3; radius?: number; fireball?: number; impulse?: number; source?: string }) => unknown };
        if (typeof fx.blast === 'function') fx.blast({ position: _p, radius: d.fbReach, fireball: Math.max(2, d.fbR), impulse: imp > 0 ? imp : undefined, source: 'stasis' });
        else if (ctx.damage) ctx.damage.apply({ position: _p, radius: d.fbReach, impulse: imp > 0 ? imp : 20, kind: 'explosion', source: 'stasis', legacyEvent: true });
        else ctx.events.emit('explosion', { position: _p, radius: d.fbReach, force: Math.min(4, Math.max(0.5, imp / 13)) });
      } catch (err) {
        reportError('[stasis] held blast failed', err);
      } finally {
        this.releasing--;
      }
    }
    this.look.burst(d.x, d.y, d.z, d.r);
    this.sound.pop(big);
    ctx.fx.flash?.(d.x, d.y, d.z, Math.min(30000, 3000 * (d.r / 60) ** 2), 4, d.r * 3);
    try {
      ctx.features.shockwave?.spawn({ position: _a.set(d.x, d.y, d.z), tier: big ? 'huge' : 'medium', source: 'stasis', reach: d.r * 1.6, strength: big ? 0.8 : 0.45, airOnly: d.y - this.groundAt(d.x, d.z) > d.r * 0.8 });
    } catch (err) {
      reportError('[stasis] shockwave failed', err);
    }
    ctx.events.emit('vibrate', { pattern: big ? [60, 40, 120] : [40] });
    ctx.events.emit('stasis.popped', { id: d.id, position: _a.set(d.x, d.y, d.z), radius: d.r, bodies: d.bodies, fireballs: d.fbN, energy });
    if (big && near) {
      try {
        ctx.features.slowmo?.hitStop(ST.hitStop);
        this.stopT = ST.hitStop;
        ctx.director?.cut?.(_a.set(d.x, d.y, d.z), { radius: d.r, seconds: 3.5 });
      } catch (err) {
        reportError('[stasis] pop camera failed', err);
      }
    }
    d.fbN = 0;
  }

  /** Release everything of a dome now and remove it. */
  private finishPop(d: Dome, quiet: boolean): void {
    if (quiet) d.quiet = true;
    if (d.popT < 0) this.startPop(d);
    for (let i = 0; i < this.hi; i++) if (this.dom[i] === d.id && this.hnd[i] === this.hnd[i]) this.release(i, !d.quiet);
    const k = this.list.indexOf(d);
    if (k >= 0) this.list.splice(k, 1);
    this.look.bubble(d.slot, 0, 0, 0, 0, 0, 0, 0, 0);
    this.look.bubble(SLOTS + d.slot, 1, 0, 0, 0, 0, 0, 0, 0);
    this.look.motesFor(d.slot, 0, 0, 0, 0, 0, 0);
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  // ─────────────────────────────── origin ───────────────────────────────
  private shift(dx: number, dz: number): void {
    for (const d of this.list) {
      d.x -= dx;
      d.z -= dz;
      d.fbX -= dx;
      d.fbZ -= dz;
    }
    this.look.shift(dx, dz);
  }

  // ─────────────────────────────── input ───────────────────────────────
  private wheel(e: WheelEvent): void {
    if (!this.ctx.input.isKeyDown('Digit8')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.setRadius(this.radius * (e.deltaY < 0 ? ST.wheelStep : 1 / ST.wheelStep));
    this.keyUsed = true; // a wheel turn is not a tap
  }

  private input(realDt: number): void {
    const inp = this.ctx.input;
    if (inp.pressed(DROP_ACTION)) {
      this.keyDown = true;
      this.keyT = 0;
      this.keyUsed = false;
      if (inp.isKeyDown('ShiftLeft') || inp.isKeyDown('ShiftRight')) {
        this.keyUsed = true;
        this.toast(this.dropAround());
      }
    }
    if (this.keyDown) {
      if (inp.held(DROP_ACTION)) {
        this.keyT += realDt;
        if (!this.keyUsed && this.keyT >= ST.popAllHold && this.liveCount() > 0) {
          this.keyUsed = true;
          this.toast(this.pop('all'));
        }
      } else {
        this.keyDown = false;
        if (!this.keyUsed) this.toast(this.dropAhead());
      }
    }
    // pad: View + RB while stasis is the god power used last
    const g = this.ctx.features.god;
    const mine = !!g && g.power === 'stasis';
    const held = mine && inp.held(POWER_ACTION);
    if (held) {
      if (!this.padDown) {
        this.padDown = true;
        this.padT = 0;
        this.padUsed = false;
      }
      this.padT += realDt;
      if (!this.padUsed && this.padT >= ST.popAllHold && this.liveCount() > 0) {
        this.padUsed = true;
        this.toast(this.pop('all'));
      }
    } else if (this.padDown) {
      this.padDown = false;
      if (!this.padUsed) this.toast(this.dropAhead());
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.clock += realDt;
    this.time += dt;
    this.input(realDt);
    // hit-stop → slow-mo → normal
    if (this.stopT >= 0) {
      this.stopT -= realDt;
      if (this.stopT < 0) {
        ctx.game.holdTimeScale('stasis', ST.slowScale);
        this.slowT = ST.slowSeconds;
      }
    } else if (this.slowT >= 0) {
      this.slowT -= realDt;
      if (this.slowT < 0) ctx.game.holdTimeScale('stasis', null);
    }
    const cam = ctx.engine.camera.getWorldPosition(_b);
    const focus = this.me(_c);
    const pollEvery = 1 / Math.max(1, ST.pollHz);
    let inside = 0;
    for (let k = this.list.length - 1; k >= 0; k--) {
      const d = this.list[k];
      if (d.popT < 0) {
        d.age += dt;
        if (d.popAt === d.popAt) {
          if (this.clock >= d.popAt) this.startPop(d);
        } else {
          if (ST.maxHold > 0 && d.age > ST.maxHold) {
            d.popAt = this.clock + ST.anticipation;
            this.sound.suck(ST.anticipation);
          } else if (len3(focus.x - d.x, 0, focus.z - d.z) > ST.leaveDist + d.r) {
            this.finishPop(d, true);
            continue;
          }
          d.pollT -= dt;
          if (d.pollT <= 0) {
            d.pollT = pollEvery;
            this.poll(d);
          }
        }
      }
      if (d.popT >= 0) {
        d.popT += realDt;
        for (let i = 0; i < this.hi; i++) {
          if (this.dom[i] !== d.id || !(this.hnd[i] === this.hnd[i])) continue;
          if (d.popT >= this.relAt[i]) this.release(i, true);
        }
        if (d.popT > ST.popSpread + 0.4) {
          this.finishPop(d, false);
          continue;
        }
      }
      if (d.popT < 0 && len3(cam.x - d.x, cam.y - d.y, cam.z - d.z) < d.r) inside = Math.max(inside, 1);
    }
    this.render(dt, realDt, cam, inside);
    this.chipUpdate(realDt);
  }

  private render(dt: number, realDt: number, cam: THREE.Vector3, inside: number): void {
    const look = this.look;
    // ── shells, fireballs, motes ──
    for (let s = 0; s < SLOTS; s++) {
      const d = this.domeInSlot(s);
      if (!d) {
        look.bubble(s, 0, 0, 0, 0, 0, 0, 0, 0);
        look.bubble(SLOTS + s, 1, 0, 0, 0, 0, 0, 0, 0);
        look.motesFor(s, 0, 0, 0, 0, 0, 0);
        continue;
      }
      d.flash = Math.max(0, d.flash - realDt * 2.5);
      const grow = Math.min(1, d.age / 0.35);
      const popK = d.popT >= 0 ? Math.min(1, d.popT / 0.3) : 0;
      const ant = d.popAt === d.popAt ? 1 - Math.max(0, d.popAt - this.clock) / Math.max(0.05, ST.anticipation) : 0;
      const r = d.r * (0.4 + 0.6 * (1 - (1 - grow) * (1 - grow))) * (1 - 0.06 * ant) * (1 + 0.08 * popK);
      const spin = 1 + ant * 14;
      look.bubble(s, 0, d.x, d.y, d.z, r, (1 - popK) * (0.8 + 0.2 * Math.sin(this.time * 1.7)), d.flash + ant * 0.4, spin);
      if (d.fbN > 0) {
        d.fbPulse = Math.max(0, d.fbPulse - realDt * 1.5);
        const core = Math.max(ST.fireballMin, d.fbR * ST.fireballHeld) * (1 + 0.5 * d.fbPulse) * (1 + 0.6 * ant);
        look.bubble(SLOTS + s, 1, d.fbX, d.fbY, d.fbZ, core * 3, 1, 0, 0);
        // one pooled light: the held fireball lights the frozen debris around it
        const I = THREE.MathUtils.clamp(900 * (d.fbR / 5) ** 2, 300, 8000) * (0.85 + 0.15 * Math.sin(this.time * 2.1));
        this.ctx.fx.borrowLight?.(d.fbX, d.fbY, d.fbZ, I, 1, 0.55, 0.22, Math.max(50, d.fbR * 10));
      } else look.bubble(SLOTS + s, 1, 0, 0, 0, 0, 0, 0, 0);
      look.motesFor(s, d.x, d.y, d.z, d.r, grow * (1 - popK) * 0.9, ant);
    }
    // ── the aim ghost while 8 / POWER is held ──
    if ((this.keyDown || this.padDown) && !this.keyUsed && !this.padUsed) {
      const over = this.aim(_p);
      if (over) look.bubble(GHOST, 2, over.x, over.y, over.z, over.r * 1.02, 0.8, 0.25 + 0.2 * Math.sin(this.time * 12), 3);
      else look.bubble(GHOST, 2, _p.x, _p.y, _p.z, this.radius, 0.55, 0, 1);
    } else look.bubble(GHOST, 2, 0, 0, 0, 0, 0, 0, 0);
    // ── arrows ──
    look.beginArrows();
    if (this.frozen) {
      const w = this.ctx.physics.world;
      for (let i = 0; i < this.hi; i++) {
        if (!(this.hnd[i] === this.hnd[i])) continue;
        const o = i * 3;
        const ax = this.acc[o], ay = this.acc[o + 1], az = this.acc[o + 2];
        const m = len3(ax, ay, az);
        this.pulse[i] = Math.max(0, this.pulse[i] - realDt * 3);
        if (m < 0.3) continue;
        const b = w.getRigidBody(this.hnd[i]);
        if (!b) continue;
        const t = b.translation(_t);
        const ux = ax / m, uy = ay / m, uz = az / m;
        const p = this.pulse[i];
        const len = THREE.MathUtils.clamp(1.6 + m * 0.16, 1.6, 42) * (1 + 0.3 * p);
        const wid = THREE.MathUtils.clamp(0.9 + len * 0.1, 1, 6) * (1 + 0.5 * p);
        const tr = this.rad[i] * 0.8;
        // yellow → orange → white-hot
        const c = Math.min(1, m / 80);
        let cr = 1, cg: number, cb: number;
        if (c < 0.5) {
          const k = c / 0.5;
          cg = 0.9 - 0.45 * k;
          cb = 0.35 - 0.27 * k;
        } else {
          const k = (c - 0.5) / 0.5;
          cg = 0.45 + 0.52 * k;
          cb = 0.08 + 0.85 * k;
        }
        const glow = 1.5 + p * 1.5;
        cr *= glow;
        look.arrow(t.x - ux * tr, t.y - uy * tr, t.z - uz * tr, ux, uy, uz, len, wid, cr, cg * glow, cb * glow);
      }
    }
    look.endArrows();
    // ── the inside grade + the clock ──
    let tick = 0;
    if (inside > 0) {
      this.tickT += realDt;
      if (this.tickT >= 0.5) {
        this.tickT -= 0.5;
        this.tickK = 1;
        this.sound.tick(0.8);
      }
    } else this.tickT = 0;
    this.tickK = Math.max(0, this.tickK - realDt * 2.5);
    tick = this.tickK;
    look.update(this.time, realDt, dt, inside > 0 ? Math.min(1, Math.max(0, ST.grade) / 0.45) : 0, tick);
  }

  // ─────────────────────────────── chip ───────────────────────────────
  private chipUpdate(realDt: number): void {
    if (this.chipT > 0) this.chipT -= realDt;
    const show = (this.keyDown && !this.keyUsed) || this.chipT > 0;
    if (!show) {
      if (this.chip && this.chip.style.display !== 'none') this.chip.style.display = 'none';
      return;
    }
    if (!this.chip) {
      const el = document.createElement('div');
      el.className = 'feat-stasis-chip fade-cine';
      el.dataset.feature = 'stasis';
      el.style.cssText =
        'position:fixed;left:50%;top:calc(50% + 34px);transform:translateX(-50%);z-index:15;pointer-events:none;' +
        'font:600 13px/1.3 system-ui,sans-serif;color:#eaf6ff;background:rgba(30,40,70,.74);border:1px solid rgba(158,224,255,.55);' +
        'border-radius:12px;padding:4px 10px;white-space:nowrap;text-shadow:0 1px 2px #0008';
      document.body.appendChild(el);
      this.chip = el;
    }
    const n = this.liveCount();
    const sig = `${Math.round(this.radius)}|${n}|${this.keyDown ? 1 : 0}`;
    if (sig !== this.chipSig) {
      this.chipSig = sig;
      this.chip.textContent = `⏸ ${this.sizeName} · ${Math.round(this.radius)} m · wheel = size${n ? ` · ${n} dome${n === 1 ? '' : 's'} · hold = pop all` : ''}`;
    }
    if (this.chip.style.display === 'none') this.chip.style.display = '';
  }

  json(): unknown {
    return { domes: this.domes, freezeMe: this.freezeMe, radius: Math.round(this.radius), frozen: this.frozen, released: this.released, lost: this.lost };
  }

  dispose(): void {
    this.releaseAll();
    for (const f of this.offs) f();
    this.offs.length = 0;
    window.removeEventListener('wheel', this.onWheel, { capture: true });
    if (this.slowT >= 0 || this.stopT >= 0) this.ctx.game.holdTimeScale('stasis', null);
    this.look.dispose();
    this.chip?.remove();
    this.chip = null;
    this.sound.dispose();
  }
}

function len3(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}
