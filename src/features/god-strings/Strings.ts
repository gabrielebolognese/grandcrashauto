import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { missileSystem } from '../weapons/compat';
import { POWER_ACTION } from '../god/GodMenu';
import { KINDS, KIND_ICON, STR, strengthOf, type StringKind } from './config';
import { End, endPos, groundAt, meEnd, pickAhead, playerBody } from './Ends';
import { Ribbon, SLOT_PTS } from './Ribbon';
import { StringSound } from './Sound';
import { Strands } from './Strands';

export const TIE_ACTION = 'strings.tie';

/** One string between two ends. */
export class Str {
  id = 0;
  kind: StringKind = 'rope';
  readonly a = new End();
  readonly b = new End();
  length = 1;
  joint: RAPIER_T.ImpulseJoint | null = null;
  /** Anchor bodies made for world ends (removed with the string). */
  anchorA = NaN;
  anchorB = NaN;
  /** Smoothed load (N), peak, steps over the strength in a row. */
  load = 0;
  peak = 0;
  over = 0;
  /** Pre-step velocities of the ends along the axis + the axis (fixed step → post step). */
  va0 = 0;
  vb0 = 0;
  readonly n = new THREE.Vector3(0, 1, 0);
  dist = 0;
  taut = false;
  springF = 0;
  /** Both ends on world points: a clothesline (no joint, a capsule query). */
  cloth = false;
  shape: RAPIER_T.Capsule | null = null;
  readonly rot = { x: 0, y: 0, z: 0, w: 1 };
  readonly bow = new THREE.Vector3();
  readonly bowV = new THREE.Vector3();
  /** Clothesline cooldown: recently hit bodies + their time. */
  readonly hitB = new Float64Array(8);
  readonly hitT = new Float64Array(8);
  hitN = 0;
  /** Sparks running along the cable after a hit: param, seconds left, tick. */
  sparkU = 0;
  sparkT = 0;
  sparkTick = 0;
  /** Tower pull (N·s) on a building end. */
  pull = 0;
  chain = false;
  age = 0;
  dead = false;
}

export interface StringInfo {
  id: number;
  kind: StringKind;
  a: string;
  b: string;
  length: number;
  tension: number;
  max: number;
  clothesline: boolean;
  pull?: number;
}

export interface StringsApi {
  readonly kind: StringKind;
  readonly slack: number;
  readonly chainMode: boolean;
  readonly hooked: string | null;
  readonly snaps: number;
  list(): StringInfo[];
  setKind(k: StringKind): string;
  setSlack(v: number): string;
  setChain(on: boolean): string;
  /** Hook an end (the pending first end). */
  hookEnd(e: End): string;
  hookAhead(): string;
  hookMe(): string;
  /** Tie the pending hook to this end (or what is ahead). */
  tieTo(e: End, kind?: StringKind, length?: number): string;
  tieAhead(): string;
  /** Tie two ends now. length NaN = distance × slack. */
  tie(a: End, b: End, kind?: StringKind, length?: number, chain?: boolean): Str | string;
  cut(what: number | 'near' | 'all'): string;
}

const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _vt = { x: 0, y: 0, z: 0 };
const _wt = { x: 0, y: 0, z: 0 };
const _tt = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _pt = { x: 0, y: 0, z: 0 };
const _cen = { x: 0, y: 0, z: 0 };
const _pts = new Float32Array(SLOT_PTS * 3);
const COL: Record<StringKind, [THREE.Color, THREE.Color, number, number]> = {
  rope: [new THREE.Color(0xc9a46a), new THREE.Color(0x9a7744), 1, 0],
  steel: [new THREE.Color(0xe6edf3), new THREE.Color(0xa9b6c2), 2, 0],
  bungee: [new THREE.Color(0xff7a6b), new THREE.Color(0xfff4e0), 1, 0],
};
const HOOK_COL: Record<StringKind, number> = { rope: 0xffb38a, steel: 0x9ee0c8, bungee: 0xff7a6b };
const CLOTH_FILTER = groups(G.ALL, G.PLAYER | G.PARKED | G.PROP | G.DEBRIS | G.PLANE);
const MAX_Q = 12;

/**
 * T2-N09 · God strings: the system. Rope = a Rapier rope joint (max length), steel = rope + our own push below 0.98 L
 * (a rigid feel), bungee = our own spring (k from the lighter body, ω 2.5) with a rope limit at 3 × rest. Load read
 * every fixed step from the joint's velocity change (taut) or the spring; over the strength for 3 steps = SNAP (two
 * verlet loose ends, whip crack, sparks). World ends are fixed anchor bodies (core shifts them); world-to-world
 * strings are CLOTHESLINES (a capsule query each step: stop / flip / cut what flies in). A building end feels the
 * horizontal pull: enough N·s and it topples toward it (D03 / city collapse, else a D01 blast at the base).
 */
export class Strings implements FeatureSystem, StringsApi {
  readonly name = 'strings';
  private readonly list_: Str[] = [];
  private serial = 0;
  kind: StringKind = 'rope';
  slack = STR.slack;
  chainMode = false;
  snaps = 0;
  private hook: End | null = null;
  private readonly hookEnd_ = new End();
  private ribbon: Ribbon | null = null;
  private strands: Strands | null = null;
  readonly sound: StringSound;
  private readonly maxStrings: number;
  // input state
  private keyDown = false;
  private keyT = 0;
  private keyCut = false;
  private padDown = false;
  private padT = 0;
  private padCut = false;
  // UI chip
  private chip: HTMLDivElement | null = null;
  private chipT = 0;
  private chipSig = -1;
  private hookSerial = 0;
  private rebind = false;
  private stepN = 0;
  private slowT = 0;
  private qCols = new Float64Array(MAX_Q);
  private qN = 0;
  private readonly qCb = (c: RAPIER_T.Collider): boolean => {
    this.qCols[this.qN++] = c.handle;
    return this.qN < MAX_Q;
  };
  private sweepBudget = 0;
  private clock = 0;
  private readonly offs: (() => void)[] = [];
  private readonly onWheel = (e: WheelEvent) => this.wheel(e);

  constructor(readonly ctx: GameContext) {
    this.sound = new StringSound(ctx);
    const phone = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
    this.maxStrings = phone ? STR.maxPhone : STR.max;
    ctx.input.registerAction(TIE_ACTION, {
      label: 'God strings: hook / tie (Shift = rope·steel·bungee, Alt = chain, hold = cut, wheel = length)',
      keys: ['Digit9'],
      touch: 'context',
      modes: 'all',
    });
    ctx.ui.addButton({
      id: 'strings.tieAhead',
      slot: 'context',
      label: "Tie to what's ahead",
      icon: '🔗',
      modes: 'all',
      priority: 20,
      touchOnly: true,
      visible: () => !!this.hook,
      onPress: () => this.toastRes(this.tieAhead()),
    });
  }

