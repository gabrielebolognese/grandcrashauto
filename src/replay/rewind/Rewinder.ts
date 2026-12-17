import * as THREE from 'three';
import { BodyInterpolator } from '../../core/Physics';
import { handleIndex } from '../../core/PhysicsBudget';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import type { RewindConfig } from '../../features/rewind/config';
import { BodyRing, B_P, B_Q, B_V, B_W, P_AGL, P_EXPL, P_GROUND, P_KIND, P_PITCH, P_POS, P_VEL, P_YAW, PL } from './BodyRing';
import { Echo } from './Echo';
import { RewindGrade } from './Grade';
import { Inhale } from './Inhale';
import { RewindSound } from './Sound';
import { REWIND_PLAYER_FLOATS } from './types';
import { UndoLog } from './Undo';

/**
 * T2-N05 · Rewind: the engine. Records (30 Hz game time) every awake dynamic body + the player + the fx clock into
 * BodyRing; while held: time held at 0 (`holdTimeScale('rewind', 0)`), the cursor walks back at 1× → 4× (or scrubs),
 * every recorded body is written straight into Rapier (meshes follow through the BodyInterpolator live hook), the fx
 * clock is set back (GPU particles run backwards: age = clock − birth), destruction crossed is undone (UndoLog),
 * bodies born after the cursor are hidden + disabled, your blown-up car is rebuilt at the moment it blew. Release =
 * branch: velocities at the cursor, the ring truncated (the future is gone, the echo plays it 3 s as gold ghosts),
 * time ramps 0.25 → 1. Cuts (teleport, Become, reset) are the edge of time.
 */

export interface RewindSettings {
  length: number;
  world: boolean;
  echo: boolean;
}

interface BudgetPeek {
  born?: Float64Array;
  hnd?: Float64Array;
  serial?: number;
}
interface FxPeek {
  u?: { uFxTime?: { value: number }; uCut?: { value: THREE.Vector2 } };
  fires?: { active: boolean; born: number; kill(): void }[];
  emitters?: { kind: number; born: number }[];
}
interface PlaneCut {
  tracks?: { cut?(): void };
}

export type ScrubMode = 'ramp' | 'parked' | 'stick';

const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const _p = { x: 0, y: 0, z: 0 };
const _q = { x: 0, y: 0, z: 0, w: 1 };
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _v3 = new THREE.Vector3();
const ZERO = { x: 0, y: 0, z: 0 };
const _t = { x: 0, y: 0, z: 0 };

export class Rewinder {
  readonly ring: BodyRing;
  readonly undo: UndoLog;
  readonly echo: Echo;
  readonly grade: RewindGrade;
  readonly sound: RewindSound;
  readonly inhale: Inhale;
  /** Seconds the ring was allocated for (phones: fewer). */
  readonly capSeconds: number;

  recT = 0;
  private acc = 0;
  /** Rewinding (time held, the cursor moves). */
  holding = false;
  /** Cursor (recording time). */
  cursor = 0;
  /** Current rewind speed (game s per real s; > 0 = backwards, < 0 = forwards, 0 = parked). */
  speed = 0;
  mode: ScrubMode = 'ramp';
  /** Pad stick / phone slide scrub value (-1..1, + = back). */
  stick = 0;
  /** Fixed rewind speed (`rewind hold speed S`; 0 = the ramp). */
  fixed = 0;
  private heldT = 0;
  private oldest = 0;
  private hint = 0;
  private edge = false;
  /** Command target: seconds back (null = follow the hold). */
  private goal: number | null = null;
  private goalBranch = false;
  branches = 0;
  lastBack = 0;
  // player / cuts
  private lastPlayable: Playable | null = null;
  private cutPending = true;
  private readonly prevFocus = new THREE.Vector3();
  private hasPrev = false;
  // bodies
  private readonly live = new Set<number>();
  private readonly erased = new Set<number>();
  private readonly born = new Map<number, number>();
  private readonly hidden = new Set<number>();
  private chassisAtStart = NaN;
  private liveT = -1; // game s left of the live hook after a release
  private resumeT = -1; // real s since release (time ramp)
  private sweepT = 0;
  // fx
  private fxNow = 0;
  private fxCursor = 0;
  private fxOn = false;
  // edge / events
  onEdge: (() => void) | null = null;
  onBranch: ((secondsBack: number) => void) | null = null;

