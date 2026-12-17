import RAPIER from '@dimforge/rapier3d-compat';
import type * as THREE from 'three';
import { CONFIG } from '../config';
import type { GameContext } from '../game/contracts';
import type { Engine } from './Engine';
import { Graveyard, type BuryOptions } from './Graveyard';
import type { EventBus } from './EventBus';
import type { GameEvents } from './events';
import type { Perf } from './Perf';
import { G, budgetHooks, type Physics } from './Physics';
import type { Quality } from './Quality';

/**
 * Z05 · Physics budget = `ctx.physicsBudget`. Owner: core (T1).
 *
 * Rapier stays fast however much is blown up:
 *  - EVERY dynamic body is tracked from its creation (core wraps world.createRigidBody / removeRigidBody): owner = the
 *    system / feature running when it was made (`ctx.perf.owner`), priority guessed from its collider groups (player
 *    = never touched, planes 7, parked cars 6, people 5, props 2, debris 0). `track(body, { owner, priority, … })`
 *    refines an entry (callbacks, mesh for the fade).
 *  - Every `passSteps` (15) fixed steps: awake bodies are counted (Rapier's active set). Over the quality cap
 *    (`maxActiveBodies` × capScale) the lowest `priority × 1000 − distance to the focus + speed bonus` go to sleep.
 *  - A tracked body asleep > `freezeAfter` (4 s), or asleep 1 s beyond `freezeFar` (300 m), FREEZES: its type becomes
 *    Fixed (no solver, no integration, a pile is never woken by a neighbour). Owners see nothing: on a frozen body
 *    isSleeping() = true, isDynamic() = true, isFixed() = false, bodyType() = Dynamic, and ANY write the owner makes
 *    (setTranslation / setLinvel / applyImpulse / addForce / wakeUp / setEnabled / setBodyType / a joint) thaws it
 *    first (Dynamic again, still asleep): explosions, pools and drivers keep working unchanged. An owner's
 *    `onFreeze(body)` returning false keeps a body out of the freezer.
 *  - Frozen bodies within `thawR` of the focus (or its 1.5 s look-ahead) thaw (the player always meets real bodies);
 *    an 'explosion' event thaws every frozen body in its radius before the owners' handlers push them.
 *  - Over `maxBodies` (awake + asleep + frozen): the oldest removable bodies (track()ed with onRemove, priority ≤ 3,
 *    not near the focus) shrink out in 0.5 s and are removed.
 *  - Death-spiral guard: physics.step p95 over the last 30 steps > 8 ms → ≤ 2 sub-steps per frame (slight slow-mo
 *    instead of stutter) until 3 s under 5 ms (`engine.subStepCap`).
 *  - Rapier solver iterations by quality (2 / 4 / 4); CCD added to tracked bodies faster than 60 m/s.
 * Data: parallel typed arrays keyed by the body's arena index (low 32 bits of the handle); no allocation per step.
 */

export interface TrackOptions {
  owner: string;
  /** 0 debris … 10 vehicles; Infinity = never slept / frozen / removed (default: guessed from collider groups). */
  priority?: number;
  /** Called before the budget freezes the body. Return false to keep it a normal (sleeping) body; turn it static
   * yourself and return true to take over (the budget then forgets it). Default: frozen in place (Fixed). */
  onFreeze?(body: RAPIER.RigidBody): boolean | void;
  /** The budget removes this body (cleanup / over maxBodies): drop your references and visuals. The body (and its
   * colliders) is removed right after, unless you removed it yourself. Without it a body is never removed. */
  onRemove?(body: RAPIER.RigidBody): void;
  /** The visual: shrinks out over 0.5 s before onRemove (over maxBodies), or is buried (see `bury`). */
  mesh?: THREE.Object3D;
  /** With mesh + onRemove: when it settles (the freeze) or goes over maxBodies, `mesh` becomes instanced static
   * rubble in the graveyard (stays for the session, 1 draw call per kind) and the body is removed (onRemove). */
  bury?: boolean | BuryOptions;
}

export interface PhysicsBudgetStats {
  /** Awake dynamic bodies after the last pass (Rapier's active set). */
  active: number;
  /** Tracked dynamic bodies: awake + asleep + frozen. */
  total: number;
  frozen: number;
  asleep: number;
  /** Tracked dynamic bodies (incl. frozen) per owner. */
  byOwner: Record<string, number>;
  /** physics.step: last ms, p95 over the last 30 steps. */
  stepMs: number;
  stepP95: number;
  /** Current caps (quality × capScale). */
  cap: number;
  maxBodies: number;
  /** Sub-steps per frame allowed by the death-spiral guard (0 = no limit from the guard). */
  guardSubSteps: number;
  /** Lifetime counters. */
  slept: number;
  froze: number;
  thawed: number;
  removed: number;
  /** Bodies with CCD added by the budget right now. */
  ccd: number;
  /** ms of the last pass (bookkeeping cost). */
  passMs: number;
  /** Graveyard: buried wrecks, their instanced pieces, pools (= draw calls), graves flying again. */
  graves: number;
  gravePieces: number;
  gravePools: number;
  graveLifted: number;
}

type GBody = RAPIER.RigidBody & { __gf?: number };

// state per slot
const S_EMPTY = 0;
const S_LIVE = 1; // dynamic
const S_OTHER = 2; // kinematic / fixed (by its owner): ignored until it becomes dynamic
const S_FROZEN = 3; // made Fixed by the budget
const S_FADING = 4; // shrinking out, then removed