  init(): void {
    const ctx = this.ctx;
    this.ribbon = new Ribbon(ctx, Math.max(this.maxStrings, 12) + 48);
    this.strands = new Strands(ctx, 48);
    this.strands.onSweep = (x, y, z, sp) => this.sweepAt(x, y, z, sp);
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
      ev.on('physicsBudget.cleanup', () => this.clearAll()),
      ev.on('carReset', () => this.snapMe()),
      ev.on('controlChanged', () => (this.rebind = true)),
      ev.on('modeChanged', () => (this.rebind = true)),
      // T2-N10-b: the size ray re-sized a body: its string anchors move with its surface
      ev.on('size.scaled', (e) => this.rescaled(e.body, e.ratio)),
    );
    window.addEventListener('wheel', this.onWheel, { capture: true, passive: false });
  }

  // ─────────────────────────────── API ───────────────────────────────
  get hooked(): string | null {
    return this.hook ? this.hook.label : null;
  }

  list(): StringInfo[] {
    return this.list_.map((s) => ({
      id: s.id,
      kind: s.kind,
      a: s.a.label,
      b: s.b.label,
      length: Math.round(s.length * 10) / 10,
      tension: Math.round(s.load),
      max: Number.isFinite(strengthOf(s.kind)) ? Math.round(strengthOf(s.kind)) : -1,
      clothesline: s.cloth,
      ...(s.pull > 0 ? { pull: Math.round(s.pull) } : {}),
    }));
  }

  setKind(k: StringKind): string {
    this.kind = k;
    this.chipT = 2;
    this.used();
    return `${KIND_ICON[k]} ${k.toUpperCase()}`;
  }

  setSlack(v: number): string {
    this.slack = THREE.MathUtils.clamp(v, 1, STR.slackMax);
    this.chipT = 2;
    return `length = ${this.slack.toFixed(2)} × the distance${this.slack <= 1.001 ? ' (taut)' : ''}`;
  }

  setChain(on: boolean): string {
    this.chainMode = on;
    this.chipT = 2;
    if (!on && this.hook) this.hook = null;
    return on ? '⛓ chain mode: every tie adds a link from the last one' : 'chain mode off';
  }

  hookEnd(e: End): string {
    this.hook = this.hookEnd_.copy(e);
    this.hookSerial++;
    this.sound.hook();
    this.chipT = 3;
    this.used();
    return `🪝 hooked ${e.label}: now tie it (9 / 🔗)`;
  }

  hookAhead(): string {
    const e = new End();
    if (!pickAhead(this.ctx, e)) return 'error: nothing to hook here (and you have no body in this mode)';
    return this.hookEnd(e);
  }

  hookMe(): string {
    const e = new End();
    if (!meEnd(this.ctx, e)) return 'error: you have no body to tie in this mode';
    return this.hookEnd(e);
  }

  tieAhead(): string {
    const e = new End();
    if (!pickAhead(this.ctx, e)) return 'error: nothing there';
    return this.tieTo(e);
  }

  tieTo(e: End, kind?: StringKind, length?: number): string {
    if (!this.hook) return this.hookEnd(e);
    const h = this.hook;
    const r = this.tie(h, e, kind, length, this.chainMode);
    if (typeof r === 'string') return r;
    if (this.chainMode) this.hookEnd_.copy(r.b);
    else this.hook = null;
    return `${KIND_ICON[r.kind]} ${r.kind} tied: ${r.a.label} ↔ ${r.b.label} (${Math.round(r.length)} m${r.cloth ? ', a CLOTHESLINE' : ''})`;
  }

  tie(a: End, b: End, kind: StringKind = this.kind, length = NaN, chain = false): Str | string {
    const ctx = this.ctx;
    if (!endPos(ctx, a, _a)) return 'error: the first end is gone';
    if (!endPos(ctx, b, _b)) return 'error: the second end is gone';
    if (a.kind !== 'world' && b.kind !== 'world' && a.body === b.body) return 'error: both ends are the same thing';
    const d = _a.distanceTo(_b);
    if (d < 0.5) return 'error: the two ends are the same point';
    if (d > 3200) return 'error: too far apart (3 km max)';
    while (this.list_.length >= this.maxStrings) {
      const old = this.list_[0];
      this.snap(old, old.load, false);
    }
    const s = new Str();
    s.id = ++this.serial;
    s.kind = kind;
    s.a.copy(a);
    s.b.copy(b);
    s.a.pos.copy(_a);
    s.a.prev.copy(_a);
    s.b.pos.copy(_b);
    s.b.prev.copy(_b);
    s.length = Number.isFinite(length) && length > 0.5 ? length : d * (kind === 'steel' && this.slack < 1.05 ? 1 : this.slack);
    s.dist = d;
    s.chain = chain;
    if (!this.link(s)) return 'error: could not make the joint';
    this.list_.push(s);
    this.sound.tie(kind);
    this.used();
    ctx.events.emit('strings.tied', { id: s.id, kind, clothesline: s.cloth });
    if (s.a.kind === 'sky') this.takeSky(s.a.sky);
    if (s.b.kind === 'sky') this.takeSky(s.b.sky);
    return s;
  }

  cut(what: number | 'near' | 'all'): string {
    let n = 0;
    if (what === 'all') {
      n = this.list_.length;
      for (let i = this.list_.length - 1; i >= 0; i--) this.snap(this.list_[i], 0, false, true);
      this.hook = null;
    } else if (what === 'near') {
      const e = new End();
      pickAhead(this.ctx, e);
      endPos(this.ctx, e, _c);
      // the one you look at, else everything within cutRadius of the crosshair point
      const cam = this.ctx.engine.camera;
      cam.getWorldPosition(_w);
      cam.getWorldDirection(_v);
      let best: Str | null = null;
      let bd = 3;
      for (const s of this.list_) {
        const dd = rayToSegment(_w, _v, s.a.pos, s.b.pos);
        const px = dd / Math.max(1, _w.distanceTo(s.a.pos) * 0.02);
        if (px < bd) {
          bd = px;
          best = s;
        }
      }
      if (best) {
        this.snap(best, best.load, false, true);
        n = 1;
      } else {
        const R = STR.cutRadius;
        for (let i = this.list_.length - 1; i >= 0; i--) {
          const s = this.list_[i];
          if (pointToSegment(_c, s.a.pos, s.b.pos) <= R) {
            this.snap(s, s.load, false, true);
            n++;
          }
        }
      }
      if (this.hook) {
        this.hook = null;
        if (!n) return '✂ hook dropped';
      }
    } else {
      const s = this.list_.find((x) => x.id === what);
      if (!s) return `error: no string #${what}`;
      this.snap(s, s.load, false, true);
      n = 1;
    }
    return n ? `✂ cut ${n} string${n === 1 ? '' : 's'}` : 'nothing to cut there';
  }

  /** The god power chord follows the power used last. */
  private used(): void {
    this.ctx.features.god?.usePower?.('strings');
  }

  private toastRes(r: string): void {
    this.ctx.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 1800 });
  }

  // ─────────────────────────────── joints ───────────────────────────────
  private anchorBody(e: End): RAPIER_T.RigidBody | null {
    const world = this.ctx.physics.world;
    const o = this.ctx.origin.offset;
    const b = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(e.abs.x - o.x, e.abs.y, e.abs.z - o.z));
    return b;
  }

  /** T2-N10-b: a body grew / shrank ×ratio: body-space anchors on it scale with it (the rope keeps its length, so a
   *  growing end pulls the string taut: the other end gets yanked). */
  private rescaled(body: number, ratio: number): void {
    if (!(body === body) || !(ratio > 0)) return;
    for (const s of this.list_) {
      const onA = s.a.kind !== 'world' && s.a.body === body;
      const onB = s.b.kind !== 'world' && s.b.body === body;
      if (!onA && !onB) continue;
      if (onA) s.a.local.multiplyScalar(ratio);
      if (onB) s.b.local.multiplyScalar(ratio);
      const j = s.joint;
      if (!j) continue;
      try {
        if (!j.isValid()) continue;
        if (onA) j.setAnchor1(vec(_vt, s.a.local));
        if (onB) j.setAnchor2(vec(_wt, s.b.local));
      } catch {
        /* the joint went with its body */
      }
    }
  }

  /** Bodies + joint for a fresh (or rebound) string. */
  private link(s: Str): boolean {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (s.a.kind === 'world' && s.b.kind === 'world') {
      s.cloth = true;
      this.clothShape(s);
      return true;
    }
    try {
      let ba: RAPIER_T.RigidBody | null;
      let bb: RAPIER_T.RigidBody | null;
      if (s.a.kind === 'world') {
        if (!(s.anchorA === s.anchorA)) s.anchorA = this.anchorBody(s.a)?.handle ?? NaN;
        ba = world.getRigidBody(s.anchorA);
      } else ba = world.getRigidBody(s.a.body);
      if (s.b.kind === 'world') {
        if (!(s.anchorB === s.anchorB)) s.anchorB = this.anchorBody(s.b)?.handle ?? NaN;
        bb = world.getRigidBody(s.anchorB);
      } else bb = world.getRigidBody(s.b.body);
      if (!ba || !bb) return false;
      const L = s.kind === 'bungee' ? s.length * STR.bungeeMaxStretch : s.length;
      const la = s.a.kind === 'world' ? _vt : vec(_vt, s.a.local);
      if (s.a.kind === 'world') la.x = la.y = la.z = 0;
      const lb = s.b.kind === 'world' ? _wt : vec(_wt, s.b.local);
      if (s.b.kind === 'world') lb.x = lb.y = lb.z = 0;
      s.joint = world.createImpulseJoint(RAPIER.JointData.rope(L, la, lb), ba, bb, true);
      ba.wakeUp();
      bb.wakeUp();
      return true;
    } catch (err) {
      reportError('[strings] joint', err);
      return false;
    }
  }

  private unlink(s: Str): void {
    const world = this.ctx.physics.world;
    const j = s.joint;
    s.joint = null;
    if (j) {
      try {
        // a removed body took its joints with it (the handle may be reused): remove only while both bodies live
        const okA = s.a.kind === 'world' ? world.getRigidBody(s.anchorA) : world.getRigidBody(s.a.body);
        const okB = s.b.kind === 'world' ? world.getRigidBody(s.anchorB) : world.getRigidBody(s.b.body);
        if (okA && okB && j.isValid() && world.getImpulseJoint(j.handle)) world.removeImpulseJoint(j, true);
      } catch {
        /* gone */
      }
    }
  }

  private dropAnchors(s: Str): void {
    const world = this.ctx.physics.world;
    for (const h of [s.anchorA, s.anchorB]) {
      if (!(h === h)) continue;
      const b = world.getRigidBody(h);
      if (b) world.removeRigidBody(b);
    }
    s.anchorA = s.anchorB = NaN;
  }

  private clothShape(s: Str): void {
    endPos(this.ctx, s.a, _a);
    endPos(this.ctx, s.b, _b);
    const d = Math.max(0.5, _a.distanceTo(_b));
    s.shape = new RAPIER.Capsule(d * 0.5, STR.clothRadius);
    _v.subVectors(_b, _a).normalize();
    _q.setFromUnitVectors(UP, _v);
    s.rot.x = _q.x;
    s.rot.y = _q.y;
    s.rot.z = _q.z;
    s.rot.w = _q.w;
    s.n.copy(_v);
  }

  // ─────────────────────────────── sky planes on a string ───────────────────────────────
  private takeSky(id: number): void {
    const st = this.ctx.skyTraffic;
    if (!st || id < 0) return;
    st.pin(id, 900);
    const p = st.byId(id);
    if (p && !p.hit) st.control(id, this.skyCtrl);
  }

  private releaseSky(id: number): void {
    const st = this.ctx.skyTraffic;
    if (!st || id < 0) return;
    // still tied by another string?
    for (const s of this.list_) if (!s.dead && ((s.a.kind === 'sky' && s.a.sky === id) || (s.b.kind === 'sky' && s.b.sky === id))) return;
    const p = st.byId(id);
    if (p && !p.hit && p.ctrl === this.skyCtrl) st.control(id, null);
  }

  /** A tied sky plane flies itself through physics (the string swings it): thrust toward cruise, lift, nose on the
   *  velocity, bank from the turn; too slow or too low = it falls (markHit). */
  private readonly skyCtrl = (p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void => {
    b.linvel(_vt);
    const sp = Math.sqrt(_vt.x * _vt.x + _vt.y * _vt.y + _vt.z * _vt.z);
    const m = Math.max(1, b.mass());
    const cruise = Math.max(40, p.cruise);
    if (sp < cruise * STR.stallFrac) {
      this.ctx.skyTraffic?.markHit(p);
      return;
    }
    const fx = _vt.x / sp, fy = _vt.y / sp, fz = _vt.z / sp;
    const acc = THREE.MathUtils.clamp((cruise - sp) * 0.8, -2, STR.planeThrust);
    const lift = 9.81 * Math.min(1.1, (sp / cruise) ** 2);
    _imp.x = fx * acc * m * dt;
    _imp.y = (fy * acc + lift) * m * dt;
    _imp.z = fz * acc * m * dt;
    b.applyImpulse(_imp, true);
    const yaw = Math.atan2(fx, fz);
    let turn = yaw - p.yaw;
    turn = Math.atan2(Math.sin(turn), Math.cos(turn)) / Math.max(1e-3, dt);
    p.yaw = yaw;
    p.turn = turn;
    const bankT = THREE.MathUtils.clamp(-Math.atan((turn * sp) / 9.81), -1.4, 1.4);
    p.bank += (bankT - p.bank) * Math.min(1, dt * 3);
    _e.set(-Math.asin(THREE.MathUtils.clamp(fy, -1, 1)), yaw, p.bank);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    _wt.x = _wt.y = _wt.z = 0;
    b.setAngvel(_wt, true);
    p.speed = sp;
    p.vel.set(_vt.x, _vt.y, _vt.z);
    if ((this.stepN & 15) === 0) {
      b.translation(_tt);
      if (_tt.y < groundAt(this.ctx, _tt.x, _tt.z) + 12) this.ctx.skyTraffic?.markHit(p);
    }
  };

  // ─────────────────────────────── fixed step ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.stepN++;
    if (!this.list_.length) return;
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (this.rebind || (this.stepN % 30) === 0) this.checkMe();
    for (let i = this.list_.length - 1; i >= 0; i--) {
      const s = this.list_[i];
      s.age += dt;
      const okA = endPos(ctx, s.a, s.a.pos);
      const okB = endPos(ctx, s.b, s.b.pos);
      if (!okA || !okB) {
        // a removed body (despawned, broken up, cleaned): the string snaps
        this.snap(s, s.load, false);
        continue;
      }
      // a teleport (reset, Become far away, a respawned body): let go quietly
      const jumpA = s.a.pos.distanceToSquared(s.a.prev);
      const jumpB = s.b.pos.distanceToSquared(s.b.prev);
      if (jumpA > 3600 || jumpB > 3600) {
        this.snap(s, 0, true);
        continue;
      }
      s.a.prev.copy(s.a.pos);
      s.b.prev.copy(s.b.pos);
      _v.subVectors(s.b.pos, s.a.pos);
      const d = _v.length();
      s.dist = d;
      if (d > 1e-4) s.n.copy(_v).multiplyScalar(1 / d);
      if (s.cloth) {
        this.clothStep(s, dt);
        continue;
      }
      const bA = s.a.kind === 'world' ? null : world.getRigidBody(s.a.body);
      const bB = s.b.kind === 'world' ? null : world.getRigidBody(s.b.body);
      const dynA = !!bA && bA.isDynamic();
      const dynB = !!bB && bB.isDynamic();
      s.va0 = bA ? pointVel(bA, s.a.pos, s.n) : 0;
      s.vb0 = bB ? pointVel(bB, s.b.pos, s.n) : 0;
      const vRel = s.vb0 - s.va0; // > 0 = separating
      const L = s.length;
      const wasTaut = s.taut;
      s.taut = s.kind === 'bungee' ? d > L : d >= L * 0.985;
      if (!wasTaut && d >= L * 0.97 && vRel > STR.tautShock) this.tautMoment(s, vRel);
      // our own forces: the bungee's spring, steel's push back
      s.springF = 0;
      if (dynA || dynB) {
        const mA = dynA ? Math.max(1, bA!.mass()) : Infinity;
        const mB = dynB ? Math.max(1, bB!.mass()) : Infinity;
        const mu = Number.isFinite(mA) && Number.isFinite(mB) ? (mA * mB) / (mA + mB) : Math.min(mA, mB);
        let F = 0;
        if (s.kind === 'bungee' && d > L) {
          const w = STR.bungeeOmega;
          F = Math.max(0, mu * w * w * (d - L) + 2 * STR.bungeeZeta * mu * w * vRel);
          s.springF = F;
        } else if (s.kind === 'steel' && d < L * STR.steelPush) {
          const w = STR.steelOmega;
          F = -Math.max(0, mu * w * w * (L * STR.steelPush - d) - 2 * STR.steelZeta * mu * w * vRel);
        }
        if (F !== 0) {
          // F > 0 pulls the ends together (A along +n, B along −n); F < 0 pushes them apart
          const J = F * dt;
          if (dynA) {
            _imp.x = s.n.x * J;
            _imp.y = s.n.y * J;
            _imp.z = s.n.z * J;
            vec(_pt, s.a.pos);
            bA!.applyImpulseAtPoint(_imp, _pt, true);
          }
          if (dynB) {
            _imp.x = -s.n.x * J;
            _imp.y = -s.n.y * J;
            _imp.z = -s.n.z * J;
            vec(_pt, s.b.pos);
            bB!.applyImpulseAtPoint(_imp, _pt, true);
          }
        }
        // a taut string keeps its bodies awake (and thawed)
        if (s.taut && (this.stepN & 31) === 0) {
          if (bA?.isSleeping()) bA.wakeUp();
          if (bB?.isSleeping()) bB.wakeUp();
        }
      }
    }
  }

  postStep(dt: number): void {
    if (!this.list_.length || dt <= 0) return;
    const ctx = this.ctx;
    const world = ctx.physics.world;
    for (let i = this.list_.length - 1; i >= 0; i--) {
      const s = this.list_[i];
      if (s.cloth || !s.joint) continue;
      const bA = s.a.kind === 'world' ? null : world.getRigidBody(s.a.body);
      const bB = s.b.kind === 'world' ? null : world.getRigidBody(s.b.body);
      if ((s.a.kind !== 'world' && !bA) || (s.b.kind !== 'world' && !bB)) continue; // next fixed step snaps it
      if (!endPos(ctx, s.a, _a) || !endPos(ctx, s.b, _b)) continue;
      const d = _a.distanceTo(_b);
      const n = s.n;
      let F = s.springF;
      const limit = s.kind === 'bungee' ? s.length * STR.bungeeMaxStretch : s.length;
      if (d >= limit * 0.985) {
        // the joint's pull = the velocity change along the axis it caused (minus gravity's share)
        const gn = -9.81 * n.y * dt;
        if (bA && bA.isDynamic()) {
          const dv = pointVel(bA, _a, n) - s.va0 - gn;
          F = Math.max(F, (Math.max(1, bA.mass()) * dv) / dt);
        }
        if (bB && bB.isDynamic()) {
          const dv = -(pointVel(bB, _b, n) - s.vb0 - gn);
          F = Math.max(F, (Math.max(1, bB.mass()) * dv) / dt);
        }
      }
      if (!(F > 0)) F = 0;
      s.load += (F - s.load) * Math.min(1, dt / Math.max(0.02, STR.shockTau));
      if (s.load > s.peak) s.peak = s.load;
      const lim = strengthOf(s.kind);
      if (s.load > lim) {
        if (++s.over >= STR.snapSteps) {
          this.snap(s, s.load, false);
          continue;
        }
      } else s.over = 0;
      // tower pull: a world end on a building feels the horizontal share of the load
      if (s.a.dh || s.b.dh || s.a.height > 0 || s.b.height > 0) this.towerPull(s, dt);
    }
  }

  // ─────────────────────────────── tower pull ───────────────────────────────
  private towerPull(s: Str, dt: number): void {
    const hz = Math.sqrt(s.n.x * s.n.x + s.n.z * s.n.z);
    s.pull = s.pull * (1 - STR.towerLeak * dt) + s.load * hz * dt;
    for (let k = 0; k < 2; k++) {
      const e = k === 0 ? s.a : s.b;
      if (e.kind !== 'world' || (!e.dh && e.height <= 0)) continue;
      if (e.dh?.dead) continue;
      const need = STR.towerPull * Math.max(0.5, e.height / 50);
      if (s.pull < need) continue;
      // pulled toward the other end
      const sign = e === s.a ? 1 : -1;
      const dx = (s.n.x * sign) / Math.max(1e-6, hz), dz = (s.n.z * sign) / Math.max(1e-6, hz);
      this.topple(e, dx, dz);
      this.snap(s, s.load, false);
      return;
    }
  }

  private topple(e: End, dx: number, dz: number): void {
    const ctx = this.ctx;
    _v.set(dx, 0, dz).normalize();
    let how = '';
    const own = e.dh?.spec.owner as { topple?: (d: THREE.Vector3, o?: { segment?: number }) => void } | undefined;
    if (own && typeof own.topple === 'function') {
      try {
        own.topple(_v.clone(), { segment: 0 });
        how = 'd03';
      } catch (err) {
        reportError('[strings] topple', err);
      }
    }
    if (!how) {
      const cd = ctx.cityDamage as unknown as { lots?: () => { id: number; set: { name: string }; ax: number; az: number; w: number; d: number; ruined: boolean; handle: unknown }[] } | undefined;
      const lots = typeof cd?.lots === 'function' ? cd.lots() : null;
      if (lots && ctx.commands.has('collapse')) {
        let best: (typeof lots)[number] | null = null;
        let bd = Infinity;
        for (const l of lots) {
          if (l.ruined) continue;
          if (e.dh && l.handle === e.dh) {
            best = l;
            break;
          }
          const dd = len2(l.ax - e.abs.x, l.az - e.abs.z);
          if (dd < Math.max(l.w, l.d) * 0.75 + 8 && dd < bd) {
            bd = dd;
            best = l;
          }
        }
        if (best) {
          const deg = Math.round(((Math.atan2(_v.x, -_v.z) * 180) / Math.PI + 360) % 360);
          const r = ctx.commands.exec(`collapse topple ${best.id} set ${best.set.name} dir ${deg}`);
          if (!r.startsWith('error')) how = 'city';
        }
      }
    }
    if (!how && ctx.damage) {
      // D01 fallback: the base on the far side gives way
      endPos(ctx, e, _c);
      const g = groundAt(ctx, _c.x, _c.z);
      _c.set(_c.x - _v.x * 4, g + 2, _c.z - _v.z * 4);
      const hp = e.dh && Number.isFinite(e.dh.hp) ? e.dh.hp : 1e5;
      ctx.damage.apply({ position: _c, radius: Math.max(8, e.height * 0.3), impulse: 30, kind: 'explosion', damage: hp + 1e4, target: e.dh ?? undefined, dir: _v, source: 'strings.pull', legacyEvent: true });
      how = 'd01';
    }
    endPos(ctx, e, _c);
    ctx.events.emit('toast', { text: '🏚 The tower gives way: it topples toward the pull', ms: 2200 });
    ctx.events.emit('bigMoment', { position: _c.clone(), score: 1.8, kind: 'strings.topple', radius: Math.max(40, e.height) });
    ctx.events.emit('strings.topple', { at: _c.clone(), dir: _v.clone(), how });
    this.slow(1.2);
  }

  // ─────────────────────────────── clotheslines ───────────────────────────────
  private clothStep(s: Str, dt: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!s.shape) this.clothShape(s);
    _cen.x = (s.a.pos.x + s.b.pos.x) * 0.5;
    _cen.y = (s.a.pos.y + s.b.pos.y) * 0.5;
    _cen.z = (s.a.pos.z + s.b.pos.z) * 0.5;
    this.qN = 0;
    const qc = this.qCols;
    try {
      world.intersectionsWithShape(_cen, s.rot, s.shape!, this.qCb, RAPIER.QueryFilterFlags.EXCLUDE_FIXED, CLOTH_FILTER);
    } catch {
      this.qN = 0;
    }
    const now = this.clock;
    for (let k = 0; k < this.qN; k++) {
      const col = world.getCollider(qc[k]);
      const b = col?.parent();
      if (!b || !b.isDynamic()) continue;
      const bh = b.handle;
      let recent = false;
      for (let j = 0; j < s.hitN; j++) if (s.hitB[j] === bh && now - s.hitT[j] < 0.5) recent = true;
      if (recent) continue;
      b.linvel(_vt);
      _v.set(_vt.x, _vt.y, _vt.z);
      _w.copy(s.n).multiplyScalar(_v.dot(s.n));
      _v.sub(_w); // perpendicular to the cable
      const sp = _v.length();
      if (sp < STR.clothMinSpeed) continue;
      // remember it
      const slot = s.hitN < 8 ? s.hitN++ : (this.stepN & 7);
      s.hitB[slot] = bh;
      s.hitT[slot] = now;
      this.clothHit(s, b, col!.handle, _v, sp, dt);
      if (s.dead) return;
    }
  }

  private clothHit(s: Str, b: RAPIER_T.RigidBody, colH: number, vPerp: THREE.Vector3, sp: number, _dt: number): void {
    const ctx = this.ctx;
    const m = Math.max(1, b.mass());
    const strength = strengthOf(s.kind);
    const share = s.kind === 'steel' ? STR.clothStopSteel : s.kind === 'rope' ? STR.clothStopRope : STR.clothBounceBungee;
    let J = Math.min(sp * m * share, STR.clothCap * Math.max(0.1, STR.strength));
    const Feq = (sp * m * share) / 0.1;
    const snapIt = Feq > STR.clothSnapK * strength;
    if (snapIt) J *= 0.35;
    _c.copy(vPerp).multiplyScalar(1 / sp); // direction of travel across the cable
    // contact = the closest point of the cable to the body
    b.translation(_tt);
    _a.set(_tt.x, _tt.y, _tt.z);
    const u = closestParam(_a, s.a.pos, s.b.pos);
    _b.copy(s.a.pos).lerp(s.b.pos, u);
    _imp.x = -_c.x * J;
    _imp.y = -_c.y * J + (s.kind === 'bungee' ? m * 3 : 0);
    _imp.z = -_c.z * J;
    vec(_pt, _b);
    b.applyImpulseAtPoint(_imp, _pt, true);
    const tag = ctx.physics.tagOf(colH);
    const sky = skyOf(ctx, b.handle);
    const isPlane = !!sky || tag?.kind === 'plane' || tag?.kind === 'wreck' || b.handle === ctx.planes.currentTracked?.body?.handle;
    if (isPlane) {
      const tracked = sky ? sky.tracked : ctx.planes.currentTracked ?? null;
      const part = (tag?.data as { part?: string } | undefined)?.part ?? 'wingMidL';
      const amount = STR.clothPlaneDamage * Math.min(2.5, sp / 70) * (s.kind === 'steel' ? 1 : 0.6);
      if (tracked && ctx.breakup.damagePart) {
        try {
          ctx.breakup.damagePart(tracked, part, amount, { kind: 'impact', at: _b, radius: 7, source: 'strings.clothesline' });
        } catch (err) {
          reportError('[strings] damagePart', err);
        }
      } else ctx.damage?.apply({ position: _b, radius: 5, impulse: 6, damage: amount * 3, kind: 'impact', source: 'strings.clothesline', push: false });
    } else {
      // cars and props: flipped over the line
      if (m > 200) {
        _w.crossVectors(UP, _c).normalize();
        const L = m * (s.kind === 'steel' ? 9 : 6) * Math.min(1.5, sp / 25);
        _imp.x = _w.x * L;
        _imp.y = _w.y * L;
        _imp.z = _w.z * L;
        b.applyTorqueImpulse(_imp, true);
        _imp.x = 0;
        _imp.y = m * Math.min(9, sp * 0.25);
        _imp.z = 0;
        b.applyImpulse(_imp, true);
      }
      ctx.damage?.apply({ position: _b, radius: 2.5, impulse: 3, damage: m < 4500 ? 250 : 500, kind: 'impact', source: 'strings.clothesline', push: false });
    }
    // the look: the cable bows, sparks run along it, a deep twang
    const bowK = Math.min(30, sp * 0.45) * (s.kind === 'bungee' ? 1.6 : s.kind === 'rope' ? 1.2 : 1);
    s.bowV.addScaledVector(_c, bowK * 5);
    s.sparkU = u;
    s.sparkT = 0.45;
    s.sparkTick = 0;
    ctx.fx.sparks(_b, _c.clone().negate(), Math.min(3, 0.6 + sp / 40));
    this.sound.twang(Math.min(1, sp / 80) * (isPlane ? 1 : 0.7));
    ctx.events.emit('strings.clothesline', { at: _b.clone(), speed: sp, plane: isPlane });
    if (isPlane || sp > 30) ctx.events.emit('bigMoment', { position: _b.clone(), score: isPlane ? 2 : 1.1, kind: 'strings.clothesline', radius: isPlane ? 60 : 20 });
    if (isPlane) this.slow(0.9);
    if (snapIt) this.snap(s, Feq, false);
  }

  /** A clothesline half sweeping through the street: lamp posts and light props in its path. */
  private sweepAt(x: number, y: number, z: number, sp: number): void {
    if (sp < 6 || this.sweepBudget <= 0) return;
    this.sweepBudget--;
    const D = this.ctx.damage;
    _c.set(x, y, z);
    if (D) D.apply({ position: _c, radius: 2.5, impulse: 5, damage: 120, kind: 'impact', source: 'strings.whip', push: true });
    else this.ctx.physics.applyRadialImpulse(_c, 3, 5, G.PROP | G.DEBRIS, 0.3);
  }

  // ─────────────────────────────── snaps ───────────────────────────────
  /** Remove a string. quiet = no fx (teleports, cleanup); cut = a deliberate cut (a softer sound). */
  private snap(s: Str, force: number, quiet: boolean, cut = false): void {
    if (s.dead) return;
    s.dead = true;
    const ctx = this.ctx;
    const i = this.list_.indexOf(s);
    if (i >= 0) this.list_.splice(i, 1);
    this.unlink(s);
    this.dropAnchors(s);
    if (s.a.kind === 'sky') this.releaseSky(s.a.sky);
    if (s.b.kind === 'sky') this.releaseSky(s.b.sky);
    if (quiet) return;
    this.snaps++;
    const pa = s.a.pos, pb = s.b.pos;
    _c.copy(pa).lerp(pb, 0.5);
    const lim = strengthOf(s.kind);
    const power = cut ? 0.25 : Number.isFinite(lim) ? Math.min(1, force / lim) : 0.6;
    const recoil = cut ? 8 : Math.min(90, 14 + force / 1.5e5);
    const sweep = s.cloth && !cut ? STR.whipSweep : 0;
    const st = this.strands;
    if (st) {
      st.spawn(s.kind, pa.x, pa.y, pa.z, _c.x, _c.y, _c.z, recoil, s.a.kind === 'world' ? NaN : s.a.body, s.a.kind === 'world' ? null : s.a.local, sweep);
      st.spawn(s.kind, pb.x, pb.y, pb.z, _c.x, _c.y, _c.z, recoil, s.b.kind === 'world' ? NaN : s.b.body, s.b.kind === 'world' ? null : s.b.local, sweep);
    }
    this.sound.crack(s.kind, power);
    if (!cut) {
      _v.subVectors(pb, pa).normalize();
      ctx.fx.sparks(pa, _v, 1 + power * 2);
      _v.negate();
      ctx.fx.sparks(pb, _v, 1 + power * 2);
    }
    if (!cut && force > STR.bigSnap) {
      ctx.damage?.apply({ position: pa, radius: 3, impulse: 4, kind: 'impact', source: 'strings.snap', push: true });
      ctx.damage?.apply({ position: pb, radius: 3, impulse: 4, kind: 'impact', source: 'strings.snap', push: true });
      ctx.events.emit('bigMoment', { position: _c.clone(), score: Math.min(2, 1 + force / 2e7), kind: 'strings.snap', radius: Math.max(20, s.dist * 0.5) });
    }
    if (!cut) ctx.events.emit('strings.snap', { at: _c.clone(), force, kind: s.kind });
  }

  private tautMoment(s: Str, vRel: number): void {
    const ctx = this.ctx;
    // the moving end (the faster one) is the subject
    const big = s.a.kind === 'sky' || s.b.kind === 'sky' || vRel > STR.tautShock * 1.6;
    const at = Math.abs(s.va0) > Math.abs(s.vb0) ? s.a.pos : s.b.pos;
    ctx.events.emit('strings.taut', { at: at.clone(), speed: vRel });
    ctx.events.emit('bigMoment', { position: at.clone(), score: Math.min(2.2, vRel / 40), kind: 'strings.taut', radius: Math.max(30, s.length * 0.5) });
    this.sound.crack(s.kind, 0.35);
    if (big) this.slow(0.8);
  }

  private slow(seconds: number): void {
    if (STR.tautSlowmo >= 1) return;
    this.slowT = Math.max(this.slowT, seconds);
    this.ctx.game.holdTimeScale('strings', STR.tautSlowmo);
  }

  /** The player's body changed (Become, mode): 'me' ends follow the new body when it is near, else they let go. */
  private checkMe(): void {
    const had = this.rebind;
    this.rebind = false;
    let any = false;
    for (const s of this.list_) if (s.a.kind === 'me' || s.b.kind === 'me') any = true;
    if (!any) return;
    const ctx = this.ctx;
    const pb = playerBody(ctx);
    for (let i = this.list_.length - 1; i >= 0; i--) {
      const s = this.list_[i];
      for (let k = 0; k < 2; k++) {
        const e = k === 0 ? s.a : s.b;
        if (e.kind !== 'me' || s.dead) continue;
        if (pb && pb.handle === e.body) continue;
        if (!pb) {
          if (had) this.snap(s, 0, true);
          continue;
        }
        pb.translation(_tt);
        const dd = len3(_tt.x - e.pos.x, _tt.y - e.pos.y, _tt.z - e.pos.z);
        if (dd > 60) {
          this.snap(s, 0, true);
          continue;
        }
        this.unlink(s);
        e.body = pb.handle;
        e.local.set(0, 0, 0);
        e.pos.set(_tt.x, _tt.y, _tt.z);
        e.prev.copy(e.pos);
        if (!this.link(s)) this.snap(s, 0, true);
      }
    }
  }

  private snapMe(): void {
    for (let i = this.list_.length - 1; i >= 0; i--) {
      const s = this.list_[i];
      if (s.a.kind === 'me' || s.b.kind === 'me') this.snap(s, 0, true);
    }
    if (this.hook?.kind === 'me') this.hook = null;
  }

  clearAll(): void {
    for (let i = this.list_.length - 1; i >= 0; i--) this.snap(this.list_[i], 0, true);
    this.hook = null;
    this.strands?.clear();
  }

  private shift(dx: number, dz: number): void {
    for (const s of this.list_) {
      for (const e of [s.a, s.b]) {
        e.pos.x -= dx;
        e.pos.z -= dz;
        e.prev.x -= dx;
        e.prev.z -= dz;
      }
    }
    if (this.hook) {
      this.hook.pos.x -= dx;
      this.hook.pos.z -= dz;
      this.hook.prev.x -= dx;
      this.hook.prev.z -= dz;
    }
    this.strands?.shift(dx, dz);
  }

  // ─────────────────────────────── input ───────────────────────────────
  private wheel(e: WheelEvent): void {
    if (!this.ctx.input.isKeyDown('Digit9')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.setSlack(this.slack + (e.deltaY < 0 ? 0.1 : -0.1));
    this.keyCut = true; // a wheel turn is not a tap
  }

  private input(realDt: number): void {
    const inp = this.ctx.input;
    if (inp.pressed(TIE_ACTION)) {
      this.keyDown = true;
      this.keyT = 0;
      this.keyCut = false;
      const shift = inp.isKeyDown('ShiftLeft') || inp.isKeyDown('ShiftRight');
      const alt = inp.isKeyDown('AltLeft') || inp.isKeyDown('AltRight');
      if (shift) {
        this.keyCut = true;
        const k = KINDS[(KINDS.indexOf(this.kind) + 1) % KINDS.length];
        this.toastRes(this.setKind(k));
      } else if (alt) {
        this.keyCut = true;
        this.toastRes(this.setChain(!this.chainMode));
      }
    }
    if (this.keyDown) {
      if (inp.held(TIE_ACTION)) {
        this.keyT += realDt;
        if (!this.keyCut && this.keyT >= STR.cutHold) {
          this.keyCut = true;
          this.toastRes(this.cut('near'));
        }
      } else {
        this.keyDown = false;
        if (!this.keyCut) this.tap();
      }
    }
    // pad: View + RB, while strings are the god power used last (or nobody used one yet)
    const g = this.ctx.features.god;
    const mine = !g || !g.power || g.power === 'strings';
    const held = mine && inp.held(POWER_ACTION);
    if (held) {
      if (!this.padDown) {
        this.padDown = true;
        this.padT = 0;
        this.padCut = false;
      }
      this.padT += realDt;
      if (!this.padCut && this.padT >= STR.cutHold) {
        this.padCut = true;
        this.toastRes(this.cut('near'));
      }
    } else if (this.padDown) {
      this.padDown = false;
      if (!this.padCut) this.tap();
    }
  }

  private tap(): void {
    this.toastRes(this.hook ? this.tieAhead() : this.hookAhead());
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.clock += dt;
    this.sweepBudget = 4;
    this.input(realDt);
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('strings', null);
    }
    if (this.hook && this.hook.kind !== 'world' && !ctx.physics.world.getRigidBody(this.hook.body)) this.hook = null;
    this.strands?.update(dt);
    this.render(dt, alpha);
    this.chipUpdate(realDt);
  }

  private render(dt: number, alpha: number): void {
    const R = this.ribbon;
    if (!R) return;
    const ctx = this.ctx;
    R.begin();
    const segs = Math.min(SLOT_PTS - 1, this.maxStrings <= STR.maxPhone ? STR.segmentsPhone : STR.segments);
    const cam = ctx.engine.camera.position;
    let creak = 0;
    let cans = 0;
    let chainN = 0;
    let sparks = 4;
    for (const s of this.list_) {
      this.visualPos(s.a, alpha, _a);
      this.visualPos(s.b, alpha, _b);
      // clothesline bow: a damped spring on the mid point (game time)
      if (s.cloth && (s.bowV.lengthSq() > 1e-4 || s.bow.lengthSq() > 1e-4)) {
        const w = 5, z = 0.22;
        const h = Math.min(dt, 1 / 30);
        s.bowV.addScaledVector(s.bow, -w * w * h).multiplyScalar(Math.max(0, 1 - 2 * z * w * h));
        s.bow.addScaledVector(s.bowV, h);
      }
      const d = _a.distanceTo(_b);
      const L = s.length;
      const sag = s.cloth || s.taut || d >= L ? 0 : Math.sqrt(Math.max(0, (3 * d * (L - d)) / 8));
      const n = segs + 1;
      for (let i = 0; i < n; i++) {
        const t = i / segs;
        const o = i * 3;
        const k = 4 * t * (1 - t);
        const bk = Math.sin(Math.PI * t);
        _pts[o] = _a.x + (_b.x - _a.x) * t + s.bow.x * bk;
        _pts[o + 1] = _a.y + (_b.y - _a.y) * t - sag * k + s.bow.y * bk;
        _pts[o + 2] = _a.z + (_b.z - _a.z) * t + s.bow.z * bk;
      }
      const lim = strengthOf(s.kind);
      const frac = Number.isFinite(lim) ? s.load / lim : 0;
      const heat = frac > 0.55 ? (frac - 0.55) / 0.45 : 0;
      const c = COL[s.kind];
      const r = s.kind === 'rope' ? STR.ropeRadius : s.kind === 'steel' ? STR.steelRadius : STR.bungeeRadius;
      R.line(_pts, n, r, c[0], c[1], c[2], heat, 1);
      R.hook(_a.x, _a.y, _a.z, s.a.kind === 'world' ? 0.9 : 0.5, HOOK_COL[s.kind]);
      R.hook(_b.x, _b.y, _b.z, s.b.kind === 'world' ? 0.9 : 0.5, HOOK_COL[s.kind]);
      if (frac > creak && _a.distanceToSquared(cam) < 250000) creak = frac;
      // sparks running along a clothesline after a hit
      if (s.sparkT > 0) {
        s.sparkT -= dt;
        s.sparkTick -= dt;
        if (s.sparkTick <= 0 && sparks > 0) {
          s.sparkTick = 0.04;
          sparks--;
          const run = (0.45 - s.sparkT) * (60 / Math.max(20, d));
          for (let sgn = -1; sgn <= 1; sgn += 2) {
            const u = s.sparkU + sgn * run;
            if (u < 0 || u > 1) continue;
            _c.copy(_a).lerp(_b, u).addScaledVector(s.bow, Math.sin(Math.PI * u));
            ctx.fx.sparks(_c, UP, 0.7);
          }
        }
      }
      // wedding cans: chain links dragging on the road
      if (s.chain) {
        chainN++;
        const bB = s.b.kind === 'world' ? null : ctx.physics.world.getRigidBody(s.b.body);
        if (bB) {
          bB.linvel(_vt);
          const sp = len3(_vt.x, _vt.y, _vt.z);
          cans = Math.max(cans, sp / 40);
          if (sp > 8 && sparks > 0 && Math.random() < dt * 10) {
            const g = groundAt(ctx, _b.x, _b.z);
            if (_b.y - g < 1.6) {
              sparks--;
              _c.set(_b.x, g + 0.2, _b.z);
              ctx.fx.sparks(_c, UP, Math.min(2, sp / 20));
            }
          }
        }
      }
    }
    // loose strands
    const st = this.strands;
    if (st) {
      for (const sd of st.list) {
        if (!sd.alive) continue;
        const c = COL[sd.kind];
        const fade = sd.age > STR.strandLife - 1.5 ? Math.max(0, (STR.strandLife - sd.age) / 1.5) : 1;
        const r = sd.kind === 'rope' ? STR.ropeRadius : sd.kind === 'steel' ? STR.steelRadius : STR.bungeeRadius;
        R.line(sd.p, sd.n, r, c[0], c[1], c[2], sd.age < 0.25 ? 1 - sd.age * 4 : 0, fade);
      }
    }
    // the pending hook pulses
    const h = this.hook;
    if (h && endPos(ctx, h, _c)) {
      const p = 0.7 + 0.35 * Math.sin(this.clock * 8);
      R.hook(_c.x, _c.y, _c.z, p, 0xffe39a);
    }
    R.end();
    this.sound.loops(creak, chainN >= STR.cansChain ? cans : 0);
  }

  /** The end's anchor as drawn (bodies: back along their velocity by the interpolation lag). */
  private visualPos(e: End, alpha: number, out: THREE.Vector3): void {
    if (!endPos(this.ctx, e, out)) {
      out.copy(e.pos);
      return;
    }
    if (e.kind === 'world') return;
    const b = this.ctx.physics.world.getRigidBody(e.body);
    if (!b) return;
    b.linvel(_vt);
    const lag = (1 - alpha) / 60;
    out.x -= _vt.x * lag;
    out.y -= _vt.y * lag;
    out.z -= _vt.z * lag;
  }

  // ─────────────────────────────── chip ───────────────────────────────
  private chipUpdate(realDt: number): void {
    if (this.chipT > 0) this.chipT -= realDt;
    const show = !!this.hook || this.chipT > 0 || this.keyDown;
    if (!show) {
      if (this.chip && this.chip.style.display !== 'none') this.chip.style.display = 'none';
      return;
    }
    if (!this.chip) {
      const el = document.createElement('div');
      el.className = 'feat-strings-chip';
      el.dataset.feature = 'strings';
      el.style.cssText =
        'position:fixed;left:50%;top:calc(50% + 34px);transform:translateX(-50%);z-index:15;pointer-events:none;' +
        'font:600 13px/1.3 system-ui,sans-serif;color:#fff4e0;background:rgba(40,34,60,.72);border:1px solid rgba(255,227,154,.5);' +
        'border-radius:12px;padding:4px 10px;white-space:nowrap;text-shadow:0 1px 2px #0008';
      document.body.appendChild(el);
      this.chip = el;
    }
    let maxT = 0;
    for (const s of this.list_) {
      const lim = strengthOf(s.kind);
      if (Number.isFinite(lim)) maxT = Math.max(maxT, s.load / lim);
    }
    const sig =
      KINDS.indexOf(this.kind) + 4 * Math.round(this.slack * 10) + 256 * (this.chainMode ? 1 : 0) + 512 * this.list_.length +
      65536 * Math.min(99, Math.round(maxT * 20)) + 1e7 * (this.hook ? (this.hookSerial % 1000) + 1 : 0);
    if (sig !== this.chipSig) {
      this.chipSig = sig;
      const len = this.slack <= 1.001 ? 'taut' : `×${this.slack.toFixed(1)}`;
      const hook = this.hook ? ` · 🪝 ${this.hook.label} → tie` : '';
      const ten = this.list_.length ? ` · ${this.list_.length}🔗 ${Math.round(maxT * 100)}%` : '';
      this.chip.textContent = `${KIND_ICON[this.kind]} ${this.kind.toUpperCase()} ${len}${this.chainMode ? ' · ⛓ chain' : ''}${hook}${ten}`;
    }
    if (this.chip.style.display === 'none') this.chip.style.display = '';
  }

  json(): unknown {
    return { kind: this.kind, slack: Math.round(this.slack * 100) / 100, chain: this.chainMode, hook: this.hook?.label ?? null, strings: this.list(), snaps: this.snaps, strands: this.strands?.active ?? 0 };
  }

  dispose(): void {
    this.clearAll();
    for (const f of this.offs) f();
    this.offs.length = 0;
    window.removeEventListener('wheel', this.onWheel, { capture: true });
    if (this.slowT > 0) this.ctx.game.holdTimeScale('strings', null);
    this.ribbon?.dispose();
    this.ribbon = null;
    this.chip?.remove();
    this.chip = null;
    this.sound.dispose();
  }
}