  constructor(
    private readonly ctx: GameContext,
    private readonly cfg: RewindConfig,
    readonly settings: RewindSettings,
  ) {
    const phone = ctx.quality.level === 'low' || (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);
    this.capSeconds = phone ? cfg.phoneSeconds : cfg.maxSeconds;
    const frames = Math.ceil(this.capSeconds * cfg.hz) + 2;
    this.ring = new BodyRing(frames, phone ? cfg.phoneBodies : cfg.bodies);
    this.undo = new UndoLog(ctx, () => this.recT, () => !this.holding);
    this.echo = new Echo(ctx, cfg.echoGhosts, cfg.hz, cfg.echoS);
    this.grade = new RewindGrade(ctx);
    this.sound = new RewindSound(ctx);
    this.inhale = new Inhale(ctx);
    this.undo.onUndo = (p, r) => this.inhale.add(p, r);
  }

  init(): void {
    this.undo.init();
    this.echo.init();
    this.grade.init();
    const em = this.echo.material;
    this.inhale.init(em);
    if (em) warmMaterials(this.ctx, [{ material: em, instanced: true }, { material: em }]);
    const ev = this.ctx.events;
    ev.on('carReset', () => this.cut());
    ev.on('modeChanged', () => this.cut());
    ev.on('originShift', ({ delta }) => this.shift(delta.x, delta.z));
  }

  /** A discontinuity: the next sample starts a new stretch (the rewind never crosses it). */
  cut(): void {
    if (!this.holding) this.cutPending = true;
  }

  // ─────────────────────────────── recording ───────────────────────────────
  get stored(): number {
    const r = this.ring;
    if (r.count < 2) return 0;
    return Math.min(this.settings.length, r.last - this.oldestTime());
  }

  /** The oldest time the cursor may reach: the last cut, the buffer length. */
  oldestTime(): number {
    const r = this.ring;
    if (!r.count) return 0;
    let i = r.count - 1;
    while (i > 0 && !r.fcut[r.idx(i)]) i--;
    return Math.max(r.time(i), r.last - Math.min(this.settings.length, this.capSeconds));
  }

  record(dt: number): void {
    if (this.holding || !(dt > 0) || this.ctx.game.state !== 'driving') return;
    this.recT += dt;
    this.acc += dt;
    const step = 1 / this.cfg.hz;
    if (this.acc < step) return;
    this.acc = Math.min(this.acc - step, step);
    const { ctx } = this;
    const act = ctx.control.active;
    if (act !== this.lastPlayable) {
      this.lastPlayable = act;
      this.cutPending = true;
    }
    // player block
    const v = ctx.vehicle;
    const car = ctx.game.mode === 'car' && v.active && !!v.chassis;
    let kind = 0;
    if (car) {
      kind = 1;
      _h.position.copy(v.state.position);
      _h.velocity.copy(v.state.velocity);
    } else if (act) {
      kind = ctx.game.mode === 'plane' ? 3 : 2;
      try {
        act.handoff(_h);
      } catch {
        kind = 0;
      }
    }
    if (kind) {
      if (this.hasPrev && this.prevFocus.distanceToSquared(_h.position) > this.cfg.cutJump * this.cfg.cutJump) this.cutPending = true;
      this.prevFocus.copy(_h.position);
      this.hasPrev = true;
    }
    const bp = ctx.physicsBudget as unknown as BudgetPeek;
    const serial = typeof bp.serial === 'number' ? bp.serial : 0;
    const f = this.ring.record(ctx.physics.world, this.recT, ctx.fx.clock ?? 0, serial, this.cutPending, NaN);
    this.cutPending = false;
    const P = this.ring.pl;
    const q = f * PL;
    P[q + P_KIND] = kind;
    P[q + P_EXPL] = car && v.state.exploded ? 1 : 0;
    P[q + P_POS] = _h.position.x;
    P[q + P_POS + 1] = _h.position.y;
    P[q + P_POS + 2] = _h.position.z;
    P[q + P_VEL] = _h.velocity.x;
    P[q + P_VEL + 1] = _h.velocity.y;
    P[q + P_VEL + 2] = _h.velocity.z;
    P[q + P_YAW] = car ? yawOf(v.state.quaternion) : _h.yaw;
    P[q + P_PITCH] = car ? 0 : _h.pitch;
    P[q + P_AGL] = car ? 0 : _h.agl;
    P[q + P_GROUND] = car ? 1 : _h.grounded ? 1 : 0;
    // the playable's own exact state (IRewindable, optional)
    const X = this.ring.px;
    const xo = f * (REWIND_PLAYER_FLOATS + 1);
    X[xo] = 0;
    const rb = act?.rewindable;
    if (rb) {
      const n = Math.max(0, Math.min(REWIND_PLAYER_FLOATS, rb.rewindFloats | 0));
      try {
        rb.rewindWrite(X, xo + 1);
        X[xo] = n;
      } catch {
        X[xo] = 0;
      }
    }
  }