// flags
const F_EXPLICIT = 1;
const F_CCD = 2;
const F_NOFREEZE = 4; // owner refused (onFreeze → false) or a jointed body: sleeps only

const DYNAMIC = 0 as RAPIER.RigidBodyType; // RAPIER.RigidBodyType.Dynamic
const FIXED = 1 as RAPIER.RigidBodyType; // RAPIER.RigidBodyType.Fixed

const _f64 = new Float64Array(1);
const _u32 = new Uint32Array(_f64.buffer);
/** Arena index of a Rapier handle (bit-cast f64: index | generation << 32). */
export function handleIndex(h: number): number {
  _f64[0] = h;
  return _u32[0];
}

const _v: RAPIER.Vector = { x: 0, y: 0, z: 0 };

/** The budget whose wrappers are live (one game per page). */
let live: PhysicsBudget | null = null;
let hooked = false;
let rawSetBodyType: ((this: RAPIER.RigidBody, t: RAPIER.RigidBodyType, wake: boolean) => void) | null = null;

/**
 * RigidBody prototype wrappers (once per page): owner writes thaw a frozen body first, type getters report a frozen
 * body as the sleeping dynamic body it was. `budgetHooks.quiet` (the origin shift) skips the thaw.
 */
function installBodyHooks(): void {
  if (hooked) return;
  hooked = true;
  const P = RAPIER.RigidBody.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  const touch = ['setTranslation', 'setRotation', 'setLinvel', 'setAngvel', 'applyImpulse', 'applyImpulseAtPoint', 'applyTorqueImpulse', 'addForce', 'addForceAtPoint', 'addTorque', 'wakeUp', 'setEnabled', 'setNextKinematicTranslation', 'setNextKinematicRotation'];
  for (const name of touch) {
    const raw = P[name];
    if (typeof raw !== 'function') continue;
    P[name] = function (this: GBody, a?: unknown, b?: unknown, c?: unknown) {
      if (this.__gf === 1 && budgetHooks.quiet === 0 && live) live.thawBody(this, false);
      return raw.call(this, a, b, c);
    };
  }
  const st = P.setBodyType;
  if (typeof st === 'function') {
    rawSetBodyType = st as unknown as typeof rawSetBodyType;
    P.setBodyType = function (this: GBody, t?: unknown, w?: unknown) {
      if (this.__gf === 1) this.__gf = 0; // the owner's choice wins: no longer ours
      st.call(this, t, w);
      live?.typeChanged(this, t as RAPIER.RigidBodyType);
    };
  }
  const lie = (name: string, frozen: unknown): void => {
    const raw = P[name];
    if (typeof raw !== 'function') return;
    P[name] = function (this: GBody) {
      return this.__gf === 1 ? frozen : raw.call(this);
    };
  };
  lie('isSleeping', true);
  lie('isDynamic', true);
  lie('isFixed', false);
  lie('isMoving', false);
  lie('bodyType', DYNAMIC);
}

export class PhysicsBudget {
  readonly stats: PhysicsBudgetStats = {
    active: 0, total: 0, frozen: 0, asleep: 0, byOwner: {}, stepMs: 0, stepP95: 0, cap: 0, maxBodies: 0, guardSubSteps: 0,
    slept: 0, froze: 0, thawed: 0, removed: 0, ccd: 0, passMs: 0, graves: 0, gravePieces: 0, gravePools: 0, graveLifted: 0,
  };
  /** The wreck graveyard (instanced static rubble): see core/Graveyard.ts. */
  readonly graveyardStore: Graveyard;

  // ── per slot (arena index) ──
  private cap = 0;
  private hnd = new Float64Array(0);
  private st = new Uint8Array(0);
  private fl = new Uint8Array(0);
  private own = new Uint16Array(0);
  private pri = new Float32Array(0);
  private seenAt = new Float64Array(0);
  private checkAt = new Float64Array(0);
  private born = new Float64Array(0);
  private px = new Float32Array(0);
  private py = new Float32Array(0);
  private pz = new Float32Array(0);
  private pos = new Int32Array(0); // slot → position in `list` (-1 = not listed)
  // ── dense list of tracked slots ──
  private list = new Int32Array(256);
  private n = 0;
  private readonly opts = new Map<number, TrackOptions>(); // explicit tracks (slot → options)
  // ── owners ──
  private readonly ownerIds = new Map<string, number>();
  private readonly ownerNames: string[] = [];
  private ownerCount = new Uint32Array(64);
  // ── pass scratch ──
  private aIdx = new Int32Array(512);
  private aScore = new Float32Array(512);
  private aN = 0;
  private stepN = 0;
  private simT = 0;
  private serial = 0;
  // ── step-time ring (death-spiral guard) ──
  private readonly ring = new Float32Array(30);
  private readonly ringSorted = new Float32Array(30);
  private ringN = 0;
  private ringI = 0;
  private guardOn = false;
  private calmT = 0;
  // ── focus ──
  private fx = 0;
  private fy = 0;
  private fz = 0;
  private fvx = 0;
  private fvz = 0;
  private hasFocus = false;
  // ── removals (shrink fade) ──
  private readonly fading: { i: number; h: number; t: number; mesh: THREE.Object3D | null; sx: number; sy: number; sz: number }[] = [];
  private world: RAPIER.World | null = null;
  private solverIters = -1;

