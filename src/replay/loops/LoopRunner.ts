import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import { isMobileDevice } from '../../core/Quality';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import { LOOPS } from '../../features/timeloops/config';
import { Knock } from './Knock';
import { CarSelf, PlaneSelf, makeSelf, type PastSelf } from './PastSelf';
import { TakeRecorder, kindNow } from './TakeRecorder';
import { F_PROBE, TAKE_COLORS, type Take } from './TakeTrack';
import { Halos, Ribbon } from './Visuals';

/**
 * T2-N03 · the loop state machine: IDLE → REWIND (0.5 s smear, the world snaps back) → COUNTDOWN (3-2-1, game time
 * held at 0, every past self frozen at its start pose) → RUN (all past selves on rails from GO, recording the new
 * take when there is one) → IDLE once every track ran out. Past selves step in fixedUpdate at the loop's game time,
 * the recorder samples in postStep, so slow-mo / bullet time / the map's 10 % keep everything in sync.
 */

export type LoopPhase = 'idle' | 'rewind' | 'countdown' | 'run';

export interface LoopSettings {
  keep: boolean;
  world: boolean;
  paradox: boolean;
  length: number;
}

/** UI / sound hooks (View.ts, Sound.ts). */
export interface LoopView {
  rewind(on: boolean): void;
  count(n: number): void;
  go(recording: boolean): void;
  knock(s: PastSelf, near: boolean): void;
  paradox(): void;
  ended(take: Take | null, why: string): void;
  toast(text: string): void;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N03: a past self was knocked off its recorded path (take number 1..8, why: contact / hit / blocked / crash / explode / shot). */
    'timeloops.knock': { take: number; why: string; position: THREE.Vector3 };
  }
}

const CONTACT_WHY = new Set(['contact', 'hit', 'blocked', 'shot']);

export class LoopRunner {
  readonly takes: Take[] = [];
  selves: PastSelf[] = [];
  private leftovers: PastSelf[] = [];
  phase: LoopPhase = 'idle';
  /** Loop game time since GO. */
  t = 0;
  /** Real seconds in the current phase. */
  private phaseT = 0;
  private countN = -1;
  /** This loop records a new take (else: a playback / watch). */
  recordNext = false;
  watch = false;
  readonly rec: TakeRecorder;
  private readonly knock: Knock;
  readonly ribbon: Ribbon;
  readonly halos: Halos;
  private slowUntil = 0;
  private slowDone = false;
  private paradoxUntil = 0;
  private paradoxDone = false;
  private doneT = 0;
  private cutT = 0;
  private cutI = 0;
  private bodies = new Set<number>();
  private readonly offs: (() => void)[] = [];
  /** Stats for the agent state. */
  readonly stats = { loops: 0, takes: 0, knocks: 0, paradoxes: 0 };
  view: LoopView | null = null;

  constructor(
    private readonly ctx: GameContext,
    readonly settings: LoopSettings,
  ) {
    this.rec = new TakeRecorder(ctx);
    this.knock = new Knock(ctx);
    this.ribbon = new Ribbon(8);
    this.halos = new Halos(8);
  }