  /** The active playable's IRewindable reads frame i (false = none / no data). */
  private ownerRead(i: number, final: boolean): boolean {
    const act = this.ctx.control.active;
    const rb = act?.rewindable;
    if (!rb || act !== this.lastPlayable) return false;
    const xo = this.ring.pxAt(i);
    if (!(this.ring.px[xo] > 0)) return false;
    try {
      rb.rewindRead(this.ring.px, xo + 1, final);
      return true;
    } catch {
      return false;
    }
  }

  // ─────────────────────────────── start / scrub ───────────────────────────────
  /** Why the rewind can't start now ('' = it can). */
  blocked(): string {
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return 'not driving';
    if (ctx.replay.active) return 'a replay is playing';
    const tl = ctx.features.timeloops as { recording?: boolean; runner?: { phase?: string } } | undefined;
    if (tl?.recording || (tl?.runner?.phase && tl.runner.phase !== 'idle' && tl.runner.phase !== 'run')) return 'a time-loop take is recording';
    if (this.stored < this.cfg.minStored) return 'nothing to rewind yet';
    return '';
  }

  start(goal: number | null = null, branchAtGoal = false): string {
    if (this.holding) {
      this.goal = goal;
      this.goalBranch = branchAtGoal;
      if (goal !== null) this.mode = 'ramp';
      return '';
    }
    const why = this.blocked();
    if (why) return why;
    const { ctx } = this;
    this.holding = true;
    this.oldest = this.oldestTime();
    this.cursor = this.ring.last;
    this.hint = this.ring.count - 1;
    this.heldT = 0;
    this.speed = 0;
    this.stick = 0;
    this.mode = 'ramp';
    this.edge = false;
    this.goal = goal;
    this.goalBranch = branchAtGoal;
    this.resumeT = -1;
    this.liveT = -1;
    this.live.clear();
    BodyInterpolator.live = this.live;
    ctx.game.holdTimeScale('rewind', 0);
    ctx.game.blockInput('rewind', true);
    this.fxNow = ctx.fx.clock ?? 0;
    this.fxCursor = this.fxNow;
    this.fxOn = !!ctx.fx.replayClock && this.settings.world;
    this.chassisAtStart = ctx.game.mode === 'car' && ctx.vehicle.chassis ? ctx.vehicle.chassis.handle : NaN;
    if (this.settings.world) this.collectBorn();
    this.echo.stop();
    this.sound.start();
    return '';
  }