  constructor(
    private physics: Physics,
    private engine: Engine,
    private quality: Quality,
    events: EventBus<GameEvents>,
    private perf: Perf,
  ) {
    this.grow(1024);
    this.graveyardStore = new Graveyard(physics, engine.scene, () => this.graveyard, (body, group, bury, onRemove) =>
      this.track(body, { owner: 'graveyard', priority: 1, mesh: group, bury, onRemove }),
    );
    events.on('originShift', ({ delta }) => {
      this.shift(delta.x, delta.z);
      this.graveyardStore.shift(delta.x, delta.z);
    });
    events.on('explosion', ({ position, radius }) => {
      this.thawNear(position.x, position.y, position.z, Math.max(4, radius * 1.3 + 3), Infinity);
      this.graveyardStore.blast(position, radius); // ≥ 30 m: buried wrecks fly again
    });
    events.on('qualityChanged', () => this.applySolver());
  }

  /** Game: the context (graveyard colliders through ctx.colliders, off-frame shader compiles). */
  set ctx(ctx: GameContext) {
    this.graveyardStore.ctx = ctx;
  }

  /** After physics.init(): wraps the world's body creation / removal and RigidBody's prototype (once). */
  init(): void {
    const w = this.physics.world;
    this.world = w;
    live = this;
    installBodyHooks();
    const W = w as unknown as Record<string, (...a: unknown[]) => unknown>;
    const create = W.createRigidBody;
    W.createRigidBody = (desc: unknown) => {
      const b = create.call(w, desc) as GBody;
      b.__gf = 0; // one hidden class for every body (the prototype wrappers read it)
      this.adopt(b, (desc as RAPIER.RigidBodyDesc).status);
      return b;
    };
    const remove = W.removeRigidBody;
    W.removeRigidBody = (b: unknown) => {
      if (b) this.forget(b as GBody);
      return remove.call(w, b);
    };
    // a joint on a frozen body: thaw both ends first (a dynamic body hanging from a Fixed one is not the owner's idea)
    for (const name of ['createImpulseJoint', 'createMultibodyJoint']) {
      const raw = W[name];
      if (typeof raw !== 'function') continue;
      W[name] = (params: unknown, b1: unknown, b2: unknown, wake: unknown) => {
        if ((b1 as GBody | null)?.__gf === 1) this.thawBody(b1 as GBody, false);
        if ((b2 as GBody | null)?.__gf === 1) this.thawBody(b2 as GBody, false);
        return raw.call(w, params, b1, b2, wake);
      };
    }
    this.physics.onPostStep(this.onStep);
    this.physics.stepTimer = this.onStepTime;
    this.applySolver();
  }

  // ─────────────────────────────── public API ───────────────────────────────
  /** Most awake dynamic bodies the frame affords (quality preset × CONFIG.physics.budget.capScale). */
  get maxActiveBodies(): number {
    return Math.max(8, Math.round(this.quality.current.maxActiveBodies * CONFIG.physics.budget.capScale));
  }
  /** Awake + asleep + frozen tracked dynamic bodies before the oldest removable ones go. */
  get maxBodies(): number {
    return Math.max(16, Math.round(this.quality.current.maxBodies * CONFIG.physics.budget.capScale));
  }
  /** D01: debris bodies before visual-only debris (Z06). */
  get debrisBodies(): number {
    return Math.max(4, Math.round(this.quality.current.debrisBodies * CONFIG.physics.budget.capScale));
  }
  /** C03: ragdolls at once. */
  get ragdolls(): number {
    return Math.max(4, Math.round(this.quality.current.ragdolls * CONFIG.physics.budget.capScale));
  }
  /** Frozen graveyard pieces kept for the session. */
  get graveyard(): number {
    return Math.max(16, Math.round(this.quality.current.graveyard * CONFIG.physics.budget.capScale));
  }

  /** Refine (or start) tracking of a dynamic body: owner, priority, callbacks. Safe to call again. */
  track(body: RAPIER.RigidBody, o: TrackOptions): void {
    if (!body || !this.world) return;
    const b = body as GBody;
    if (b.__gf === undefined) b.__gf = 0;
    let i = this.slotOf(b);
    if (i < 0) {
      this.adopt(b, rawType(b));
      i = this.slotOf(b);
      if (i < 0) return;
    }
    this.own[i] = this.ownerId(o.owner || 'untracked');
    if (typeof o.priority === 'number' && !Number.isNaN(o.priority)) this.pri[i] = o.priority;
    this.fl[i] |= F_EXPLICIT;
    this.fl[i] &= ~F_NOFREEZE;
    this.opts.set(i, o);
  }

  /** Stop budgeting a body (it is thawed first when frozen): still counted, never slept / frozen / removed. */
  untrack(body: RAPIER.RigidBody): void {
    const b = body as GBody;
    if (!b) return;
    if (b.__gf === 1) this.thawBody(b, false);
    const i = this.slotOf(b);
    if (i < 0) return;
    this.pri[i] = Infinity;
    this.fl[i] &= ~F_EXPLICIT;
    this.opts.delete(i);
  }