// ─────────────────────────────── helpers ───────────────────────────────
function vec(o: { x: number; y: number; z: number }, v: THREE.Vector3): { x: number; y: number; z: number } {
  o.x = v.x;
  o.y = v.y;
  o.z = v.z;
  return o;
}

function len3(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}

const _pv = { x: 0, y: 0, z: 0 };
const _pw = { x: 0, y: 0, z: 0 };
const _pc = { x: 0, y: 0, z: 0 };
/** Velocity of body b at world point p, along n. */
function pointVel(b: RAPIER_T.RigidBody, p: THREE.Vector3, n: THREE.Vector3): number {
  b.linvel(_pv);
  b.angvel(_pw);
  b.translation(_pc);
  const rx = p.x - _pc.x, ry = p.y - _pc.y, rz = p.z - _pc.z;
  const vx = _pv.x + (_pw.y * rz - _pw.z * ry);
  const vy = _pv.y + (_pw.z * rx - _pw.x * rz);
  const vz = _pv.z + (_pw.x * ry - _pw.y * rx);
  return vx * n.x + vy * n.y + vz * n.z;
}

function closestParam(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): number {
  const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
  const l2 = dx * dx + dy * dy + dz * dz;
  if (l2 < 1e-9) return 0;
  return THREE.MathUtils.clamp(((p.x - a.x) * dx + (p.y - a.y) * dy + (p.z - a.z) * dz) / l2, 0, 1);
}