  /** Bodies in the ring created after the oldest reachable frame (physics-budget creation serial, duck-typed). */
  private collectBorn(): void {
    this.born.clear();
    this.hidden.clear();
    const bp = this.ctx.physicsBudget as unknown as BudgetPeek;
    const born = bp.born, hnd = bp.hnd;
    if (!born || !hnd) return;
    const r = this.ring;
    const i0 = r.frameAt(this.oldest);
    const ser0 = r.fser[r.idx(i0)];
    const D = r.data;
    for (let i = i0; i < r.count; i++) {
      for (let s = 0; s < r.slots; s++) {
        const h = D[r.at(i, s)];
        if (h !== h || this.born.has(h)) continue;
        const k = handleIndex(h);
        if (k >= hnd.length || hnd[k] !== h) continue;
        if (born[k] > ser0) this.born.set(h, born[k]);
      }
    }
  }

  /** Per frame while held (rdt = real s). */
  update(rdt: number): void {
    const cfg = this.cfg;
    if (this.resumeT >= 0) this.resume(rdt);
    if (this.liveT >= 0) {
      this.liveT -= this.ctx.engine.timeScale * rdt;
      if (this.liveT < 0 && !this.holding) BodyInterpolator.live = null;
    }
    this.inhale.update(rdt);
    this.sweepT -= rdt;
    if (this.sweepT < 0) this.sweep();
    if (!this.holding) {
      this.grade.update(rdt, false, 0);
      return;
    }
    if (this.ctx.game.state !== 'driving') {
      this.stop(true);
      return;
    }
    this.heldT += rdt;
    const last = this.ring.last;
    let v: number;
    if (this.goal !== null) {
      const target = Math.max(this.oldest, last - this.goal);
      const d = this.cursor - target;
      const sp = Math.min(cfg.maxSpeed, 1 + this.heldT * 2.5);
      if (Math.abs(d) <= sp * rdt + 1e-4) {
        v = d / Math.max(1e-4, rdt);
        if (this.goalBranch) {
          this.scrubTo(target);
          this.stop(true);
          return;
        }
      } else v = Math.sign(d) * sp;
    } else if (this.fixed > 0 && this.mode === 'ramp') v = this.fixed;
    else if (this.mode === 'stick') v = this.stick * cfg.stickSpeed * (Math.abs(this.stick) > 0.95 ? 2 : 1);
    else if (this.mode === 'parked') v = 0;
    else {
      const k = Math.min(1, Math.max(0, (this.heldT - cfg.rampDelay) / cfg.rampS));
      v = 1 + (cfg.maxSpeed - 1) * k * k * (3 - 2 * k);
    }
    this.speed = v;
    this.scrubTo(this.cursor - v * rdt);
    this.sound.update(this.cursor <= this.oldest + 1e-3 && v > 0 ? 0 : v);
    this.grade.update(rdt, true, Math.abs(v));
  }

  /** Fine scrub by `ds` seconds (+ = back): freezes the ramp. */
  nudge(ds: number): void {
    if (!this.holding) return;
    this.mode = 'parked';
    this.goal = null;
    this.scrubTo(this.cursor - ds);
  }

  /** Jump to the oldest moment of the buffer. */
  toOldest(): void {
    if (!this.holding) return;
    this.mode = 'parked';
    this.goal = null;
    this.scrubTo(this.oldest);
  }

  /** Move the cursor (clamped) and pose the world there. */
  scrubTo(t: number): void {
    const last = this.ring.last;
    const nt = Math.min(last, Math.max(this.oldest, t));
    if (nt <= this.oldest + 1e-4 && this.cursor > this.oldest + 1e-4) {
      if (!this.edge) {
        this.edge = true;
        this.sound.tick();
        this.onEdge?.();
      }
    } else if (nt > this.oldest + 0.05) this.edge = false;
    const prev = this.cursor;
    this.cursor = nt;
    this.pose(prev, nt);
  }