  init(): void {
    const ctx = this.ctx;
    ctx.engine.scene.add(this.ribbon.mesh, this.halos.mesh);
    warmMaterials(ctx, [
      { material: this.ribbon.warmMaterial, geometry: this.ribbon.mesh.geometry },
      { material: this.halos.warmMaterial, instanced: 'color' },
    ]);
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.ribbon.shift(e.delta.x, e.delta.z)),
      ev.on('contact', (e) => this.onContact(e.h1, e.h2, e.force)),
      ev.on('damage.hit', (e) => this.onHit(e.input.position, e.input.radius, e.input.impulse, e.input.source)),
      ev.on('physicsBudget.cleanup', () => this.dropLeftovers()),
    );
  }

  get maxTakes(): number {
    return isMobileDevice() ? LOOPS.maxTakesPhone : LOOPS.maxTakes;
  }

  get recording(): boolean {
    return this.rec.recording;
  }

  get looping(): boolean {
    return this.phase !== 'idle';
  }

  // ─────────────────────────────── commands ───────────────────────────────
  /** Comma: start a take (rewind + countdown + record); while recording = end it. */
  startTake(): string {
    if (this.recording) return this.endTake();
    if (this.phase === 'rewind' || this.phase === 'countdown') return 'error: the countdown is running';
    if (this.takes.length >= this.maxTakes) return `error: ${this.maxTakes} takes is the limit: delete one (loops remove N) or clear them (loops clear)`;
    if (this.ctx.game.state !== 'driving') return 'error: not while the game is paused / in a menu';
    if (!kindNow(this.ctx)) return 'error: time loops record cars, trucks, planes / jets, the hero and on foot';
    this.begin(true, false);
    return `take ${this.takes.length + 1}: 3-2-1… (${this.playing().length} past self${this.playing().length === 1 ? '' : 'ves'})`;
  }

  /** End the take being recorded (kept). */
  endTake(why = ''): string {
    if (!this.recording) return this.phase === 'countdown' ? this.cancelCountdown() : 'error: no take is recording';
    const take = this.rec.stop();
    if (!take) {
      this.view?.ended(null, 'too short');
      return 'take too short: not kept';
    }
    this.takes.push(take);
    this.stats.takes++;
    this.view?.ended(take, why);
    return `take ${this.takes.length} kept: ${take.look.name}, ${take.seconds.toFixed(1)} s${why ? ` (${why})` : ''}. Hold , (or loops go) to loop`;
  }

  /** Rewind and play every take again (watch = you spectate, the director cuts between them). */
  loop(watch: boolean): string {
    if (this.recording) this.endTake();
    if (!this.takes.length) return 'error: no takes yet: loops take, drive, loops end';
    if (this.phase === 'rewind' || this.phase === 'countdown') return 'error: the countdown is running';
    this.begin(false, watch);
    return `loop: ${this.playing().length} take${this.playing().length === 1 ? '' : 's'}${watch ? ' (watching: the director cuts between them)' : ''}`;
  }

  clear(): string {
    if (this.recording) this.rec.stop();
    this.stopLoop(true);
    this.dropLeftovers();
    const n = this.takes.length;
    this.takes.length = 0;
    return `cleared ${n} take${n === 1 ? '' : 's'}`;
  }

  remove(i: number): string {
    const tk = this.takes[i];
    if (!tk) return `error: no take ${i + 1}`;
    const s = this.selves.find((x) => x.take === tk);
    if (s) {
      s.dispose(false);
      this.selves.splice(this.selves.indexOf(s), 1);
    }
    this.takes.splice(i, 1);
    return `take ${i + 1} deleted`;
  }

  mute(i: number, on?: boolean): string {
    const tk = this.takes[i];
    if (!tk) return `error: no take ${i + 1}`;
    tk.muted = on ?? !tk.muted;
    return `take ${i + 1} ${tk.muted ? 'muted' : 'plays'}`;
  }

  solo(i: number): string {
    const tk = this.takes[i];
    if (!tk) return `error: no take ${i + 1}`;
    const on = !tk.solo;
    for (const x of this.takes) x.solo = false;
    tk.solo = on;
    return on ? `solo take ${i + 1}` : 'solo off';
  }

  /** Takes that play in the next loop (solo / mute, the phone cap). */
  playing(): Take[] {
    const solo = this.takes.find((x) => x.solo);
    const list = solo ? [solo] : this.takes.filter((x) => !x.muted);
    return list.slice(-this.maxTakes);
  }

  private cancelCountdown(): string {
    this.ctx.game.holdTimeScale('timeloops', null);
    this.recordNext = false;
    this.stopLoop(false);
    return 'countdown cancelled';
  }

  // ─────────────────────────────── loop start ───────────────────────────────
  private begin(record: boolean, watch: boolean): void {
    const ctx = this.ctx;
    this.stopLoop(this.settings.world);
    this.recordNext = record;
    this.watch = watch;
    this.slowDone = false;
    this.paradoxDone = false;
    this.stats.loops++;
    // the world snaps back
    if (this.settings.world) {
      try {
        ctx.damage?.restoreAll();
      } catch (err) {
        reportError('[timeloops] restoreAll', err);
      }
      try {
        ctx.physicsBudget?.cleanup(undefined, ctx.events);
      } catch (err) {
        reportError('[timeloops] cleanup', err);
      }
    }
    // your own wreck: a fresh one first (the reset fades; the countdown waits behind it)
    if (record && ctx.control.active?.crashed) ctx.game.requestReset();
    else if (record && !this.settings.keep && this.takes.length) this.placeBeside(this.takes[0]);
    // past selves, frozen at their start poses
    const list = this.playing();
    this.bodies.clear();
    let slot = 0;
    for (const tk of list) {
      const s = makeSelf(ctx, tk);
      let ok = false;
      try {
        ok = s.spawn();
      } catch (err) {
        reportError('[timeloops] spawn', err);
      }
      if (!ok) continue;
      tk.knocked = '';
      this.selves.push(s);
      const b = s.body();
      if (b) this.bodies.add(b.handle);
      this.ribbon.start(slot++, s.pos.x, s.pos.y, s.pos.z, TAKE_COLORS[tk.colorIdx % TAKE_COLORS.length]);
      ctx.events.emit('perf.prewarm', { key: tk.kind === 'car' ? `spawned:fleet.${tk.look.defId ?? 'sedan'}` : `became:${tk.playable}` });
    }
    this.t = 0;
    this.phase = 'rewind';
    this.phaseT = 0;
    this.countN = -1;
    ctx.game.holdTimeScale('timeloops', 0);
    this.view?.rewind(true);
  }

  /** "Keep my spot" off: you start beside the first take's start pose. */
  private placeBeside(tk: Take): void {
    const ctx = this.ctx;
    try {
      const o = ctx.origin.offset;
      tk.sample(0, o.x, o.z, _p, _q, _v, null);
      const yaw = Math.atan2(2 * (_q.w * _q.y + _q.x * _q.z), 1 - 2 * (_q.y * _q.y + _q.x * _q.x));
      const side = tk.half.x * 2 + 2.5;
      ctx.control.handoff(_h);
      _h.position.set(_p.x - Math.cos(yaw) * side, _p.y, _p.z + Math.sin(yaw) * side);
      _h.velocity.set(0, 0, 0);
      _h.yaw = yaw;
      _h.pitch = 0;
      _h.grounded = tk.kind !== 'plane';
      ctx.control.place(_h);
    } catch (err) {
      reportError('[timeloops] place beside take 1', err);
    }
  }

  /** End the running loop: selves go (world rewind) or stay as ordinary wrecks (chaos accumulates). */
  stopLoop(despawn: boolean): void {
    const ctx = this.ctx;
    ctx.game.holdTimeScale('timeloops', null);
    ctx.game.holdTimeScale('timeloops.knock', null);
    ctx.game.holdTimeScale('timeloops.paradox', null);
    for (const s of this.selves) {
      if (despawn) s.dispose(false);
      else {
        s.dispose(true);
        if (s instanceof CarSelf && s.left) this.leftovers.push(s);
      }
    }
    this.selves = [];
    if (despawn) this.dropLeftovers();
    while (this.leftovers.length > LOOPS.leftovers) {
      const s = this.leftovers.shift();
      if (s instanceof CarSelf) s.left?.despawn();
    }
    this.ribbon.clear();
    this.bodies.clear();
    if (this.phase !== 'idle') this.view?.rewind(false);
    this.phase = 'idle';
    this.recordNext = false;
    if (this.watch) {
      this.watch = false;
      ctx.director?.cancel();
    }
  }

  private dropLeftovers(): void {
    for (const s of this.leftovers) if (s instanceof CarSelf) s.left?.despawn();
    this.leftovers.length = 0;
  }

  // ─────────────────────────────── phases (real time) ───────────────────────────────
  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    const now = performance.now();
    if (this.slowUntil && now > this.slowUntil) {
      this.slowUntil = 0;
      ctx.game.holdTimeScale('timeloops.knock', null);
    }
    if (this.paradoxUntil && now > this.paradoxUntil) {
      this.paradoxUntil = 0;
      ctx.game.holdTimeScale('timeloops.paradox', null);
    }
    if (this.phase === 'rewind') {
      // hold the start poses while the smear plays
      this.phaseT += realDt;
      if (this.phaseT >= LOOPS.rewindS) {
        this.view?.rewind(false);
        this.phase = 'countdown';
        this.phaseT = 0;
      }
      return;
    }
    if (this.phase === 'countdown') {
      if (ctx.game.state !== 'driving') return; // paused: the countdown waits
      this.phaseT += realDt;
      const total = this.recordNext ? LOOPS.countdown : Math.min(1.5, LOOPS.countdown);
      const n = Math.ceil(total - this.phaseT);
      if (n !== this.countN && n > 0) {
        this.countN = n;
        this.view?.count(n);
      }
      if (this.phaseT >= total) this.go();
    }
  }

  private go(): void {
    const ctx = this.ctx;
    ctx.game.holdTimeScale('timeloops', null);
    this.phase = 'run';
    this.phaseT = 0;
    this.t = 0;
    this.doneT = 0;
    this.cutT = 0;
    for (const s of this.selves) if (s.state === 'frozen') s.state = 'rail';
    let rec = false;
    if (this.recordNext) {
      const used = new Set(this.takes.map((x) => x.colorIdx));
      let ci = 0;
      while (used.has(ci) && ci < 7) ci++;
      rec = !!this.rec.start(ci, Math.min(LOOPS.maxSeconds, Math.max(10, this.settings.length)));
      if (!rec) this.view?.toast(`⏺ ${this.rec.endReason}`);
    }
    this.recordNext = false;
    this.view?.go(rec);
  }

  // ─────────────────────────────── fixed steps (game time) ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (this.phase === 'countdown' || this.phase === 'rewind') {
      for (const s of this.selves) if (s instanceof PlaneSelf) s.hold();
      return;
    }
    if (this.phase !== 'run') return;
    const tn = this.t + dt;
    for (const s of this.selves) {
      if (s.state !== 'rail') continue;
      if (!s.alive) {
        s.state = 'gone';
        continue;
      }
      const tk = s.take;
      let tt = tn;
      if (s.wobble > 0) {
        s.wobbleP += dt * 9;
        tt += Math.sin(s.wobbleP) * 0.35 * s.wobble;
        s.wobble = Math.max(0, s.wobble - dt / 3);
      }
      // sky planes: shot down / hit by their own sky
      if (s instanceof PlaneSelf && s.lost) {
        this.knocked(s, 'shot', null);
        continue;
      }
      // the take's own explosion (only while it is still on rails)
      if (!s.exploded) {
        let exT = -1;
        for (const e of tk.events) if (e.kind === 'explode') {
          exT = e.t;
          break;
        }
        if (exT >= 0 && tt >= exT) {
          s.exploded = true;
          s.sampleAt(tt);
          s.explodeNow();
          this.knocked(s, 'explode', null);
          continue;
        }
      }
      // a recorded crash: physical a moment before, it crashes into what is there NOW
      let crash = false;
      while (s.crashI < tk.events.length) {
        const e = tk.events[s.crashI];
        if (e.kind !== 'crash') {
          s.crashI++;
          continue;
        }
        if (tt >= e.t - LOOPS.crashLead) {
          s.crashI++;
          crash = true;
        }
        break;
      }
      if (crash) {
        this.knocked(s, 'crash', null);
        continue;
      }
      if (tt >= tk.seconds) {
        this.knocked(s, 'end', null);
        continue;
      }
      s.rail(tt);
      // something closing in (cars, people): knocked BEFORE it meets a kinematic wall
      if (s.shape) {
        const b = s.body();
        _c.copy(s.pos);
        if (s instanceof CarSelf && b) {
          const bt = b.translation(_rv);
          _c.set(bt.x, bt.y + s.shapeY, bt.z);
        } else _c.y += s.shapeY;
        const m = this.knock.closing(s.shape, _c, s.quat, s.vel, b, this.bodies);
        const need = LOOPS.knockMomentum * Math.max(0.05, tk.mass / 1500);
        if (m >= need) {
          const B = this.knock.best;
          const k = (B.mass / (B.mass + tk.mass)) * 1.2;
          _w.set((B.vx - s.vel.x) * k, (B.vy - s.vel.y) * k, (B.vz - s.vel.z) * k);
          this.knocked(s, 'contact', _w);
          continue;
        }
        // a new obstacle in its recorded path (10 Hz)
        if ((s.probeT -= dt) <= 0) {
          s.probeT = 0.1;
          if (tk.kind !== 'plane' && this.knock.probe(_c.copy(s.pos), s.vel, tk.half.z, b) && !tk.anyFlag(F_PROBE, tt - 0.35, tt + 0.35)) {
            this.knocked(s, 'blocked', null);
            continue;
          }
        }
      }
    }
    this.t = tn;
  }

  postStep(dt: number): void {
    if (this.phase !== 'run' || !this.recording) return;
    if (!this.rec.postStep(dt, Math.min(LOOPS.maxSeconds, Math.max(10, this.settings.length)))) {
      const why = this.rec.endReason;
      const r = this.endTake(why);
      this.view?.toast(`⏹ ${r}`);
    }
  }

  /** Off the rails: physics from now on, with its recorded motion (+ the kick of what hit it). */
  private knocked(s: PastSelf, why: string, kick: THREE.Vector3 | null): void {
    if (s.state !== 'rail') return;
    s.sampleAt(this.t, _a);
    _v.copy(s.vel);
    if (kick) _v.add(kick);
    _w.copy(s.ang);
    try {
      s.release(_v, _w, why);
    } catch (err) {
      reportError('[timeloops] release', err);
      s.state = 'free';
    }
    s.why = why;
    s.knockT = this.t;
    s.flash = why === 'end' ? -1 : 0;
    s.take.knocked = why;
    const b = s.body();
    if (b) this.bodies.delete(b.handle);
    if (why === 'end') return;
    this.stats.knocks++;
    const cam = this.ctx.engine.camera.position;
    const near = s.pos.distanceTo(cam) < LOOPS.slowmoRange;
    if (near && !this.slowDone && why !== 'explode') {
      this.slowDone = true;
      this.ctx.game.holdTimeScale('timeloops.knock', LOOPS.slowmo);
      this.slowUntil = performance.now() + LOOPS.slowmoS * 1000;
    }
    this.view?.knock(s, near);
    this.ctx.events.emit('timeloops.knock', { take: this.takes.indexOf(s.take) + 1, why, position: s.pos });
    if (CONTACT_WHY.has(why)) this.checkParadox(s);
  }

  /** The Paradox: you wrecked a past self that a LATER take still needed (its path met it after this moment). */
  private checkParadox(a: PastSelf): void {
    if (!this.settings.paradox || this.paradoxDone) return;
    const ta = a.take;
    const t0 = this.t;
    const end = ta.seconds;
    if (t0 >= end - 0.2) return;
    const r2 = LOOPS.paradoxRange * LOOPS.paradoxRange;
    let any = false;
    for (const s of this.selves) {
      if (s === a || s.state !== 'rail' || s.take.id < ta.id) continue;
      const e = Math.min(end, s.take.seconds);
      for (let tau = t0 + 0.25; tau < e; tau += 0.25) {
        ta.absAt(tau, _a);
        s.take.absAt(tau, _b);
        if (_a.distanceToSquared(_b) < r2) {
          s.wobble = 1;
          any = true;
          break;
        }
      }
    }
    if (!any) return;
    this.paradoxDone = true;
    this.stats.paradoxes++;
    this.ctx.game.holdTimeScale('timeloops.paradox', 0);
    this.paradoxUntil = performance.now() + LOOPS.paradoxFreeze * 1000;
    this.view?.paradox();
  }

  private onContact(h1: number, h2: number, force: number): void {
    if (this.phase !== 'run') return;
    for (const s of this.selves) {
      if (s.state !== 'rail' || !(s.owns(h1) || s.owns(h2))) continue;
      if (force < LOOPS.knockForce * Math.max(0.05, s.take.mass / 1500)) return;
      if (s.take.eventNear('crash', this.t, LOOPS.crashWindow)) return;
      this.knocked(s, 'contact', null);
      return;
    }
  }

  private onHit(at: THREE.Vector3, radius: number, impulse: number, source?: string): void {
    if (this.phase !== 'run' || source === 'timeloops') return;
    for (const s of this.selves) {
      if (s.state !== 'rail') continue;
      const reach = radius + LOOPS.hitMargin + s.take.half.z;
      const d2 = s.pos.distanceToSquared(at);
      if (d2 > reach * reach) continue;
      const d = Math.sqrt(d2) || 1;
      const dv = Math.min(25, (impulse || 0) / Math.max(200, s.take.mass)) * (1 - Math.min(1, d / reach) * 0.6);
      _w.subVectors(s.pos, at).multiplyScalar(dv / d);
      _w.y += dv * 0.35;
      this.knocked(s, 'hit', _w);
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number, realDt: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    this.halos.begin();
    let i = 0;
    let rails = 0;
    for (const s of this.selves) {
      try {
        s.frame();
      } catch {
        /* gone */
      }
      const tk = s.take;
      const col = TAKE_COLORS[tk.colorIdx % TAKE_COLORS.length];
      const r = Math.max(1.2, tk.half.z * 1.25);
      const y = tk.kind === 'char' ? s.pos.y + 0.06 : tk.kind === 'plane' ? s.pos.y : s.pos.y - tk.half.y * 0.6;
      if (s.state === 'rail' || s.state === 'frozen') {
        rails++;
        const pulse = 0.75 + 0.25 * Math.sin(performance.now() * 0.006 + tk.id);
        this.halos.add(s.pos.x, y, s.pos.z, r * (s.state === 'frozen' ? 1.15 : 1), col, pulse, 0);
        this.ribbon.head(i, s.pos.x, s.pos.y + (tk.kind === 'char' ? 1 : 0.2), s.pos.z, 0.85);
      } else if (s.flash >= 0) {
        // knocked: flash white, swell, fade (it is real now)
        s.flash += realDt;
        const k = Math.max(0, 1 - s.flash / 1.4);
        if (k > 0) this.halos.add(s.pos.x, y, s.pos.z, r * (1 + s.flash * 1.8), col, k, Math.max(0, 1 - s.flash * 2.5));
        this.ribbon.stop(i);
      } else this.ribbon.stop(i);
      i++;
    }
    this.halos.end();
    this.ribbon.update(dt, cam);
    if (this.phase !== 'run') return;
    // all tracks ran out (and nothing records): the loop is over
    if (!this.recording && rails === 0) {
      this.doneT += realDt;
      if (this.doneT > 1.2) {
        this.phase = 'idle';
        if (this.watch) {
          this.watch = false;
          ctx.director?.cancel();
        }
        if (this.selves.length) this.view?.ended(null, 'loop done');
      }
    } else this.doneT = 0;
    if (this.watch) this.directorCuts(realDt);
  }

  /** `loops watch`: the director follows one past self after another. */
  private directorCuts(realDt: number): void {
    const dir = this.ctx.director;
    if (!dir?.follow) return;
    if ((this.cutT -= realDt) > 0) return;
    this.cutT = LOOPS.cutEvery;
    const n = this.selves.length;
    for (let k = 0; k < n; k++) {
      const s = this.selves[(this.cutI + k) % n];
      if (s.state !== 'rail' || !s.subject.parent) continue;
      this.cutI = (this.cutI + k + 1) % n;
      const self = s;
      const r = dir.follow({
        subject: s.subject,
        size: Math.max(4, s.take.half.z * 2),
        kind: 'timeloops',
        predict: () => -1,
        alive: () => self.state === 'rail',
        velocity: (out) => out.copy(self.vel),
        maxSeconds: LOOPS.cutEvery + 2,
      });
      if (r.startsWith('error')) this.cutT = 0.5;
      return;
    }
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.rec.dispose();
    this.stopLoop(true);
    this.dropLeftovers();
    this.ribbon.dispose();
    this.halos.dispose();
  }
}

const _q = new THREE.Quaternion();
const _rv = { x: 0, y: 0, z: 0 };