function pointToSegment(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): number {
  const t = closestParam(p, a, b);
  return len3(a.x + (b.x - a.x) * t - p.x, a.y + (b.y - a.y) * t - p.y, a.z + (b.z - a.z) * t - p.z);
}

/** Distance between a ray (o, unit d) and segment ab (sampled: 24 points, enough for picking). */
function rayToSegment(o: THREE.Vector3, d: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): number {
  let best = Infinity;
  for (let i = 0; i <= 24; i++) {
    const t = i / 24;
    const px = a.x + (b.x - a.x) * t - o.x, py = a.y + (b.y - a.y) * t - o.y, pz = a.z + (b.z - a.z) * t - o.z;
    const along = px * d.x + py * d.y + pz * d.z;
    if (along < 0) continue;
    const qx = px - d.x * along, qy = py - d.y * along, qz = pz - d.z * along;
    best = Math.min(best, Math.sqrt(qx * qx + qy * qy + qz * qz));
  }
  return best;
}

function skyOf(ctx: GameContext, handle: number): SkyPlane | null {
  const tr = missileSystem(ctx)?.traffic;
  if (!tr) return null;
  for (const p of tr.planes) {
    if (p.gone) continue;
    if (tr.body(p)?.handle === handle) return p;
  }
  return null;
}

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N09: a string was tied (clothesline = both ends on world points). */
    'strings.tied': { id: number; kind: StringKind; clothesline: boolean };
    /** T2-N09: a string snapped (LOCAL point, force N). */
    'strings.snap': { at: THREE.Vector3; force: number; kind: StringKind };
    /** T2-N09: a string went taut at `speed` m/s relative speed (LOCAL point of the moving end). */
    'strings.taut': { at: THREE.Vector3; speed: number };
    /** T2-N09: something flew into a clothesline (LOCAL contact). */
    'strings.clothesline': { at: THREE.Vector3; speed: number; plane: boolean };
    /** T2-N09: a pulled building gave way (LOCAL, horizontal dir; how = d03 | city | d01). */
    'strings.topple': { at: THREE.Vector3; dir: THREE.Vector3; how: string };
  }
}