  // ─────────────────────────────── posing ───────────────────────────────
  private pose(prevT: number, t: number): void {
    const { ctx } = this;
    const r = this.ring;
    const D = r.data;
    const S = r.slots;
    const world = ctx.physics.world;
    const only = !this.settings.world;
    const chassis = ctx.game.mode === 'car' && ctx.vehicle.chassis ? ctx.vehicle.chassis.handle : NaN;
    const fNew = r.frameAt(t, this.hint);
    const fOld = r.frameAt(prevT, this.hint);
    this.hint = fNew;
    // frames jumped over: a body's first (going back) / last (going forward) pose of its run
    if (fOld > fNew) {
      for (let f = fNew + 1; f <= fOld; f++) {
        for (let s = 0; s < S; s++) {
          const o = r.at(f, s);
          const h = D[o];
          if (h !== h || (only && h !== chassis)) continue;
          if (D[r.at(f - 1, s)] === h) continue;
          this.write(world, h, o, -1, 0, false);
        }
      }
    } else if (fNew > fOld) {
      for (let f = fOld; f < fNew; f++) {
        for (let s = 0; s < S; s++) {
          const o = r.at(f, s);
          const h = D[o];
          if (h !== h || (only && h !== chassis)) continue;
          if (D[r.at(f + 1, s)] === h) continue;
          this.write(world, h, o, -1, 0, false);
        }
      }
    }
    // the cursor frame, interpolated toward the next one
    const fNext = Math.min(r.count - 1, fNew + 1);
    const ta = r.time(fNew), tb = r.time(fNext);
    const u = tb > ta ? Math.min(1, Math.max(0, (t - ta) / (tb - ta))) : 0;
    for (let s = 0; s < S; s++) {
      const o = r.at(fNew, s);
      const h = D[o];
      if (h !== h || (only && h !== chassis)) continue;
      const ob = r.at(fNext, s);
      this.write(world, h, o, D[ob] === h ? ob : -1, u, false);
    }
    // the player: its owner's exact state (IRewindable), else the car fallback: blown up after the cursor → rebuilt
    // at the cursor (the wreck un-explodes)
    const P = r.pl;
    const pq = r.plAt(fNew);
    const owned = this.ownerRead(fNew, false);
    if (!owned && P[pq + P_KIND] === 1 && P[pq + P_EXPL] === 0 && ctx.game.mode === 'car' && ctx.vehicle.active && ctx.vehicle.state.exploded) {
      try {
        _v3.set(P[pq + P_POS], P[pq + P_POS + 1], P[pq + P_POS + 2]);
        ctx.vehicle.reset({ position: _v3, yaw: P[pq + P_YAW] });
        const b = ctx.vehicle.chassis;
        if (b && b.handle !== chassis && chassis === chassis) r.rehandle(chassis, b.handle);
        this.grade.pulse(0.35);
        this.sound.reverseBoom(20);
      } catch {
        /* the vehicle refused: it stays a wreck */
      }
    }
    if (only) return;
    // born after the cursor: hidden + disabled (back again when the cursor passes their birth forward)
    if (this.born.size) {
      this.dissolves = 0;
      this.serNow = r.fser[r.idx(fNew)];
      this.born.forEach(this.bornVisit);
    }
    // destruction crossed
    this.undo.cross(t);
    this.undo.step(this.cfg.undoPerFrame, this.cfg.undoMargin);
    if (this.undo.crossedBlast > 0) {
      this.sound.reverseBoom(this.undo.crossedBlast);
      this.grade.pulse(Math.min(0.5, 0.15 + this.undo.crossedBlast / 60));
      this.undo.crossedBlast = 0;
    }
    // fx clock
    if (this.fxOn) {
      const fa = r.ffx[r.idx(fNew)], fb = r.ffx[r.idx(fNext)];
      this.fxCursor = fa + (fb - fa) * u;
      ctx.fx.replayClock?.(this.fxCursor);
      ctx.fx.rewindClock?.(this.fxCursor); // T8 hook (ASK-T2): fx holds uFxTime at the cursor itself
    }
  }

