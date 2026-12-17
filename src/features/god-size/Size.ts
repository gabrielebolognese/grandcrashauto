import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { FeatureSystem } from '../../game/features';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { POWER_ACTION } from '../god/GodMenu';
import { playerBody } from '../god-strings/Ends';
import { missileSystem } from '../weapons/compat';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { CHASE_SIZE } from '../../camera/ChaseCam';
import { SZ } from './config';
import { GenericShape } from './generic';
import { scalables, type ScalableDef } from './registry';
import { SizeLook, type BeamKind } from './Look';
import { SizeSound } from './Sound';
import { bindBuiltins, skyPlaneOf, type AnimalRef, type PersonRef } from './builtins';
import { AnimalGrip, type AnimalPick } from '../gravitygun/AnimalGrip';
import type { RagdollRayHit } from '../ragdolls/types';

/** T2-N10 · public API (`ctx.features.size`). */
export interface SizeApi {
  /** The current mode (what 5 / POWER / the 📏 button fire). */
  readonly mode: SizeMode;
  setMode(id: string): string;
  /** Fire the ray at the crosshair with a mode (default: the current one). Report text. */
  fire(modeId?: string): string;
  /** Fire at the crosshair with an exact factor: ×k (mul), to k (set), back to ×1 (reset). */
  fireAt(op: 'mul' | 'set' | 'reset', k: number): string;
  /** Re-size a body (handle) by ×k (op 'mul') or to ×k (op 'set'). Report text. */
  sizeBody(handle: number, op: 'mul' | 'set', k: number, beam?: 'aim' | 'sky' | 'none', collider?: number): string;
  /** Re-size yourself (×k, or to k with set). beam false = no ray drawn (a portal did it). */
  me(op: 'mul' | 'set', k: number, beam?: boolean): string;
  /** N10-b: the bounding radius (m) of a body the ray (or your own size) changed, NaN = it is its own size. */
  radiusOf(handle: number): number;
  /** N10-b: the size-ray factor of a body (1 = its own size; your body = your size). */
  scaleOf(handle: number): number;
  /** Back to ×1: one body (handle) or 'all'. instant = no ease. */
  reset(which: number | 'all', instant?: boolean): string;
  /** Everything the ray holds at a non-unit size. */
  list(): SizedInfo[];
}

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N10-b: a body's colliders were just re-sized by the ray (×ratio since the last one; scale = the ray's factor
     *  now). Things tied to body-space points (string anchors…) scale them by ratio. The payload object is reused. */
    'size.scaled': { body: number; ratio: number; scale: number; me: boolean };
  }
}

export interface SizedInfo {
  id: number;
  kind: string;
  s: number;
  target: number;
  mass: number;
}

export type SizeOp = 'mul' | 'set' | 'me' | 'reset';
export interface SizeMode {
  id: string;
  label: string;
  short: string;
  icon: string;
  op: SizeOp;
  k: number;
}

export const MODES: readonly SizeMode[] = [
  { id: 'grow', label: 'GROW ×2', short: '×2', icon: '📏', op: 'mul', k: 2 },
  { id: 'grow4', label: 'GROW ×4', short: '×4', icon: '📏', op: 'mul', k: 4 },
  { id: 'shrink', label: 'SHRINK ×½', short: '×½', icon: '🔬', op: 'mul', k: 0.5 },
  { id: 'set16', label: 'SET ×16', short: '=16', icon: '🦕', op: 'set', k: 16 },
  { id: 'set01', label: 'SET ×0.1', short: '=0.1', icon: '🐜', op: 'set', k: 0.1 },
  { id: 'mebig', label: 'ME bigger', short: 'ME+', icon: '🦖', op: 'me', k: 2 },
  { id: 'mesmall', label: 'ME smaller', short: 'ME−', icon: '🐁', op: 'me', k: 0.5 },
  { id: 'reset', label: 'RESET', short: '↺', icon: '↺', op: 'reset', k: 1 },
];

interface Entry {
  id: number;
  /** Body-less (verlet animals / ragdolls): the owner's positionOf / setScale only. */
  free: boolean;
  /** Identity of a body-less thing (def id + its owner's ids). */
  key: string;
  /** Current body handle (owners that rebuild bodies change it). */
  body: number;
  def: ScalableDef | null;
  h: unknown;
  /** Collider reader (lowest point, radius); writes the colliders only when genOwn. */
  gen: GenericShape | null;
  genOwn: boolean;
  obj: THREE.Object3D | null;
  objS0: THREE.Vector3;
  sky: SkyPlane | null;
  /** The owner's absolute scale when the ray first touched it. */
  base: number;
  label: string;
  r0: number;
  /** Spring in log2 space: position, velocity, target. */
  ls: number;
  lv: number;
  lt: number;
  applied: number;
  lastApplyT: number;
  reset: boolean;
  glow: number;
  kind: BeamKind;
  vy: number;
  cd: number;
  popAt: number;
  popped: boolean;
  settledBig: boolean;
}

const HIT_FILTER = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.DEBRIS | G.PLANE | G.PLAYER);
const BODY_FILTER = groups(G.ALL, G.PROP | G.PARKED | G.DEBRIS | G.PLANE | G.PLAYER);
const STATIC_FILTER = groups(G.ALL, G.WORLD | G.PROP);
const LIFT_FLAGS = RAPIER.QueryFilterFlags.ONLY_FIXED | RAPIER.QueryFilterFlags.EXCLUDE_SENSORS;
const LN2 = Math.log(2);
const _rot2 = { x: 0, y: 0, z: 0, w: 1 } as RAPIER_T.Rotation;

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _n = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _v = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _rot = { x: 0, y: 0, z: 0, w: 1 } as RAPIER_T.Rotation;
const _bt = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _bv = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _shoved: number[] = [];

interface Pick {
  body: RAPIER_T.RigidBody | null;
  /** A body-less thing (animal / ragdoll person) in front of any body. */
  freeDef: ScalableDef | null;
  freeH: unknown;
  /** A walking person: knocked loose now, found as a ragdoll a moment later. */
  person: boolean;
  collider: number;
  point: THREE.Vector3;
  /** Static hit (a building, the ground…): the rooted fizzle. */
  rooted: boolean;
  me: boolean;
}

function log2(x: number): number {
  return Math.log(x) / LN2;
}

export class SizeSystem implements FeatureSystem, SizeApi {
  readonly name = 'size';
  private readonly entries: Entry[] = [];
  private serial = 0;
  private clock = 0;
  private readonly phone: boolean;
  private readonly look: SizeLook;
  private readonly sound: SizeSound;
  private modeI = 0;
  // ── me ──
  private meLs = 0;
  private meLv = 0;
  private meLt = 0;
  private meApplied = 1;
  private meApplyT = 0;
  // ── input ──
  private keyDown = false;
  private keyT = 0;
  private keyUsed = false;
  private keyShift = false;
  private padDown = false;
  private padT = 0;
  private padUsed = false;
  private padLT = false;
  private padRT = false;
  /** Continuous grow / shrink while held: the entry (or −2 = me), the direction. */
  private cont: Entry | null = null;
  private contMe = false;
  private contDir = 0;
  armedTouch = false;
  private chip: HTMLDivElement | null = null;
  private chipSig = '';
  private chipT = 0;
  private lastCut = -99;
  private readonly offs: (() => void)[] = [];
  private readonly pick: Pick = { body: null, freeDef: null, freeH: null, person: false, collider: -1, point: new THREE.Vector3(), rooted: false, me: false };
  private readonly grip: AnimalGrip;
  private readonly apick: AnimalPick = { i: -1, dist: 0, point: new THREE.Vector3() };
  private readonly rh: RagdollRayHit = { id: -1, point: new THREE.Vector3(), normal: new THREE.Vector3(), distance: 0, owner: null };
  /** A knocked walking person waiting to become a ragdoll (then the zap lands). */
  private readonly pending = { t: -1, op: 'mul' as 'mul' | 'set', k: 1, point: new THREE.Vector3() };
  private assistBall: RAPIER_T.Ball | null = null;
  private btn: HudButtonHandle | null = null;
  private slowBeat = 0;
  private readonly scaledEv = { body: NaN, ratio: 1, scale: 1, me: false };
  private readonly meR = { h: NaN, r: 2, s: 1 };