  /**
   * The wreck graveyard: copy `object`'s visible meshes into instanced static rubble (+ one static box collider)
   * that stays for the session; then drop `object` (don't dispose shared geometries / materials). Returns pieces.
   */
  bury(object: THREE.Object3D, o?: BuryOptions): number {
    const n = this.graveyardStore.bury(object, o);
    this.graveStats();
    return n;
  }

  // T2 hook (T2-N07-b): the visual a feature gave track() (wormhole gates draw it half-through a ring), else null.
  meshOf(body: RAPIER.RigidBody): THREE.Object3D | null {
    const i = body ? this.slotOf(body) : -1;
    return i < 0 ? null : (this.opts.get(i)?.mesh ?? null);
  }

  /** Is this body frozen by the budget right now? */
  isFrozen(body: RAPIER.RigidBody): boolean {
    return (body as GBody)?.__gf === 1;
  }

  /** Game.update: what the player controls (local coords). */
  setFocus(p: THREE.Vector3, realDt: number): void {
    if (this.hasFocus && realDt > 0) {
      const k = Math.min(1, realDt * 4);
      const vx = (p.x - this.fx) / realDt;
      const vz = (p.z - this.fz) / realDt;
      // teleports / origin jumps: ignore absurd speeds
      if (vx * vx + vz * vz < 600 * 600) {
        this.fvx += (vx - this.fvx) * k;
        this.fvz += (vz - this.fvz) * k;
      }
    }
    this.fx = p.x;
    this.fy = p.y;
    this.fz = p.z;
    this.hasFocus = true;
  }

  /**
   * Remove what can be removed: every tracked body with an onRemove (of `owner`, else all), at once (no fade). Owners
   * listening to 'physicsBudget.cleanup' clear their own wrecks / graveyards. Returns the bodies removed.
   */
  cleanup(owner?: string, events?: EventBus<GameEvents>): number {
    const oid = owner ? this.ownerIds.get(owner) : undefined;
    if (owner && oid === undefined) {
      const n = this.graveyardStore.clear(owner);
      this.graveStats();
      events?.emit('physicsBudget.cleanup', { owner });
      return n;
    }
    let removed = 0;
    for (let k = this.n - 1; k >= 0; k--) {
      const i = this.list[k];
      if (oid !== undefined && this.own[i] !== oid) continue;
      const o = this.opts.get(i);
      if (!o?.onRemove) continue;
      if (this.removeNow(i)) removed++;
      if (k > this.n) k = this.n; // onRemove may have removed others: never read past the list
    }
    for (const f of this.fading) if (this.st[f.i] === S_FADING) this.finishFade(f);
    this.fading.length = 0;
    removed += this.graveyardStore.clear(owner);
    this.graveStats();
    events?.emit('physicsBudget.cleanup', { owner: owner ?? null });
    return removed;
  }

  /** Thaw every frozen body within r of (x, y, z) (local), at most `max`. Returns how many. */
  thawNear(x: number, y: number, z: number, r: number, max = CONFIG.physics.budget.perPass): number {
    const w = this.world;
    if (!w || !this.stats.frozen) return 0;
    const r2 = r * r;
    let n = 0;
    for (let k = 0; k < this.n && n < max; k++) {
      const i = this.list[k];
      if (this.st[i] !== S_FROZEN) continue;
      const dx = this.px[i] - x, dy = this.py[i] - y, dz = this.pz[i] - z;
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      const b = w.bodies.get(this.hnd[i]) as GBody | null;
      if (!b) {
        this.drop(i);
        k--;
        continue;
      }
      this.thawBody(b, false);
      n++;
    }
    return n;
  }