  private serNow = 0;
  private dissolves = 0;
  private readonly bornVisit = (ser: number, h: number): void => {
    const hide = ser > this.serNow;
    if (hide === this.hidden.has(h)) return;
    const b = this.ctx.physics.world.getRigidBody(h);
    if (!b) {
      this.hidden.delete(h);
      return;
    }
    if (hide) {
      this.hidden.add(h);
      this.erased.add(h);
      // a gold dissolve where it vanishes (a few per frame: an explosion's debris is born at once)
      if (this.dissolves < 3) {
        this.dissolves++;
        const t = b.translation(_t);
        _v3.set(t.x, t.y, t.z);
        this.inhale.add(_v3, 2.5);
      }
      b.setEnabled(false);
    } else {
      this.hidden.delete(h);
      this.erased.delete(h);
      b.setEnabled(true);
    }
    BodyInterpolator.erased = this.erased.size ? this.erased : null;
  };

  /** Write ring slot `o` (lerped toward `ob` by u) into body h; vel = also its velocities (and wake it). */
  private write(world: GameContext['physics']['world'], h: number, o: number, ob: number, u: number, vel: boolean): void {
    if (this.hidden.has(h)) return;
    const b = world.getRigidBody(h);
    if (!b) return;
    const D = this.ring.data;
    if (ob >= 0 && u > 0) {
      _p.x = D[o + B_P] + (D[ob + B_P] - D[o + B_P]) * u;
      _p.y = D[o + B_P + 1] + (D[ob + B_P + 1] - D[o + B_P + 1]) * u;
      _p.z = D[o + B_P + 2] + (D[ob + B_P + 2] - D[o + B_P + 2]) * u;
      _qa.set(D[o + B_Q], D[o + B_Q + 1], D[o + B_Q + 2], D[o + B_Q + 3]);
      _qb.set(D[ob + B_Q], D[ob + B_Q + 1], D[ob + B_Q + 2], D[ob + B_Q + 3]);
      _qa.slerp(_qb, u);
      _q.x = _qa.x;
      _q.y = _qa.y;
      _q.z = _qa.z;
      _q.w = _qa.w;
    } else {
      _p.x = D[o + B_P];
      _p.y = D[o + B_P + 1];
      _p.z = D[o + B_P + 2];
      _q.x = D[o + B_Q];
      _q.y = D[o + B_Q + 1];
      _q.z = D[o + B_Q + 2];
      _q.w = D[o + B_Q + 3];
    }
    if (!Number.isFinite(_p.x + _p.y + _p.z + _q.w)) return;
    b.setTranslation(_p, vel);
    b.setRotation(_q, vel);
    this.live.add(h);
    if (!vel) return;
    const k = ob >= 0 ? u : 0;
    const ob2 = ob >= 0 ? ob : o;
    _p.x = D[o + B_V] + (D[ob2 + B_V] - D[o + B_V]) * k;
    _p.y = D[o + B_V + 1] + (D[ob2 + B_V + 1] - D[o + B_V + 1]) * k;
    _p.z = D[o + B_V + 2] + (D[ob2 + B_V + 2] - D[o + B_V + 2]) * k;
    b.setLinvel(_p, true);
    _p.x = D[o + B_W] + (D[ob2 + B_W] - D[o + B_W]) * k;
    _p.y = D[o + B_W + 1] + (D[ob2 + B_W + 1] - D[o + B_W + 1]) * k;
    _p.z = D[o + B_W + 2] + (D[ob2 + B_W + 2] - D[o + B_W + 2]) * k;
    b.setAngvel(_p, true);
  }