  constructor(readonly ctx: GameContext) {
    this.phone = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
    this.look = new SizeLook(ctx);
    this.grip = new AnimalGrip(ctx);
    this.sound = new SizeSound(ctx);
    bindBuiltins(ctx);
    this.btn = ctx.ui.addButton({
      id: 'size.fire',
      slot: 'context',
      label: '×2',
      icon: '📏',
      modes: 'all',
      priority: 22,
      touchOnly: true,
      visible: () => this.armedTouch,
      onPress: () => this.toast(this.fire()),
      onLongPress: () => this.toast(this.cycleMode(1)),
    });
  }

  init(): void {
    this.look.init();
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.look.shift(e.delta.x, e.delta.z)),
      ev.on('physicsBudget.cleanup', () => this.resetAllNow()),
      // a new body (Become, board / exit): you are your own size again
      ev.on('modeChanged', () => this.meForget()),
    );
    window.addEventListener('keydown', this.onKey, true);
    window.addEventListener('keyup', this.onKey, true);
    window.addEventListener('wheel', this.onWheel, { capture: true, passive: false });
    window.addEventListener('blur', this.onBlur);
  }

  // ─────────────────────────────── API ───────────────────────────────
  get mode(): SizeMode {
    return MODES[this.modeI];
  }

  setMode(id: string): string {
    const i = MODES.findIndex((m) => m.id === id);
    if (i < 0) return `error: sizeray mode ${MODES.map((m) => m.id).join('|')}`;
    this.modeI = i;
    this.refreshButton();
    this.chipT = 1.6;
    return `📏 size ray: ${MODES[i].label}`;
  }

  private cycleMode(dir: number): string {
    this.modeI = (this.modeI + dir + MODES.length) % MODES.length;
    this.refreshButton();
    this.chipT = 1.6;
    return `${this.mode.icon} ${this.mode.label}`;
  }

  private refreshButton(): void {
    const b = this.btn;
    if (b) {
      b.setLabel(this.mode.short);
      b.setIcon(this.mode.icon);
    }
  }

  list(): SizedInfo[] {
    const out: SizedInfo[] = [];
    for (const e of this.entries) {
      const b = this.bodyOf(e);
      out.push({ id: e.id, kind: e.label, s: round2(Math.pow(2, e.ls)), target: round2(Math.pow(2, e.lt)), mass: b ? Math.round(b.mass()) : 0 });
    }
    return out;
  }

  radiusOf(handle: number): number {
    const e = this.entryOfHandle(handle);
    if (e) return e.r0 * e.applied;
    const pb = playerBody(this.ctx);
    if (pb && pb.handle === handle && Math.abs(this.meApplied - 1) > 1e-3) return this.bodyRadius(pb);
    return NaN;
  }

  scaleOf(handle: number): number {
    const e = this.entryOfHandle(handle);
    if (e) return e.applied;
    const pb = playerBody(this.ctx);
    return pb && pb.handle === handle ? this.meApplied : 1;
  }

  /** Your body's bounding radius now (measured once per body, then × your size since). */
  private bodyRadius(pb: RAPIER_T.RigidBody): number {
    const m = this.meR;
    if (m.h !== pb.handle) {
      const g = GenericShape.capture(pb);
      m.h = pb.handle;
      m.r = g ? g.radius0 : 2;
      m.s = this.meApplied;
    }
    return (m.r * this.meApplied) / m.s;
  }

  json(): unknown {
    return { mode: this.mode.id, scaled: this.list(), me: round2(Math.pow(2, this.meLs)), meHook: this.meHook() };
  }

  toast(r: string): void {
    if (!r) return;
    this.ctx.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 1900 });
  }

  /** The god power chord follows the power used last. */
  used(): void {
    this.ctx.features.god?.usePower?.('size');
  }

  // ─────────────────────────────── fire ───────────────────────────────
  fire(modeId?: string): string {
    const m = modeId ? MODES.find((x) => x.id === modeId) ?? this.mode : this.mode;
    this.used();
    if (m.op === 'me') return this.me('mul', m.k);
    return this.fireAt(m.op, m.k);
  }

  /** The ray at the crosshair: ×k (mul), to k (set) or back to ×1 (reset). */
  fireAt(op: 'mul' | 'set' | 'reset', k: number): string {
    this.used();
    const m = { op, k };
    const pk = this.aim();
    this.camOrigin(_o);
    if (pk.me) {
      if (m.op === 'reset') return this.me('set', 1);
      return this.me(m.op === 'set' ? 'set' : 'mul', m.k);
    }
    if (pk.freeDef && m.op !== 'reset') return this.sizeFree(pk.freeDef, pk.freeH, m.op, m.k, _o, pk.point);
    if (pk.person && m.op !== 'reset') {
      this.ctx.npcs.ragdollHit?.(pk.point.x, pk.point.y, pk.point.z, 0.8, _d.x * 2, 3, _d.z * 2);
      this.look.fire(_o, pk.point, m.k >= 1 || m.op === 'set' ? 'grow' : 'shrink', SZ.beamS);
      this.pending.t = 0.35;
      this.pending.op = m.op;
      this.pending.k = m.k;
      this.pending.point.copy(pk.point);
      return 'zap! (a person: lands in a moment)';
    }
    if (!pk.body) {
      this.look.fire(_o, pk.point, 'fizzle', SZ.beamS);
      if (pk.rooted) {
        this.rooted(pk.point);
        return 'error: rooted: the size ray only works on things that move';
      }
      return m.op === 'reset' ? this.reset('all') : 'error: nothing to size there (aim at a car, a crate, a plane…)';
    }
    if (m.op === 'reset') {
      const e = this.entryOfHandle(pk.body.handle);
      this.look.fire(_o, pk.point, 'reset', SZ.beamS);
      return e ? this.reset(e.body) : 'error: that one is its own size already';
    }
    return this.sizeBodyAt(pk.body, pk.collider, m.op, m.k, _o, pk.point);
  }

  sizeBody(handle: number, op: 'mul' | 'set', k: number, beam: 'aim' | 'sky' | 'none' = 'aim', collider = -1): string {
    const b = this.ctx.physics.world.getRigidBody(handle);
    if (!b) return 'error: that thing is gone';
    if (beam !== 'none') this.used(); // a portal / script sizing quietly keeps your POWER button as it is
    if (this.isMe(b)) return this.me(op, k, beam !== 'none');
    const t = b.translation();
    _p.set(t.x, t.y, t.z);
    if (beam === 'sky') {
      _o.copy(_p);
      _o.y += 420;
    } else this.camOrigin(_o);
    return this.sizeBodyAt(b, collider, op, k, beam === 'none' ? null : _o, _p);
  }

  private sizeBodyAt(body: RAPIER_T.RigidBody, collider: number, op: 'mul' | 'set', k: number, from: THREE.Vector3 | null, at: THREE.Vector3): string {
    let e = this.entryOfHandle(body.handle);
    if (!e) {
      const r = this.capture(body, collider);
      if (typeof r === 'string') {
        if (from) this.look.fire(from, at, 'fizzle', SZ.beamS);
        this.sound.fizzle();
        return r;
      }
      e = r;
    }
    return this.sizeEntry(e, op, k, from, at);
  }

  /** A body-less thing (animal / ragdoll person). */
  private sizeFree(def: ScalableDef, h: unknown, op: 'mul' | 'set', k: number, from: THREE.Vector3 | null, at: THREE.Vector3): string {
    const key = freeKey(def, h);
    let e = this.entries.find((x) => x.free && x.key === key) ?? null;
    if (!e) e = this.captureFree(def, h, key);
    return this.sizeEntry(e, op, k, from, at);
  }

  private sizeEntry(e: Entry, op: 'mul' | 'set', k: number, from: THREE.Vector3 | null, at: THREE.Vector3): string {
    const def = e.def;
    const max = Math.min(this.phone ? SZ.maxScalePhone : SZ.maxScale, def?.maxScale ? def.maxScale / e.base : Infinity);
    const canPop = !e.free || !!def?.despawn;
    const min = def?.minScale ? def.minScale / e.base : 0;
    const cur = Math.pow(2, e.lt);
    let next = op === 'set' ? k : cur * k;
    if (!(next > 0)) next = SZ.minScale * 0.5;
    next = Math.min(max, Math.max(min, canPop ? next : Math.max(SZ.minScale, next)));
    const grow = next >= cur;
    e.kind = grow ? 'grow' : 'shrink';
    e.reset = false;
    e.glow = SZ.shellS;
    if (from) this.look.fire(from, at, e.kind, SZ.beamS);
    this.sound.zap(grow, next);
    if (next < SZ.minScale) {
      e.lt = log2(SZ.minScale * 0.6);
      e.popAt = this.clock + 0.3;
      return `🔬 ${e.label} shrinks out of existence…`;
    }
    e.lt = log2(next);
    // the reveal: a big swell gets a director cut + a beat of slow-mo
    if (grow && next >= 8 && cur < 8 && this.clock - this.lastCut > 4) {
      this.lastCut = this.clock;
      if (this.centreOf(e, _a)) {
        _a.y += e.r0 * next * 0.4;
        try {
          this.ctx.director?.cut?.(_a, { radius: Math.max(20, e.r0 * next * 1.4), seconds: 3 });
        } catch {
          /* director busy */
        }
      }
      this.slowBeat = 0.9;
      this.ctx.game.holdTimeScale('size', 0.45);
    }
    return `${grow ? '📏' : '🔬'} ${e.label} ×${fmtK(next)}`;
  }

  reset(which: number | 'all', instant = false): string {
    this.used();
    if (which === 'all') {
      const n = this.entries.length;
      if (instant) this.resetAllNow();
      else for (const e of this.entries) this.beginReset(e);
      const me = this.meLt !== 0 && this.meHook();
      if (me) this.me('set', 1);
      return n || me ? `↺ ${n} thing${n === 1 ? '' : 's'} back to their own size` : 'nothing is resized';
    }
    const e = this.entries.find((x) => x.body === which || x.id === which);
    if (!e) return 'error: that one is its own size already';
    if (instant) this.drop(e, true);
    else this.beginReset(e);
    return `↺ ${e.label} back to ×1`;
  }

  private beginReset(e: Entry): void {
    e.lt = 0;
    e.reset = true;
    e.kind = 'reset';
    e.glow = SZ.shellS;
    e.popAt = NaN;
  }

  private resetAllNow(): void {
    for (let i = this.entries.length - 1; i >= 0; i--) this.drop(this.entries[i], true);
    this.cont = null;
  }

  // ─────────────────────────────── me ───────────────────────────────
  /** The setter of the thing you are now, or null (no hook yet). */
  private meSetter(): ((s: number) => boolean) | null {
    const ctx = this.ctx;
    const mode = ctx.game.mode as string;
    if (mode === 'car') {
      const v = ctx.vehicle as unknown as { setScale?(s: number): unknown };
      if (typeof v.setScale === 'function') return (s) => (v.setScale?.(s), true);
    }
    const a = ctx.control?.active as unknown as { setScale?(s: number): unknown } | null | undefined;
    if (a && typeof a.setScale === 'function') return (s) => (a.setScale?.(s), true);
    if (mode === 'hero') {
      const h = ctx.features.heroAtlas?.hero?.() ?? null;
      if (h && typeof h.setScale === 'function') return (s) => (h.setScale(s), true);
    }
    return null;
  }

  private meHook(): boolean {
    return !!this.meSetter() || (this.ctx.game.mode as string) === 'hero';
  }

  /** A new body (Become, board / exit): your size is forgotten (the old body keeps whatever its owner did with it). */
  private meForget(): void {
    this.meLs = this.meLt = this.meLv = 0;
    this.meApplied = 1;
    this.contMe = false;
    this.meR.h = NaN;
    CHASE_SIZE.k = 1;
  }

  me(op: 'mul' | 'set', k: number, beam = true): string {
    if (beam) this.used();
    const ctx = this.ctx;
    const mode = ctx.game.mode as string;
    // the hero: Atlas form for "bigger" (T8-N01), his own scale for "smaller"
    const atlas = ctx.features.heroAtlas;
    if (mode === 'hero' && atlas) {
      const want = op === 'set' ? k : Math.pow(2, this.meLt) * k;
      if (want > 1.01 && !atlas.giant) {
        this.meLt = 0;
        return atlas.grow('cine');
      }
      if (want <= 1.01 && atlas.giant) return atlas.shrink(false);
    }
    const set = this.meSetter();
    if (!set) return `error: you can't change size as a ${mode} yet (its owner's setScale hook isn't there)`;
    const max = this.phone ? SZ.maxScalePhone : SZ.maxScale;
    const cur = Math.pow(2, this.meLt);
    const next = Math.max(0.1, Math.min(max * 0.5, op === 'set' ? k : cur * k));
    this.meLt = log2(next);
    this.sound.zap(next >= cur, next);
    this.camOrigin(_o);
    const me = beam ? playerBody(ctx) : null;
    if (me) {
      const t = me.translation();
      _p.set(t.x, t.y, t.z);
      _o.y += 30;
      this.look.fire(_o, _p, next >= cur ? 'grow' : 'shrink', SZ.beamS);
    }
    return next >= cur ? `🦖 you ×${fmtK(next)}` : `🐜 you ×${fmtK(next)}`;
  }

  // ─────────────────────────────── targeting ───────────────────────────────
  /** Where the beam starts: the camera's lower right. */
  private camOrigin(out: THREE.Vector3): THREE.Vector3 {
    const cam = this.ctx.engine.camera;
    cam.getWorldPosition(out);
    _n.set(0.9, -0.7, -1.2).applyQuaternion(cam.quaternion);
    return out.add(_n);
  }

  private isMe(b: RAPIER_T.RigidBody): boolean {
    const me = playerBody(this.ctx);
    return !!me && me.handle === b.handle;
  }

  /** The crosshair ray: a body, a sky plane in the cone, aim assist, or a rooted static point. */
  private aim(): Pick {
    const ctx = this.ctx;
    const pk = this.pick;
    pk.body = null;
    pk.collider = -1;
    pk.rooted = false;
    pk.me = false;
    pk.freeDef = null;
    pk.freeH = null;
    pk.person = false;
    const cam = ctx.engine.camera;
    cam.getWorldPosition(_o);
    cam.getWorldDirection(_d);
    const me = playerBody(ctx);
    const range = SZ.range;
    let hit: { toi: number; collider: RAPIER_T.Collider } | null = null;
    try {
      hit = ctx.physics.raycast(_o, _d, range, HIT_FILTER, me ?? undefined);
    } catch {
      hit = null;
    }
    const toi = hit ? hit.toi : range;
    pk.point.copy(_o).addScaledVector(_d, toi);
    // T8 hook (ASK-T2 Gulliver): walking people → giant walkers (their owner's proxy body), asked first
    for (const sd of scalables()) {
      if (!sd.pick) continue;
      try {
        const r = sd.pick(_o, _d, Math.min(toi, 300), ctx);
        if (r) {
          pk.body = r.body;
          pk.point.copy(r.point);
          return pk;
        }
      } catch {
        /* an owner's pick failed: next */
      }
    }
    // animals and people in front of whatever the ray met (they are not Rapier bodies)
    if (this.freePick(_o, _d, Math.min(toi, 300), pk)) return pk;
    // sky planes in the cone
    const sky = this.skyInCone(_o, _d, hit ? hit.toi + 30 : SZ.skyRange);
    if (sky) {
      const b = missileSystem(ctx)?.traffic?.body(sky) ?? null;
      if (b) {
        pk.body = b;
        pk.point.copy(sky.pos);
        return pk;
      }
    }
    if (hit) {
      const b = hit.collider.parent();
      // fixed bodies an owner can size (T5's lamp posts / signs / parked cars on pooled fixed bodies) count too
      if (b && (!b.isFixed() || ctx.physicsBudget.isFrozen(b) || this.ownerMatches(b, hit.collider.handle))) {
        pk.body = b;
        pk.collider = hit.collider.handle;
        return pk;
      }
    }
    // aim assist: a 3 m ball along the ray (moving things only)
    try {
      if (!this.assistBall) this.assistBall = new RAPIER.Ball(SZ.assist);
      _t.x = _o.x;
      _t.y = _o.y;
      _t.z = _o.z;
      _v.x = _d.x;
      _v.y = _d.y;
      _v.z = _d.z;
      const sh = ctx.physics.world.castShape(_t, _rot, _v, this.assistBall, 0, toi, true, RAPIER.QueryFilterFlags.EXCLUDE_FIXED, BODY_FILTER, undefined, me ?? undefined);
      const b = sh?.collider.parent() ?? null;
      if (sh && b) {
        pk.body = b;
        pk.collider = sh.collider.handle;
        const t = b.translation();
        pk.point.set(t.x, t.y, t.z);
        return pk;
      }
    } catch {
      /* query failed */
    }
    if (hit) pk.rooted = true;
    return pk;
  }

  /** Does an owner's scalable claim this body? (once per fire: owners' match may allocate) */
  private ownerMatches(b: RAPIER_T.RigidBody, collider: number): boolean {
    for (const d of scalables()) {
      try {
        const m = d.match(b, this.ctx, collider);
        if (m !== null && m !== undefined) return true;
      } catch {
        /* next */
      }
    }
    return false;
  }

  /** C05 animals / C03 people on the ray before maxD → pk (free def + handle, or a walking person to knock). */
  private freePick(o: THREE.Vector3, d: THREE.Vector3, maxD: number, pk: Pick): boolean {
    const ctx = this.ctx;
    let best = maxD;
    let found = false;
    const defs = scalables();
    const animals = defs.find((x) => x.id === 'animals') ?? null;
    if (animals && this.grip.ray(o, d, best, 0.4, this.apick) && this.apick.dist < best) {
      best = this.apick.dist;
      const ref: AnimalRef = { i: this.apick.i, herd: this.grip.herdOf(this.apick.i), grip: this.grip };
      pk.freeDef = animals;
      pk.freeH = ref;
      pk.point.copy(this.apick.point);
      found = true;
    }
    const R = ctx.ragdolls;
    const people = defs.find((x) => x.id === 'people') ?? null;
    if (!R?.rescale || !people) return found;
    const id = R.rayHit(o, d, best, 0.3, this.rh);
    if (id >= 0) {
      const ref: PersonRef = { id, s: 1 };
      pk.freeDef = people;
      pk.freeH = ref;
      pk.point.copy(this.rh.point);
      return true;
    }
    const ph = ctx.npcs.personRay?.(o, d, best, 0.3) ?? null;
    if (!ph || ph.distance >= best) return found;
    pk.point.copy(ph.point);
    if (ph.ragdoll >= 0) {
      const ref: PersonRef = { id: ph.ragdoll, s: 1 };
      pk.freeDef = people;
      pk.freeH = ref;
      return true;
    }
    pk.freeDef = null;
    pk.freeH = null;
    pk.person = true;
    return true;
  }

  /** The knocked walking person is a ragdoll now: the zap lands. */
  private landPending(realDt: number): void {
    const P = this.pending;
    if (P.t < 0) return;
    P.t -= realDt;
    if (P.t > 0) return;
    P.t = -1;
    const R = this.ctx.ragdolls;
    const people = scalables().find((x) => x.id === 'people') ?? null;
    if (!R || !people) return;
    const id = R.nearest(P.point.x, P.point.y, P.point.z, 3, this.rh);
    if (id < 0) {
      this.toast('error: missed: nobody there');
      return;
    }
    const ref: PersonRef = { id, s: 1 };
    this.toast(this.sizeFree(people, ref, P.op, P.k, null, P.point));
  }

  private skyInCone(o: THREE.Vector3, d: THREE.Vector3, maxDist: number): SkyPlane | null {
    const tr = missileSystem(this.ctx)?.traffic;
    if (!tr) return null;
    let best: SkyPlane | null = null;
    let bestA = (SZ.skyCone * Math.PI) / 180;
    for (const p of tr.planes) {
      if (p.gone || p.down) continue;
      const dx = p.pos.x - o.x, dy = p.pos.y - o.y, dz = p.pos.z - o.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dist < 5 || dist > Math.min(maxDist, SZ.skyRange)) continue;
      const c = (dx * d.x + dy * d.y + dz * d.z) / dist;
      if (c <= 0) continue;
      const span = Math.max(8, (p.visual.dims?.span ?? 30) * p.visual.root.scale.x);
      const a = Math.acos(Math.min(1, c)) - Math.atan2(span * 0.5, dist);
      if (a < bestA) {
        bestA = a;
        best = p;
      }
    }
    return best;
  }

  private rooted(at: THREE.Vector3): void {
    const fx = this.ctx.fx;
    _n.copy(_d).multiplyScalar(-1);
    try {
      fx.sparks(at, _n, 0.9);
      fx.dust(at, 0.4);
    } catch {
      /* fx */
    }
    this.sound.fizzle();
  }

  // ─────────────────────────────── capture ───────────────────────────────
  private entryOfHandle(h: number): Entry | null {
    for (const e of this.entries) if (e.body === h) return e;
    return null;
  }

  private capture(body: RAPIER_T.RigidBody, collider: number): Entry | string {
    const ctx = this.ctx;
    const tag = collider !== -1 ? ctx.physics.tagOf(collider) : null;
    let def: ScalableDef | null = null;
    let h: unknown = null;
    for (const d of scalables()) {
      try {
        const m = d.match(body, ctx, collider);
        if (m !== null && m !== undefined) {
          def = d;
          h = m;
          break;
        }
      } catch {
        /* an owner's matcher failed: next */
      }
    }
    if (!def && tag?.kind === 'npc') return 'error: people need their owner\'s size hook (coming)'; // T8 hook (ASK-T2): owners first
    const gen = GenericShape.capture(body);
    let obj: THREE.Object3D | null = null;
    let sky: SkyPlane | null = null;
    if (def) {
      obj = def.objectOf?.(h) ?? null;
    } else {
      if (!gen) return 'error: that shape can\'t change size';
      sky = skyPlaneOf(ctx, body.handle);
      obj = this.findVisual(body, sky);
      if (!obj) return 'error: can\'t find what that body looks like (its owner needs a size hook)';
    }
    // over the cap: the oldest keeps its size and leaves the list (baked)
    const cap = this.phone ? SZ.maxScaledPhone : SZ.maxScaled;
    while (this.entries.length >= cap) this.bake(this.entries[0]);
    const base = def ? Math.max(1e-4, def.scaleOf(h)) : 1;
    const e: Entry = {
      id: ++this.serial,
      free: false,
      key: '',
      body: body.handle,
      def,
      h,
      gen,
      genOwn: !def,
      obj,
      objS0: new THREE.Vector3(1, 1, 1).copy(obj?.scale ?? _a.set(1, 1, 1)),
      sky,
      base,
      label: def?.label?.(h) ?? (sky ? 'plane' : this.labelOf(body, collider)),
      r0: gen ? gen.radius0 : 2,
      ls: 0,
      lv: 0,
      lt: 0,
      applied: 1,
      lastApplyT: this.clock,
      reset: false,
      glow: 0,
      kind: 'grow',
      vy: 0,
      cd: 0,
      popAt: NaN,
      popped: false,
      settledBig: false,
    };
    this.entries.push(e);
    return e;
  }

  private captureFree(def: ScalableDef, h: unknown, key: string): Entry {
    const cap = this.phone ? SZ.maxScaledPhone : SZ.maxScaled;
    while (this.entries.length >= cap) this.bake(this.entries[0]);
    const base = Math.max(1e-4, def.scaleOf(h));
    const e: Entry = {
      id: ++this.serial,
      free: true,
      key,
      body: NaN,
      def,
      h,
      gen: null,
      genOwn: false,
      obj: null,
      objS0: new THREE.Vector3(1, 1, 1),
      sky: null,
      base,
      label: def.label?.(h) ?? def.id,
      r0: Math.max(0.3, (def.radiusOf?.(h) ?? 1) * base),
      ls: 0,
      lv: 0,
      lt: 0,
      applied: 1,
      lastApplyT: this.clock,
      reset: false,
      glow: 0,
      kind: 'grow',
      vy: 0,
      cd: 0,
      popAt: NaN,
      popped: false,
      settledBig: false,
    };
    this.entries.push(e);
    return e;
  }

  private labelOf(b: RAPIER_T.RigidBody, collider: number): string {
    const ctx = this.ctx;
    const tag = collider !== -1 ? ctx.physics.tagOf(collider) : null;
    for (const pc of ctx.breakup.pieces) if (pc.body.handle === b.handle) return 'wreck piece';
    const k = tag?.kind;
    if ((k as string) === 'parkedCar') return 'car';
    if (k === 'wreck') return 'wreck';
    if (k === 'debris') return 'debris';
    const m = b.mass();
    return m > 6000 ? 'heavy thing' : m > 500 ? 'thing' : 'small thing';
  }

  /** The visual of a body without an owner hook: your car, sky planes, wreck pieces, budget-tracked meshes, or the
   *  top-level scene object sitting exactly on the body (pose match). Runs once per capture. */
  private findVisual(body: RAPIER_T.RigidBody, sky: SkyPlane | null): THREE.Object3D | null {
    const ctx = this.ctx;
    if (sky) return sky.visual.root;
    for (const pc of ctx.breakup.pieces) if (pc.body.handle === body.handle) return pc.object;
    const m = ctx.physicsBudget.meshOf?.(body) ?? null;
    if (m) return m;
    const t = body.translation();
    const r = body.rotation();
    const lv = body.linvel();
    const tol = 0.8 + Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z) * 0.06;
    let best: THREE.Object3D | null = null;
    let bestD = tol * tol;
    for (const c of ctx.engine.scene.children) {
      if (!c.visible || (c as THREE.InstancedMesh).isInstancedMesh || (c as THREE.Points).isPoints || (c as THREE.Light).isLight || (c as THREE.Camera).isCamera) continue;
      const dx = c.position.x - t.x, dy = c.position.y - t.y, dz = c.position.z - t.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= bestD) continue;
      const q = c.quaternion;
      const dot = Math.abs(q.x * r.x + q.y * r.y + q.z * r.z + q.w * r.w);
      if (dot < 0.96) continue;
      best = c;
      bestD = d2;
    }
    return best;
  }

  private bodyOf(e: Entry): RAPIER_T.RigidBody | null {
    if (e.free) return null;
    if (e.def?.bodyOf) {
      const b = e.def.bodyOf(e.h);
      if (b && b.isValid()) {
        e.body = b.handle;
        return b;
      }
      return null;
    }
    return this.ctx.physics.world.getRigidBody(e.body);
  }

  private alive(e: Entry): boolean {
    if (e.popped) return false;
    if (e.def?.alive && !e.def.alive(e.h)) return false;
    if (e.sky && e.sky.gone) return false;
    if (e.free) return !!e.def?.alive?.(e.h);
    return !!this.bodyOf(e);
  }

  // ─────────────────────────────── scale writes ───────────────────────────────
  /** Colliders (and owner visuals) to scale s; bottom anchored, neighbours shoved on growth. */
  private applyScale(e: Entry, s: number): boolean {
    const ctx = this.ctx;
    if (e.free) {
      const prev = e.applied;
      if (!e.def || !e.def.setScale(e.h, e.base * s, e.base * prev)) return false;
      e.applied = s;
      e.lastApplyT = this.clock;
      return true;
    }
    const b = this.bodyOf(e);
    if (!b) return false;
    const prev = e.applied;
    if (Math.abs(s - prev) < 1e-5) return true;
    const world = ctx.physics.world;
    // bottom anchor: dynamic things near the ground keep their lowest point
    let dy = 0;
    const anchored = !!e.def?.anchored;
    if (!anchored && e.gen && (b.isDynamic() || ctx.physicsBudget.isFrozen(b))) {
      const low1 = e.gen.lowest1(b);
      const t = b.translation(_bt);
      const bottom = t.y + low1 * prev;
      let g = -1e9;
      try {
        g = ctx.world.groundHeightAt(t.x, t.z);
      } catch {
        /* no ground */
      }
      // a growing thing always goes up and out; a shrinking one keeps its feet on the ground (in the air: its centre)
      if (s > prev || bottom - g < 2.5) dy = low1 * (prev - s);
    }
    let ok: boolean;
    if (e.def) ok = e.def.setScale(e.h, e.base * s, e.base * prev);
    else ok = !!e.gen && e.gen.valid(world, b) && e.gen.apply(world, s, SZ.massExp, SZ.minMass);
    if (!ok) return false;
    const b2 = this.bodyOf(e);
    if (!b2) return false;
    if (e.def) {
      // the owner's own limits (a sky plane stops at 400 t): the spring settles where it really is
      const real = e.def.scaleOf(e.h) / e.base;
      if (real > 0 && Math.abs(real / s - 1) > 0.03) {
        if (dy !== 0) dy *= (real - prev) / (s - prev || 1);
        s = real;
        e.lt = e.ls = log2(real);
        e.lv = 0;
      }
    }
    if (dy !== 0) {
      const t = b2.translation(_bt);
      _t.x = t.x;
      _t.y = t.y + dy;
      _t.z = t.z;
      b2.setTranslation(_t, true);
    }
    // static-overlap lift: grown into a wall top / kerb / roof / a bump → onto it (owners that anchor: their call)
    if (s > prev && !anchored && (b2.isDynamic() || ctx.physicsBudget.isFrozen(b2))) this.lift(b2, e.r0 * s);
    if (b2.isDynamic()) b2.wakeUp();
    const dt = Math.max(1 / 60, this.clock - e.lastApplyT);
    e.lastApplyT = this.clock;
    e.applied = s;
    if (s > prev) this.shove(e, b2, prev, s, dt);
    this.emitScaled(b2.handle, s / prev, s, false);
    return true;
  }

  /** Tell the world a body's colliders changed size (strings re-anchor…). One reused payload. */
  private emitScaled(body: number, ratio: number, scale: number, me: boolean): void {
    if (!(ratio > 0) || Math.abs(ratio - 1) < 1e-6) return;
    const ev = this.scaledEv;
    ev.body = body;
    ev.ratio = ratio;
    ev.scale = scale;
    ev.me = me;
    this.ctx.events.emit('size.scaled', ev);
  }

  /**
   * A grow step sank the body into something static (a wall top, a kerb, a roof, terrain bumps under a giant box):
   * each collider's shape is cast down from above onto the fixed world; the deepest overlap above liftMin + liftK × R
   * lifts the whole body onto it (no downward speed kept). A collider whose cast starts inside something (a tunnel, a
   * tall building) gives no answer: Rapier's own contact resolution takes those.
   */
  private lift(b: RAPIER_T.RigidBody, R: number): void {
    const world = this.ctx.physics.world;
    const H = Math.min(SZ.liftMax, Math.max(2, R * 2.2 + 1));
    const n = Math.min(b.numColliders(), SZ.liftColliders);
    let need = 0;
    _v.x = 0;
    _v.y = -1;
    _v.z = 0;
    try {
      for (let k = 0; k < n; k++) {
        const c = b.collider(k);
        if (!c || c.isSensor()) continue;
        const t = c.translation(_t);
        _t.y = t.y + H;
        const r = c.rotation(_rot2);
        const hit = world.castShape(_t, r, _v, c.shape, 0, H, true, LIFT_FLAGS, STATIC_FILTER, undefined, b);
        if (!hit) continue;
        const toi = hit.time_of_impact;
        if (toi < 1e-3) continue;
        const d = H - toi;
        if (d > need) need = d;
      }
    } catch {
      return;
    }
    if (need <= SZ.liftMin + SZ.liftK * R || need >= H * 0.98) return;
    const t = b.translation(_bt);
    _t.x = t.x;
    _t.y = t.y + need + 0.05;
    _t.z = t.z;
    b.setTranslation(_t, true);
    const lv = b.linvel(_bv);
    if (lv.y < 0) {
      _bv.y = 0;
      b.setLinvel(_bv, true);
    }
  }

  /** Growth shoves neighbours outward (mass-scaled, capped) so they slide away instead of tunnelling. */
  private shove(e: Entry, b: RAPIER_T.RigidBody, prev: number, s: number, dt: number): void {
    const ctx = this.ctx;
    const R = e.r0 * s;
    const rate = (e.r0 * (s - prev)) / dt;
    const dv = Math.min(SZ.shoveCap, rate * SZ.shoveK);
    if (dv < 0.6 || R < 1.5) return;
    const world = ctx.physics.world;
    const t = b.translation(_bt);
    _a.set(t.x, t.y, t.z);
    _shoved.length = 0;
    try {
      world.intersectionsWithShape(_a, _rot, new RAPIER.Ball(R + 0.5), (c) => {
        const p = c.parent();
        if (p && p.handle !== b.handle && !_shoved.includes(p.handle)) _shoved.push(p.handle);
        return _shoved.length < 32;
      }, RAPIER.QueryFilterFlags.EXCLUDE_FIXED, BODY_FILTER);
    } catch {
      /* query failed */
    }
    for (const h of _shoved) {
      const o = world.getRigidBody(h);
      if (!o || !o.isDynamic()) continue;
      const ot = o.translation(_bt);
      let dx = ot.x - _a.x, dz = ot.z - _a.z;
      const l = Math.sqrt(dx * dx + dz * dz);
      if (l < 1e-3) {
        dx = 1;
        dz = 0;
      } else {
        dx /= l;
        dz /= l;
      }
      const m = o.mass();
      _v.x = dx * dv * m;
      _v.y = dv * 0.18 * m;
      _v.z = dz * dv * m;
      o.applyImpulse(_v, true);
    }
    _shoved.length = 0;
  }

  /** The centre of a thing now (LOCAL) → out; false = gone. */
  private centreOf(e: Entry, out: THREE.Vector3): boolean {
    if (e.free) return !!e.def?.positionOf?.(e.h, out);
    const b = this.bodyOf(e);
    if (!b) return false;
    const t = b.translation(_bt);
    out.set(t.x, t.y, t.z);
    return true;
  }

  /** Visual scale of a generic thing (every frame while its spring moves). */
  private setVisual(e: Entry, s: number): void {
    if (!e.genOwn || !e.obj) return;
    e.obj.scale.copy(e.objS0).multiplyScalar(s);
  }

  /** Leave the list: restore = back to ×1 exactly (colliders, mass, visual). */
  private drop(e: Entry, restore: boolean): void {
    const i = this.entries.indexOf(e);
    if (i >= 0) this.entries.splice(i, 1);
    if (this.cont === e) this.cont = null;
    if (!restore || e.popped) return;
    if (!e.free && !this.bodyOf(e)) return;
    try {
      if (e.def) e.def.setScale(e.h, e.base, e.base * e.applied);
      else {
        e.gen?.restore(this.ctx.physics.world);
        if (e.obj) e.obj.scale.copy(e.objS0);
      }
      const b = e.free ? null : this.bodyOf(e);
      if (b) this.emitScaled(b.handle, 1 / e.applied, 1, false);
    } catch {
      /* gone */
    }
  }

  /** Over the cap: it keeps the size it reached and leaves our list. */
  private bake(e: Entry): void {
    const s = Math.pow(2, e.lt);
    if (Math.abs(s - e.applied) > 1e-4) this.applyScale(e, s);
    this.setVisual(e, s);
    this.drop(e, false);
  }

  /** Below the minimum: a puff, a pip, gone (through the owner, else hidden + body disabled). */
  private pop(e: Entry): void {
    const ctx = this.ctx;
    const b = this.bodyOf(e);
    if (this.centreOf(e, _a)) {
      try {
        ctx.fx.smoke(_a, 0.25);
        _n.set(0, 1, 0);
        ctx.fx.sparks(_a, _n, 0.5);
      } catch {
        /* fx */
      }
    }
    this.sound.pop();
    try {
      if (e.def?.despawn) e.def.despawn(e.h);
      else if (e.sky && ctx.skyTraffic) ctx.skyTraffic.remove(e.sky.id);
      else {
        if (e.obj) e.obj.visible = false;
        if (b) b.setEnabled(false);
      }
    } catch {
      /* owner refused */
    }
    e.popped = true;
    this.drop(e, false);
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number): void {
    const realDt = this.ctx.engine.realDt;
    this.clock += realDt;
    this.input(realDt);
    if (this.slowBeat > 0) {
      this.slowBeat -= realDt;
      if (this.slowBeat <= 0) this.ctx.game.holdTimeScale('size', null);
    }
    this.continuous(realDt);
    this.landPending(realDt);
    this.step(Math.min(0.05, Math.max(0, dt)));
    this.stepMe(Math.min(0.05, Math.max(0, dt)));
  }

  private step(dt: number): void {
    const look = this.look;
    look.beginShells();
    const rebuildEvery = 1 / Math.max(1, SZ.rebuildHz);
    const rebuildOwner = 1 / Math.max(1, SZ.rebuildHzOwner);
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (!this.alive(e)) {
        this.drop(e, false);
        continue;
      }
      // spring (log space), 2 substeps
      const w = e.reset ? SZ.resetW : SZ.springW;
      const z = e.reset ? SZ.resetZ : SZ.springZ;
      const h = dt * 0.5;
      for (let k = 0; k < 2; k++) {
        const acc = -w * w * (e.ls - e.lt) - 2 * z * w * e.lv;
        e.lv += acc * h;
        e.ls += e.lv * h;
      }
      const settled = Math.abs(e.ls - e.lt) < 0.004 && Math.abs(e.lv) < 0.02;
      if (settled) {
        e.ls = e.lt;
        e.lv = 0;
      }
      const s = Math.pow(2, e.ls);
      this.setVisual(e, s);
      const every = e.def?.heavy ? rebuildOwner : rebuildEvery;
      if (Math.abs(s / e.applied - 1) > 0.004 && (settled || this.clock - e.lastApplyT >= every)) {
        if (!this.applyScale(e, s)) {
          this.drop(e, false);
          continue;
        }
      }
      if (e.popAt === e.popAt && this.clock >= e.popAt) {
        this.pop(e);
        continue;
      }
      if (settled && e.reset && e.lt === 0) {
        this.drop(e, true);
        continue;
      }
      if (e.glow > 0) e.glow -= dt;
      // a deep creak while something huge settles
      if (s >= 8 && Math.abs(e.lv) > 0.08) this.sound.creak(Math.min(1, s / 16));
      this.impacts(e, s);
      if ((e.glow > 0 || !settled) && this.centreOf(e, _p)) {
        const k = Math.min(1, Math.max(0, e.glow / SZ.shellS)) * (settled ? 1 : 1.2);
        look.shell(_p.x, _p.y, _p.z, e.r0 * s * 1.12, e.kind, k);
      }
    }
    look.endShells();
  }

  /** Grown things landing hard: a D01 impact at the contact, dust ring, F02 ring, hit-stop. */
  private impacts(e: Entry, s: number): void {
    if (s < SZ.impactScale) {
      e.vy = 0;
      return;
    }
    const b = this.bodyOf(e);
    if (!b || !b.isDynamic()) return;
    const lv = b.linvel(_bv);
    const vy = lv.y;
    const prev = e.vy;
    e.vy = vy;
    if (!(prev < -SZ.impactSpeed) || vy < prev * 0.35 || this.clock < e.cd) return;
    e.cd = this.clock + SZ.impactCooldown;
    const ctx = this.ctx;
    const t = b.translation(_bt);
    const low = e.gen ? e.gen.lowest1(b) * s : -e.r0 * s * 0.5;
    _a.set(t.x, t.y + low, t.z);
    const speed = -prev;
    const mass = b.mass();
    const radius = Math.min(SZ.impactRadiusMax, 3 * s);
    try {
      ctx.damage?.apply({
        position: _a,
        radius,
        impulse: Math.max(20, Math.min(5000, (mass * speed) / 2000)),
        kind: 'impact',
        source: 'size',
        legacyEvent: s >= SZ.shockScale,
      });
    } catch {
      /* damage */
    }
    // dust ring
    try {
      const n = this.phone ? 5 : 9;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        _p.set(_a.x + Math.cos(a) * radius * 0.45, _a.y + 0.5, _a.z + Math.sin(a) * radius * 0.45);
        ctx.fx.dust(_p, Math.min(2.5, 0.6 + s * 0.08));
      }
    } catch {
      /* fx */
    }
    this.sound.boom(Math.min(1.5, s / 12));
    try {
      ctx.cameraRig.shake(Math.min(1, 0.25 + s * 0.04), 0.6);
    } catch {
      /* rig */
    }
    if (s >= SZ.shockScale) {
      try {
        ctx.features.shockwave?.spawn({ position: _a, tier: s >= 16 ? 'huge' : 'medium', source: 'size', reach: radius * 2.2, strength: Math.min(0.9, 0.3 + s * 0.03) });
      } catch {
        /* shockwave */
      }
    }
    if (s >= SZ.stopScale) {
      try {
        ctx.features.slowmo?.hitStop(0.08);
      } catch {
        /* slowmo */
      }
      if (this.clock - this.lastCut > 4) {
        this.lastCut = this.clock;
        try {
          ctx.director?.cut?.(_a, { radius: Math.max(30, radius * 1.5), seconds: 3 });
        } catch {
          /* director */
        }
      }
    }
  }

  private stepMe(dt: number): void {
    const moving = this.meLs !== this.meLt || this.meLv !== 0;
    if (!moving) return;
    const w = SZ.springW, z = SZ.springZ;
    const h = dt * 0.5;
    for (let k = 0; k < 2; k++) {
      const acc = -w * w * (this.meLs - this.meLt) - 2 * z * w * this.meLv;
      this.meLv += acc * h;
      this.meLs += this.meLv * h;
    }
    const settled = Math.abs(this.meLs - this.meLt) < 0.004 && Math.abs(this.meLv) < 0.02;
    if (settled) {
      this.meLs = this.meLt;
      this.meLv = 0;
    }
    const s = Math.pow(2, this.meLs);
    CHASE_SIZE.k = s;
    if (Math.abs(s / this.meApplied - 1) > 0.004 && (settled || this.clock - this.meApplyT >= 1 / Math.max(1, SZ.rebuildHzOwner))) {
      const set = this.meSetter();
      this.meApplyT = this.clock;
      if (set) {
        try {
          const prev = this.meApplied;
          set(s);
          this.meApplied = s;
          const pb = playerBody(this.ctx);
          if (pb) {
            if (s > prev && pb.isDynamic()) this.lift(pb, this.bodyRadius(pb));
            this.emitScaled(pb.handle, s / prev, s, true);
          }
        } catch {
          /* owner refused */
        }
      } else {
        // the hook went away (Become): you are ×1 again
        this.meLs = this.meLt = this.meLv = 0;
        this.meApplied = 1;
        CHASE_SIZE.k = 1;
      }
    }
  }

  // ─────────────────────────────── input ───────────────────────────────
  private yieldKey(): boolean {
    const ctx = this.ctx;
    if (ctx.features.hivemind?.armed) return true; // the Hive's formation key while it is armed
    // the hero's own 5 = the Atlas form (T8-N01 reads it raw)
    if ((ctx.game.mode as string) === 'hero' && ctx.features.heroAtlas && ctx.weapons?.current?.id !== 'hive') return true;
    return false;
  }

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.code !== 'Digit5' && e.code !== 'Numpad5') return;
    if (e.type === 'keyup') {
      if (this.keyDown) this.keyRelease();
      return;
    }
    if (e.repeat || this.keyDown) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (this.yieldKey()) return;
    if (this.ctx.game.state !== 'driving' || !this.ctx.input.enabled) return;
    this.used();
    if (e.shiftKey) {
      this.keyShift = true;
      this.toast(this.reset('all'));
      return;
    }
    this.keyDown = true;
    this.keyT = 0;
    this.keyUsed = false;
    this.chipT = 0;
  };

  private keyRelease(): void {
    this.keyDown = false;
    this.keyShift = false;
    if (this.cont || this.contMe) this.endContinuous();
    else if (!this.keyUsed) this.toast(this.fire());
  }

  private readonly onWheel = (e: WheelEvent): void => {
    if (!this.keyDown) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.keyUsed = true;
    if (Math.abs(e.deltaY) < 1) return;
    this.cycleMode(e.deltaY > 0 ? 1 : -1);
  };

  private readonly onBlur = (): void => {
    if (this.keyDown) {
      this.keyDown = false;
      this.keyUsed = true;
      this.endContinuous();
    }
  };

  private input(realDt: number): void {
    if (this.keyDown) {
      this.keyT += realDt;
      if (!this.keyUsed && this.keyT >= SZ.holdS) {
        this.keyUsed = true;
        this.startContinuous();
      }
    }
    // pad: View + RB while the size ray is the god power used last; LT / RT while View is held = shrink / grow steps
    const g = this.ctx.features.god;
    const mine = !!g && g.power === 'size';
    const inp = this.ctx.input;
    const held = mine && inp.held(POWER_ACTION);
    if (held) {
      if (!this.padDown) {
        this.padDown = true;
        this.padT = 0;
        this.padUsed = false;
      }
      this.padT += realDt;
      if (!this.padUsed && this.padT >= SZ.holdS) {
        this.padUsed = true;
        this.startContinuous();
      }
    } else if (this.padDown) {
      this.padDown = false;
      if (this.cont || this.contMe) this.endContinuous();
      else if (!this.padUsed) this.toast(this.fire());
    }
    if (mine) {
      const gp = firstPad();
      const view = !!gp && !!gp.buttons[8]?.pressed;
      const lt = view && (gp?.buttons[6]?.value ?? 0) > 0.5;
      const rt = view && (gp?.buttons[7]?.value ?? 0) > 0.5;
      if (lt && !this.padLT) this.toast(this.fire('shrink'));
      if (rt && !this.padRT) this.toast(this.fire('grow'));
      this.padLT = lt;
      this.padRT = rt;
    }
    this.chipUpdate(realDt);
  }

  private startContinuous(): void {
    const m = this.mode;
    const dir = m.op === 'reset' ? 0 : m.k >= 1 ? 1 : -1;
    if (!dir) return;
    if (m.op === 'me') {
      if (!this.meSetter()) {
        this.toast(this.me('mul', 1));
        return;
      }
      this.contMe = true;
      this.contDir = dir;
      return;
    }
    const pk = this.aim();
    if (pk.freeDef) {
      const key = freeKey(pk.freeDef, pk.freeH);
      const e = this.entries.find((x) => x.free && x.key === key) ?? this.captureFree(pk.freeDef, pk.freeH, key);
      this.cont = e;
      this.contDir = dir;
      e.reset = false;
      e.kind = dir > 0 ? 'grow' : 'shrink';
      return;
    }
    if (!pk.body || pk.me) {
      if (pk.me && this.meSetter()) {
        this.contMe = true;
        this.contDir = dir;
      } else if (pk.rooted) this.rooted(pk.point);
      return;
    }
    let e = this.entryOfHandle(pk.body.handle);
    if (!e) {
      const r = this.capture(pk.body, pk.collider);
      if (typeof r === 'string') {
        this.toast(r);
        this.sound.fizzle();
        return;
      }
      e = r;
    }
    this.cont = e;
    this.contDir = dir;
    e.reset = false;
    e.kind = dir > 0 ? 'grow' : 'shrink';
  }

  private continuous(realDt: number): void {
    if (!this.cont && !this.contMe) return;
    const max = this.phone ? SZ.maxScalePhone : SZ.maxScale;
    const dl = this.contDir * log2(SZ.contRate) * realDt;
    let s = 1;
    if (this.contMe) {
      this.meLt = Math.max(log2(0.1), Math.min(log2(max * 0.5), this.meLt + dl));
      s = Math.pow(2, this.meLt);
    } else if (this.cont) {
      const e = this.cont;
      const emax = Math.min(max, e.def?.maxScale ? e.def.maxScale / e.base : Infinity);
      e.lt = Math.max(log2(SZ.minScale), Math.min(log2(emax), e.lt + dl));
      e.glow = SZ.shellS;
      s = Math.pow(2, e.lt);
      // the beam stays on while held
      if (this.centreOf(e, _p)) {
        this.camOrigin(_o);
        this.look.fire(_o, _p, e.kind, 0.12);
      }
    }
    this.sound.hold(true, s, this.contDir > 0);
  }

  private endContinuous(): void {
    this.sound.hold(false, 1, true);
    const e = this.cont;
    this.cont = null;
    this.contMe = false;
    if (e) {
      // the springy settle: a kick past the target
      e.lv += this.contDir * 0.9;
      if (Math.pow(2, e.lt) <= SZ.minScale * 1.01 && this.contDir < 0) {
        e.lt = log2(SZ.minScale * 0.6);
        e.popAt = this.clock + 0.25;
      }
      this.toast(`${this.contDir > 0 ? '📏' : '🔬'} ${e.label} ×${fmtK(Math.pow(2, e.lt))}`);
    }
  }

  private chipUpdate(realDt: number): void {
    if (this.chipT > 0) this.chipT -= realDt;
    const show = this.keyDown || this.chipT > 0;
    if (!show) {
      if (this.chip && this.chip.style.display !== 'none') this.chip.style.display = 'none';
      return;
    }
    if (!this.chip) {
      const el = document.createElement('div');
      el.className = 'feat-size-chip fade-cine';
      el.dataset.feature = 'size';
      el.style.cssText =
        'position:fixed;left:50%;top:calc(50% + 34px);transform:translateX(-50%);z-index:15;pointer-events:none;' +
        'font:600 13px/1.3 system-ui,sans-serif;color:#eafff8;background:rgba(24,52,58,.76);border:1px solid rgba(125,255,216,.55);' +
        'border-radius:12px;padding:4px 10px;white-space:nowrap;text-shadow:0 1px 2px #0008';
      document.body.appendChild(el);
      this.chip = el;
    }
    const sig = `${this.modeI}|${this.cont || this.contMe ? 1 : 0}`;
    if (sig !== this.chipSig) {
      this.chipSig = sig;
      this.chip.textContent = this.cont || this.contMe
        ? `${this.mode.icon} ${this.contDir > 0 ? 'growing' : 'shrinking'}… release to settle`
        : `${this.mode.icon} ${this.mode.label} · wheel = mode · hold = continuous · Shift+5 = reset all`;
    }
    if (this.chip.style.display === 'none') this.chip.style.display = '';
  }

  dispose(): void {
    this.resetAllNow();
    if (this.meLt !== 0) {
      const set = this.meSetter();
      try {
        set?.(1);
      } catch {
        /* owner gone */
      }
    }
    CHASE_SIZE.k = 1;
    if (this.slowBeat > 0) this.ctx.game.holdTimeScale('size', null);
    for (const f of this.offs) f();
    this.offs.length = 0;
    window.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('keyup', this.onKey, true);
    window.removeEventListener('wheel', this.onWheel, { capture: true });
    window.removeEventListener('blur', this.onBlur);
    this.look.dispose();
    this.sound.dispose();
    this.chip?.remove();
    this.chip = null;
    bindBuiltins(null);
  }
}

function freeKey(def: ScalableDef, h: unknown): string {
  const r = h as { i?: number; herd?: number; id?: number };
  return `${def.id}:${r.i ?? r.id ?? '?'}:${r.herd ?? ''}`;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

export function fmtK(k: number): string {
  return k >= 10 ? String(Math.round(k)) : k >= 1 ? String(Math.round(k * 10) / 10) : String(Math.round(k * 100) / 100);
}

function firstPad(): Gamepad | null {
  const nav = navigator as Navigator & { getGamepads?: () => (Gamepad | null)[] };
  if (typeof nav.getGamepads !== 'function') return null;
  const list = nav.getGamepads();
  for (let i = 0; i < list.length; i++) {
    const g = list[i];
    if (g && g.connected) return g;
  }
  return null;
}