  /** Text report (`bodies` / `physics stats`). */
  report(): string {
    const s = this.stats;
    const owners = Object.entries(s.byOwner).filter((e) => e[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k} ${v}`).join(' · ');
    const w = this.world;
    const all = w ? w.bodies.len() : 0;
    const cols = w ? w.colliders.len() : 0;
    const st = this.physics.streamer?.stats;
    return (
      `physics: ${s.active} awake (cap ${s.cap}) · ${s.asleep} asleep · ${s.frozen} frozen · ${s.total} tracked (max ${s.maxBodies}) · ${all} bodies / ${cols} colliders in Rapier\n` +
      `step ${s.stepMs.toFixed(2)} ms (p95 ${s.stepP95.toFixed(2)})${s.guardSubSteps ? ` · GUARD: ${s.guardSubSteps} sub-steps/frame` : ''} · solver ${this.solverIters} it · ccd ${s.ccd} · pass ${s.passMs.toFixed(3)} ms\n` +
      `lifetime: slept ${s.slept} · froze ${s.froze} · thawed ${s.thawed} · removed ${s.removed}\n` +
      `graveyard: ${s.graves} wrecks · ${s.gravePieces} pieces (cap ${this.graveyard}) · ${s.gravePools} draw pools${s.graveLifted ? ` · ${s.graveLifted} flying again` : ''}\n` +
      (st ? `streamed static colliders: ${st.live} / ${st.entries} entries live (${st.colliders} colliders) · built ${st.created} · removed ${st.removed}${st.pending ? ` · ${st.pending} pending` : ''}\n` : '') +
      `by owner: ${owners || 'none'}`
    );
  }

  // ─────────────────────────────── wrappers' entry points ───────────────────────────────
  /** Frozen → dynamic again (asleep unless wake). */
  thawBody(b: GBody, wake: boolean): void {
    if (b.__gf !== 1) return;
    b.__gf = 0;
    rawSetBodyType?.call(b, DYNAMIC, wake);
    const i = this.slotOf(b);
    if (i >= 0) {
      if (this.st[i] === S_FROZEN) this.stats.frozen--;
      this.st[i] = S_LIVE;
      this.seenAt[i] = this.simT; // a fresh 4 s before it may freeze again
      this.checkAt[i] = 0;
    }
    this.stats.thawed++;
  }

  /** An owner set the body type (prototype wrapper). */
  typeChanged(b: GBody, t: RAPIER.RigidBodyType): void {
    const i = this.slotOf(b);
    if (i < 0) {
      if (t === DYNAMIC) this.adopt(b, t);
      return;
    }
    if (this.st[i] === S_FROZEN) this.stats.frozen--;
    if (this.st[i] === S_FADING) return;
    this.st[i] = t === DYNAMIC ? S_LIVE : S_OTHER;
    this.seenAt[i] = this.simT;
  }

  // ─────────────────────────────── bookkeeping ───────────────────────────────
  private adopt(b: GBody, type: RAPIER.RigidBodyType | undefined): void {
    const h = b.handle;
    const i = handleIndex(h);
    if (i >= this.cap) this.grow(Math.max(i + 1, this.cap * 2));
    if (this.st[i] !== S_EMPTY) this.drop(i); // stale slot (removed behind our back)
    this.hnd[i] = h;
    this.st[i] = type === DYNAMIC ? S_LIVE : S_OTHER;
    this.fl[i] = 0;
    this.own[i] = this.ownerId(this.perf.owner || 'untracked');
    this.pri[i] = NaN;
    this.seenAt[i] = this.simT;
    this.checkAt[i] = 0;
    this.born[i] = ++this.serial;
    if (this.n >= this.list.length) {
      const l = new Int32Array(this.list.length * 2);
      l.set(this.list);
      this.list = l;
    }
    this.pos[i] = this.n;
    this.list[this.n++] = i;
  }

  private forget(b: GBody): void {
    const i = this.slotOf(b);
    if (i >= 0) this.drop(i);
    b.__gf = 0;
  }

  private drop(i: number): void {
    const p = this.pos[i];
    if (this.st[i] === S_FROZEN) this.stats.frozen--;
    this.st[i] = S_EMPTY;
    this.fl[i] = 0;
    this.opts.delete(i);
    if (p >= 0 && p < this.n) {
      const last = this.list[--this.n];
      this.list[p] = last;
      this.pos[last] = p;
    }
    this.pos[i] = -1;
  }

  private slotOf(b: RAPIER.RigidBody): number {
    const h = b.handle;
    const i = handleIndex(h);
    return i < this.cap && this.st[i] !== S_EMPTY && this.hnd[i] === h ? i : -1;
  }

  private ownerId(name: string): number {
    let id = this.ownerIds.get(name);
    if (id === undefined) {
      id = this.ownerNames.length;
      if (id >= 65535) return 0;
      this.ownerIds.set(name, id);
      this.ownerNames.push(name);
      if (id >= this.ownerCount.length) {
        const c = new Uint32Array(this.ownerCount.length * 2);
        c.set(this.ownerCount);
        this.ownerCount = c;
      }
    }
    return id;
  }

  private grow(n: number): void {
    const g = <T extends Float64Array | Float32Array | Uint8Array | Uint16Array | Int32Array>(a: T, make: (n: number) => T, fill?: number): T => {
      const b = make(n);
      b.set(a as never);
      if (fill !== undefined) b.fill(fill, a.length);
      return b;
    };
    this.hnd = g(this.hnd, (k) => new Float64Array(k));
    this.st = g(this.st, (k) => new Uint8Array(k));
    this.fl = g(this.fl, (k) => new Uint8Array(k));
    this.own = g(this.own, (k) => new Uint16Array(k));
    this.pri = g(this.pri, (k) => new Float32Array(k));
    this.seenAt = g(this.seenAt, (k) => new Float64Array(k));
    this.checkAt = g(this.checkAt, (k) => new Float64Array(k));
    this.born = g(this.born, (k) => new Float64Array(k));
    this.px = g(this.px, (k) => new Float32Array(k));
    this.py = g(this.py, (k) => new Float32Array(k));
    this.pz = g(this.pz, (k) => new Float32Array(k));
    this.pos = g(this.pos, (k) => new Int32Array(k), -1);
    this.cap = n;
  }

  private shift(dx: number, dz: number): void {
    for (let k = 0; k < this.n; k++) {
      const i = this.list[k];
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
    this.fx -= dx;
    this.fz -= dz;
  }

  private applySolver(): void {
    const w = this.world;
    if (!w) return;
    const it = Math.max(1, Math.round(this.quality.current.solverIterations || 4));
    if (it === this.solverIters) return;
    this.solverIters = it;
    try {
      w.numSolverIterations = it;
    } catch {
      /* older Rapier: integrationParameters */
    }
  }

  // ─────────────────────────────── per step ───────────────────────────────
  private readonly onStepTime = (ms: number): void => {
    this.ring[this.ringI] = ms;
    this.ringI = (this.ringI + 1) % this.ring.length;
    if (this.ringN < this.ring.length) this.ringN++;
    this.stats.stepMs = ms;
  };

  private readonly onStep = (dt: number): void => {
    this.simT += dt;
    if (this.fading.length) this.updateFades(dt);
    this.graveyardStore.sync();
    if (++this.stepN < Math.max(1, CONFIG.physics.budget.passSteps)) return;
    this.stepN = 0;
    const t0 = performance.now();
    try {
      this.pass();
    } catch (err) {
      console.warn('[physicsBudget] pass failed', err);
    }
    this.stats.passMs = performance.now() - t0;
  };

  private readonly visitActive = (h: number): void => {
    const i = handleIndex(h);
    if (i >= this.cap || this.st[i] === S_EMPTY || this.hnd[i] !== h) {
      // made before the hooks or behind our back: adopt it (no WASM calls here, Rapier is iterating)
      this.pendingAdopt = true;
      return;
    }
    this.seenAt[i] = this.simT;
    if (this.aN >= this.aIdx.length) {
      const a = new Int32Array(this.aIdx.length * 2);
      a.set(this.aIdx);
      this.aIdx = a;
      this.aScore = new Float32Array(this.aIdx.length);
    }
    this.aIdx[this.aN++] = i;
  };
  private pendingAdopt = false;
  private awakeRaw = 0;
  private readonly countRaw = (): void => {
    this.awakeRaw++;
  };

  private pass(): void {
    const w = this.world;
    if (!w) return;
    const B = CONFIG.physics.budget;
    const s = this.stats;
    const on = B.enabled !== false;
    s.cap = this.maxActiveBodies;
    s.maxBodies = this.maxBodies;
    this.applySolver();

    // 1 · the awake set
    this.aN = 0;
    this.pendingAdopt = false;
    w.islands.forEachActiveRigidBodyHandle(this.visitActive);
    if (this.pendingAdopt) this.adoptStrays(w);
    const nA = this.aN;
    const over = on ? nA - s.cap : 0;
    let ccd = 0;
    const ccdOn = B.ccdSpeed > 0;
    const ccd2 = B.ccdSpeed * B.ccdSpeed;
    const ccdOff2 = (B.ccdSpeed * 0.67) ** 2;
    for (let k = 0; k < nA; k++) {
      const i = this.aIdx[k];
      const b = this.st[i] === S_LIVE ? w.bodies.get(this.hnd[i]) : null;
      if (!b) {
        this.aScore[k] = Infinity;
        continue;
      }
      if (Number.isNaN(this.pri[i])) this.classify(i, b);
      let speed2 = 0;
      if (ccdOn || over > 0) {
        const v = b.linvel(_v);
        speed2 = v.x * v.x + v.y * v.y + v.z * v.z;
        if (ccdOn) {
          if ((this.fl[i] & F_CCD) !== 0) {
            if (speed2 < ccdOff2) {
              b.enableCcd(false);
              this.fl[i] &= ~F_CCD;
            } else ccd++;
          } else if (speed2 > ccd2 && !b.isCcdEnabled()) {
            b.enableCcd(true);
            this.fl[i] |= F_CCD;
            ccd++;
          }
        }
      }
      if (over > 0) {
        const p = b.translation(_v);
        const dx = p.x - this.fx, dy = p.y - this.fy, dz = p.z - this.fz;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const pr = this.pri[i];
        // the player (and whatever it sits in) is never put to sleep
        this.aScore[k] = pr === Infinity || (this.hasFocus && d < 8) ? Infinity : (Number.isNaN(pr) ? 3 : pr) * 1000 - d + Math.min(Math.sqrt(speed2), 30) * 10;
      }
    }
    s.ccd = ccd;

    // 2 · over the cap: the lowest scores go to sleep
    let slept = 0;
    if (over > 0) {
      const k = Math.min(over, nA);
      selectSmallest(this.aIdx, this.aScore, nA, k);
      for (let j = 0; j < k; j++) {
        if (this.aScore[j] === Infinity) continue;
        const b = w.bodies.get(this.hnd[this.aIdx[j]]);
        if (!b) continue;
        b.sleep();
        slept++;
      }
      s.slept += slept;
    }
    s.active = nA - slept;

    // 3 · freeze the settled, thaw what the player approaches, count
    const t = this.simT;
    const per = Math.max(1, B.perPass);
    let froze = 0;
    const near2 = B.nearKeep * B.nearKeep;
    const far2 = B.freezeFar * B.freezeFar;
    const look = Math.min(100, B.thawLookS * Math.sqrt(this.fvx * this.fvx + this.fvz * this.fvz));
    const sp = Math.sqrt(this.fvx * this.fvx + this.fvz * this.fvz) || 1;
    const lx = this.fx + (this.fvx / sp) * look, lz = this.fz + (this.fvz / sp) * look;
    const thaw2 = B.thawR * B.thawR;
    let thawed = 0;
    let total = 0, frozen = 0, asleep = 0;
    const oc = this.ownerCount;
    oc.fill(0, 0, this.ownerNames.length);
    for (let k = 0; k < this.n; k++) {
      const i = this.list[k];
      const state = this.st[i];
      if (state === S_LIVE) {
        total++;
        oc[this.own[i]]++;
        const quiet = t - this.seenAt[i];
        if (quiet <= 0) continue;
        asleep++;
        if (!on || froze >= per || quiet < 1 || t < this.checkAt[i] || (this.fl[i] & F_NOFREEZE) !== 0 || this.pri[i] === Infinity) continue;
        const b = w.bodies.get(this.hnd[i]) as GBody | null;
        if (!b) {
          oc[this.own[i]]--;
          this.drop(i);
          k--;
          total--;
          asleep--;
          continue;
        }
        const p = b.translation(_v);
        const dx = p.x - this.fx, dy = p.y - this.fy, dz = p.z - this.fz;
        const d2 = this.hasFocus ? dx * dx + dy * dy + dz * dz : Infinity;
        if (d2 < near2 || (quiet < B.freezeAfter && d2 < far2)) {
          this.checkAt[i] = t + (d2 < near2 ? 2 : 0.5);
          continue;
        }
        if (!b.isEnabled()) {
          this.checkAt[i] = t + 3; // pooled / parked by its owner: not ours to freeze
          continue;
        }
        if (Number.isNaN(this.pri[i])) this.classify(i, b);
        if (this.pri[i] === Infinity) continue;
        if (this.jointed(w, b)) {
          this.fl[i] |= F_NOFREEZE;
          continue;
        }
        const o = this.opts.get(i);
        if (o?.bury && o.mesh && o.onRemove) {
          // the graveyard: the visual becomes instanced static rubble, the body goes
          this.graveyardStore.bury(o.mesh, this.buryOpts(o, i));
          oc[this.own[i]]--;
          this.removeNow(i);
          k--;
          total--;
          asleep--;
          froze++;
          continue;
        }
        if (o?.onFreeze) {
          const r = o.onFreeze(b);
          if (r === false) {
            this.fl[i] |= F_NOFREEZE;
            continue;
          }
          if (r === true) {
            oc[this.own[i]]--;
            this.drop(i); // the owner made it static itself
            k--;
            total--;
            asleep--;
            continue;
          }
        }
        this.px[i] = p.x;
        this.py[i] = p.y;
        this.pz[i] = p.z;
        b.__gf = 1;
        rawSetBodyType?.call(b, FIXED, false);
        this.st[i] = S_FROZEN;
        froze++;
        asleep--;
        frozen++;
      } else if (state === S_FROZEN) {
        total++;
        oc[this.own[i]]++;
        if (this.hasFocus && thawed < per) {
          const ax = this.px[i] - this.fx, ay = this.py[i] - this.fy, az = this.pz[i] - this.fz;
          const bx = this.px[i] - lx, bz = this.pz[i] - lz;
          if (ax * ax + ay * ay + az * az < thaw2 || bx * bx + ay * ay + bz * bz < thaw2) {
            const b = w.bodies.get(this.hnd[i]) as GBody | null;
            if (!b) {
              oc[this.own[i]]--;
              this.drop(i);
              k--;
              total--;
              continue;
            }
            this.thawBody(b, false); // dynamic again, asleep: counted as asleep
            thawed++;
            asleep++;
            continue;
          }
        }
        frozen++;
      } else if (state === S_FADING) total++;
    }
    s.froze += froze;
    s.total = total;
    s.frozen = frozen;
    s.asleep = asleep;
    const by = s.byOwner;
    for (let o = 0; o < this.ownerNames.length; o++) {
      const name = this.ownerNames[o];
      if (oc[o] > 0 || by[name] !== undefined) by[name] = oc[o];
    }

    this.graveStats();

    // 4 · over maxBodies: the oldest removable bodies shrink out (or are buried)
    if (on && total - this.fading.length > s.maxBodies) this.removeOldest(total - this.fading.length - s.maxBodies);

    // 5 · death-spiral guard
    this.guard(B);
  }

  private adoptStrays(w: RAPIER.World): void {
    w.forEachActiveRigidBody((b) => {
      if (this.slotOf(b) < 0) {
        (b as GBody).__gf ??= 0;
        this.adopt(b as GBody, rawType(b));
      }
    });
  }

  /** Priority from the first collider's membership groups (player never touched). */
  private classify(i: number, b: RAPIER.RigidBody): void {
    if (b.numColliders() === 0) return; // colliders come later: next pass
    const m = b.collider(0).collisionGroups() >>> 16;
    this.pri[i] =
      m & G.PLAYER ? Infinity
      : m & G.PLANE ? 7
      : m & G.PARKED ? 6
      : m & G.NPC ? 5
      : m & G.PROP ? 2
      : m & G.DEBRIS ? 0
      : 3;
  }

  private jointHit = false;
  private readonly onJoint = (): void => {
    this.jointHit = true;
  };
  private jointed(w: RAPIER.World, b: RAPIER.RigidBody): boolean {
    this.jointHit = false;
    try {
      w.impulseJoints.forEachJointHandleAttachedToRigidBody(b.handle, this.onJoint);
      if (!this.jointHit) w.multibodyJoints.forEachJointHandleAttachedToRigidBody(b.handle, this.onJoint);
    } catch {
      return true;
    }
    return this.jointHit;
  }

  private guard(B: typeof CONFIG.physics.budget): void {
    const s = this.stats;
    const n = this.ringN;
    if (n < 10) return;
    const a = this.ringSorted;
    for (let k = 0; k < n; k++) a[k] = this.ring[k];
    const sub = n === a.length ? a : a.subarray(0, n);
    sub.sort();
    const p95 = sub[Math.min(n - 1, Math.floor(n * 0.95))];
    s.stepP95 = p95;
    const passS = Math.max(1, B.passSteps) * this.physics.dt;
    if (B.enabled === false) {
      this.guardOn = false;
    } else if (!this.guardOn) {
      if (p95 > B.guardHighMs) {
        this.guardOn = true;
        this.calmT = 0;
        this.perf.mark('physics guard on');
      }
    } else if (p95 < B.guardLowMs) {
      this.calmT += passS;
      if (this.calmT >= B.guardCalmS) {
        this.guardOn = false;
        this.perf.mark('physics guard off');
      }
    } else this.calmT = 0;
    const capSteps = this.guardOn ? Math.max(1, B.guardSubSteps) : 0;
    s.guardSubSteps = capSteps;
    this.engine.subStepCap = capSteps || 99;
  }

  // ─────────────────────────────── removal ───────────────────────────────
  private removeOldest(count: number): void {
    const near2 = CONFIG.physics.budget.nearKeep ** 2;
    const want = Math.min(count, CONFIG.physics.budget.perPass);
    for (let r = 0; r < want; r++) {
      let best = -1;
      let bestBorn = Infinity;
      for (const [i, o] of this.opts) {
        if (!o.onRemove || this.st[i] === S_FADING || this.st[i] === S_EMPTY) continue;
        const pr = this.pri[i];
        if (pr > 3 || this.born[i] >= bestBorn) continue;
        if (this.hasFocus && this.st[i] === S_FROZEN) {
          const dx = this.px[i] - this.fx, dz = this.pz[i] - this.fz;
          if (dx * dx + dz * dz < near2) continue;
        }
        best = i;
        bestBorn = this.born[i];
      }
      if (best < 0) return;
      this.startFade(best);
    }
  }

  private startFade(i: number): void {
    const o = this.opts.get(i);
    const mesh = o?.mesh ?? null;
    if (o?.bury && mesh) {
      this.graveyardStore.bury(mesh, this.buryOpts(o, i));
      this.removeNow(i);
      return;
    }
    if (this.st[i] === S_FROZEN) this.stats.frozen--;
    this.st[i] = S_FADING;
    this.fading.push({ i, h: this.hnd[i], t: 0, mesh, sx: mesh?.scale.x ?? 1, sy: mesh?.scale.y ?? 1, sz: mesh?.scale.z ?? 1 });
  }

  private updateFades(dt: number): void {
    const T = Math.max(0.01, CONFIG.physics.budget.fadeS);
    for (let k = this.fading.length - 1; k >= 0; k--) {
      const f = this.fading[k];
      if (this.st[f.i] !== S_FADING || this.hnd[f.i] !== f.h) {
        this.fading.splice(k, 1);
        continue;
      }
      f.t += dt;
      const s = Math.max(0.001, 1 - f.t / T);
      f.mesh?.scale.set(f.sx * s, f.sy * s, f.sz * s);
      if (f.t >= T) {
        this.finishFade(f);
        this.fading.splice(k, 1);
      }
    }
  }

  private finishFade(f: { i: number; h: number; mesh: THREE.Object3D | null; sx: number; sy: number; sz: number }): void {
    if (this.st[f.i] !== S_FADING || this.hnd[f.i] !== f.h) return;
    f.mesh?.scale.set(f.sx, f.sy, f.sz); // the owner may pool it
    this.removeNow(f.i);
  }

  private buryOpts(o: TrackOptions, i: number): BuryOptions {
    return typeof o.bury === 'object' ? { owner: o.bury.owner ?? this.ownerNames[this.own[i]], collider: o.bury.collider, dispose: o.bury.dispose } : { owner: this.ownerNames[this.own[i]] };
  }

  private graveStats(): void {
    const g = this.graveyardStore.stats;
    const s = this.stats;
    s.graves = g.graves;
    s.gravePieces = g.pieces;
    s.gravePools = g.pools;
    s.graveLifted = g.lifted;
  }

  /** onRemove, then the body goes (unless the owner removed it). */
  private removeNow(i: number): boolean {
    const w = this.world;
    if (!w) return false;
    const h = this.hnd[i];
    const o = this.opts.get(i);
    const b = w.bodies.get(h) as GBody | null;
    this.drop(i);
    if (!b) return false;
    b.__gf = 0;
    try {
      o?.onRemove?.(b);
    } catch (err) {
      console.warn('[physicsBudget] onRemove threw', err);
    }
    if (w.bodies.get(h)) this.physics.removeBody(b);
    this.stats.removed++;
    return true;
  }
}

function rawType(b: RAPIER.RigidBody): RAPIER.RigidBodyType {
  return (b as GBody).__gf === 1 ? FIXED : b.bodyType();
}

/**
 * Partial selection: after the call the k smallest scores (and their slots) are in [0, k) (Hoare quickselect,
 * in place, no allocation).
 */
function selectSmallest(idx: Int32Array, score: Float32Array, n: number, k: number): void {
  let lo = 0;
  let hi = n - 1;
  const target = k - 1;
  while (lo < hi) {
    const pivot = score[(lo + hi) >> 1];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (score[i] < pivot) i++;
      while (score[j] > pivot) j--;
      if (i <= j) {
        const ts = score[i];
        score[i] = score[j];
        score[j] = ts;
        const ti = idx[i];
        idx[i] = idx[j];
        idx[j] = ti;
        i++;
        j--;
      }
    }
    if (target <= j) hi = j;
    else if (target >= i) lo = i;
    else return;
  }
}