  // ─────────────────────────────── release ───────────────────────────────
  /** Let go. branch = the world resumes from the cursor (the future is gone); false = back to the present. */
  stop(branch = true): void {
    if (!this.holding) return;
    const { ctx } = this;
    const r = this.ring;
    if (!branch) this.scrubTo(r.last);
    const t = this.cursor;
    const back = Math.max(0, r.last - t);
    const i = r.frameAt(t, this.hint);
    const fNext = Math.min(r.count - 1, i + 1);
    const ta = r.time(i), tb = r.time(fNext);
    const u = tb > ta ? Math.min(1, Math.max(0, (t - ta) / (tb - ta))) : 0;
    const world = ctx.physics.world;
    const D = r.data;
    const only = !this.settings.world;
    const chassis = ctx.game.mode === 'car' && ctx.vehicle.chassis ? ctx.vehicle.chassis.handle : NaN;
    // velocities at the cursor (bodies posed but asleep at the cursor: still)
    this.resting.clear();
    this.live.forEach(this.addResting);
    for (let s = 0; s < r.slots; s++) {
      const o = r.at(i, s);
      const h = D[o];
      if (h !== h || (only && h !== chassis)) continue;
      const ob = r.at(fNext, s);
      this.write(world, h, o, D[ob] === h ? ob : -1, u, true);
      this.resting.delete(h);
    }
    this.resting.forEach(this.still);
    this.resting.clear();
    // other playables (foot, hero, ships…): put back where they were
    const P = r.pl;
    const pq = r.plAt(i);
    const kind = P[pq + P_KIND];
    const owned = this.ownerRead(i, true);
    if (!owned && branch && kind === 2 && ctx.control.active === this.lastPlayable) {
      _h.position.set(P[pq + P_POS], P[pq + P_POS + 1], P[pq + P_POS + 2]);
      _h.velocity.set(P[pq + P_VEL], P[pq + P_VEL + 1], P[pq + P_VEL + 2]);
      _h.yaw = P[pq + P_YAW];
      _h.pitch = P[pq + P_PITCH];
      _h.agl = P[pq + P_AGL];
      _h.grounded = P[pq + P_GROUND] > 0;
      try {
        ctx.control.active.place(_h);
      } catch {
        /* its own pose stays */
      }
    }
    if (branch && back > 0.05) {
      if (this.settings.echo && !only) {
        const obj = ctx.game.mode === 'car' ? ctx.vehicle.object : null;
        this.echo.capture(r, i, t, chassis === chassis ? chassis : NaN, obj, this.cfg.echoS);
      }
      this.undo.flush(this.cfg.undoMargin);
      this.undo.truncate(t);
      this.killFutureFx();
      r.truncate(i);
      this.recT = t;
      this.acc = 0;
      // what stays hidden is gone for good (disabled, drawn below the world until its owner frees / re-enables it)
      this.hidden.clear();
      this.born.clear();
      (ctx.replay as unknown as PlaneCut).tracks?.cut?.(); // F12: the undone future never plays in a replay
      this.branches++;
      this.lastBack = back;
      ctx.events.emit('rewind.branch', { secondsBack: back });
      this.sound.branch();
      this.onBranch?.(back);
    } else {
      // back to the present: everything born comes back
      this.hidden.forEach(this.unhide);
      this.hidden.clear();
      this.born.clear();
      this.undo.reset();
      this.sound.stop();
    }
    if (this.fxOn) ctx.fx.replayClock?.(null);
    if (this.fxOn) ctx.fx.rewindClock?.(null); // T8 hook (ASK-T2): particles back on the live fx clock
    if (branch && back > 0.05 && this.fxOn) {
      const u2 = (ctx.fx as unknown as FxPeek).u?.uCut?.value;
      if (u2) u2.set(this.fxCursor, this.fxNow + 0.001);
    }
    this.fxOn = false;
    this.holding = false;
    this.speed = 0;
    this.goal = null;
    this.fixed = 0;
    this.sound.stop();
    ctx.game.blockInput('rewind', false);
    this.resumeT = 0;
    this.liveT = 0.2;
    ctx.game.holdTimeScale('rewind', this.cfg.resumeFrom);
    ctx.events.emit('rewind.stop', { branch, secondsBack: back });
  }

  private readonly resting = new Set<number>();
  private readonly addResting = (h: number): void => {
    this.resting.add(h);
  };
  private readonly still = (h: number): void => {
    const b = this.ctx.physics.world.getRigidBody(h);
    if (!b || this.hidden.has(h)) return;
    b.setLinvel(ZERO, false);
    b.setAngvel(ZERO, false);
  };
  private readonly unhide = (h: number): void => {
    this.erased.delete(h);
    this.ctx.physics.world.getRigidBody(h)?.setEnabled(true);
  };

  /** Fires / burning slicks / particles started in the undone future go. */
  private killFutureFx(): void {
    const fx = this.ctx.fx as unknown as FxPeek;
    const c = this.fxCursor;
    try {
      // T8 hook (ASK-T2): the official fx API (fires, emitters, F01 cook-offs + heat haze, uCut) when present
      if (this.ctx.fx.dropAfter) return this.ctx.fx.dropAfter(c);
      if (fx.fires) for (const f of fx.fires) if (f.active && f.born > c) f.kill();
      if (fx.emitters) for (const e of fx.emitters) if (e.kind !== 0 && e.born > c) e.kind = 0;
    } catch {
      /* fx internals changed: the fires burn on */
    }
  }

  private resume(rdt: number): void {
    this.resumeT += rdt;
    const k = Math.min(1, this.resumeT / Math.max(0.01, this.cfg.resumeS));
    if (k >= 1) {
      this.resumeT = -1;
      this.ctx.game.holdTimeScale('rewind', null);
      return;
    }
    this.ctx.game.holdTimeScale('rewind', this.cfg.resumeFrom + (1 - this.cfg.resumeFrom) * k);
  }

  /** 1 Hz: erased bodies freed or re-enabled by their owner stop being drawn below the world. */
  private sweep(): void {
    this.sweepT = 1;
    if (!this.erased.size || this.holding) return;
    this.erased.forEach(this.sweepOne);
    BodyInterpolator.erased = this.erased.size ? this.erased : null;
  }
  private readonly sweepOne = (h: number): void => {
    const b = this.ctx.physics.world.getRigidBody(h);
    if (!b || b.isEnabled()) this.erased.delete(h);
  };

  /** uiUpdate (after fx.update): the particles' clock follows the cursor. */
  lateUpdate(): void {
    if (!this.holding || !this.fxOn) return;
    const u = (this.ctx.fx as unknown as FxPeek).u?.uFxTime;
    if (u) u.value = this.fxCursor;
  }

  shift(dx: number, dz: number): void {
    this.ring.shift(dx, dz);
    this.undo.shift(dx, dz);
    this.echo.shift(dx, dz);
    this.inhale.shift(dx, dz);
    this.prevFocus.x -= dx;
    this.prevFocus.z -= dz;
  }

  /** Echo per frame (game dt). */
  updateEcho(dt: number): void {
    this.echo.update(dt);
  }

  clear(): void {
    if (this.holding) this.stop(false);
    this.ring.clear();
    this.undo.clear();
    this.cutPending = true;
  }

  dispose(): void {
    if (this.holding) this.stop(false);
    this.ctx.game.holdTimeScale('rewind', null);
    BodyInterpolator.live = null;
    this.erased.forEach(this.unhide);
    this.erased.clear();
    BodyInterpolator.erased = null;
    this.undo.dispose();
    this.echo.dispose();
    this.inhale.dispose();
    this.grade.dispose();
    this.sound.dispose();
  }

  get bodies(): number {
    return this.ring.bodies;
  }
  /** Seconds back from the newest sample while rewinding. */
  get back(): number {
    return this.holding ? Math.max(0, this.ring.last - this.cursor) : 0;
  }
  get atEdge(): boolean {
    return this.edge;
  }
  get chassisStart(): number {
    return this.chassisAtStart;
  }
}

function yawOf(q: THREE.Quaternion): number {
  // forward = +Z rotated: yaw = atan2(fx, fz)
  const fx = 2 * (q.x * q.z + q.w * q.y);
  const fz = 1 - 2 * (q.x * q.x + q.y * q.y);
  return Math.atan2(fx, fz);
}

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N05: a rewind ended. branch = the world resumed from the cursor `secondsBack` s ago (false = back to now). */
    'rewind.stop': { branch: boolean; secondsBack: number };
    /** T2-N05: the world branched `secondsBack` s into the past (the future after it is gone). */
    'rewind.branch': { secondsBack: number };
  }
}
