import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { isMobileDevice } from '../../core/Quality';
import type { GameContext } from '../../game/contracts';
import { uiSound } from '../../ui/widgets';
import type { TeleportOpts } from '../teleport/Teleporter';
import { TRY } from './config';
import { Countdown } from './Countdown';
import { holdClock, holdWeather, releaseBlend, releaseHolds, restore, take, weatherKind, type Snapshot } from './snapshot';

/** A preset (or a remix) resolved for one run: every part is a gca script of the command language. */
export interface RunSpec {
  /** 'pileup', 'remix-42', 'pick'. */
  id: string;
  title: string;
  icon: string;
  gradient: [string, string];
  aim: string;
  /** The gca command that replays exactly this ('preset pileup', 'preset remix 42'). */
  command: string;
  time?: number;
  weather?: string;
  /** A line that warps through G02. */
  place: string;
  as?: string;
  alt?: 'ground' | number;
  exact?: boolean;
  speed?: number;
  scene: string;
  vehicle: string;
  go: string;
  climax: string;
  climaxText: string;
  escalateAfter?: number;
  /** Remix: one F06 chaos event after GO. */
  chaos?: string;
}

export type Phase = 'idle' | 'warp' | 'countdown' | 'live';

/** What the runner needs from the feature: saving the snapshot, and the aftermath card's two buttons. */
export interface RunnerHooks {
  /** Persist the snapshot (null = none) so a session that ends mid-preset gives the world back on the next boot. */
  persist(s: Snapshot | null): void;
  again(): string;
  remix(): string;
}

const OWNER = 'trythis';
const _h = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

/**
 * G13 · Runs one preset: warp (G02 cover; the preset's hooks are armed for whichever command warps) → under the cover:
 * the previous preset's settings back, a clean slate, time + weather (G10 holds: the clock held lockS, the weather
 * held until the world is given back; the player's own settings untouched) → you are placed → the scene
 * and your machine set up out of sight → reveal → 3-2-1 (DOM, the world in slow motion so things settle, input
 * blocked; Esc / pad B / ✕ cancels) → GO: control, the director on for it, then the hidden escalation (climax after
 * escalateAfter s without input, or forceAfter s with nothing big). The settings snapshot (the player's own world)
 * comes back on any reset, on the next preset (under its warp) and on the next boot when a session ended mid-preset.
 * Scripts are stepped here (own queue on game time; `wait N`), never through the agent's queue.
 */
export class PresetRunner {
  phase: Phase = 'idle';
  spec: RunSpec | null = null;
  /** Seconds since GO (real, while the world runs). */
  liveT = 0;
  climaxed = false;
  /** bigMoments seen since GO (seconds after GO of the first one, -1 = none). */
  bigs = 0;
  firstBig = -1;
  errors: string[] = [];
  runs = 0;
  /** The countdown number on screen (null: none). */
  shown: number | string | null = null;
  private snap: Snapshot | null = null;
  /** The world carries a preset's settings right now (a reset gives it back). */
  private applied = false;
  private revealed = false;
  private viaFade = false;
  /** This run changed the settings already (its warp reached full cover). */
  private appliedNow = false;
  private t = 0;
  private idleT = 0;
  private step = 0;
  private simT = 0;
  private queue: { at: number; line: string }[] = [];
  private lockT = -1;
  private blendPrev = NaN;
  private blendT = -1;
  private rampT = -1;
  private restoreT = -1;
  private touched = false;
  private padT = 0;
  private padPrev = false;
  private blocked = false;
  private holding = false;
  private view: Countdown | null = null;
  private offs: (() => void)[] = [];
  private bound = false;

  /** liveT of the latest bigMoment; the aftermath card was offered this run. */
  private lastBig = -1;
  private ended = false;

  constructor(
    private ctx: GameContext,
    private hooks: RunnerHooks,
  ) {}

  private persist(s: Snapshot | null): void {
    this.hooks.persist(s);
  }

  init(saved: Snapshot | null): void {
    const { ctx } = this;
    // the last session ended with a preset's settings on: give the world back (after every feature's init)
    if (saved) this.restoreT = 0.05;
    this.snap = saved;
    this.applied = !!saved;
    if (!this.bound) {
      this.bound = true;
      window.addEventListener('keydown', this.onKey, true);
      window.addEventListener('pointerdown', this.onTouch, { capture: true, passive: true });
      window.addEventListener('wheel', this.onTouch, { capture: true, passive: true });
    }
    this.offs.push(
      ctx.events.on('resetRequested', () => this.onReset()),
      ctx.events.on('bigMoment', (e) => {
        if (this.phase !== 'live' || (Number(e.predictedAt) > 0)) return;
        this.bigs++;
        this.lastBig = this.liveT;
        if (this.firstBig < 0) this.firstBig = this.liveT;
      }),
      ctx.events.on('weaponFired', () => {
        if (this.phase === 'live') this.touched = true;
      }),
      ctx.events.on('stateChanged', ({ to }) => {
        if (to !== 'driving' && to !== 'paused' && this.phase !== 'idle') this.stop('the game left driving', true);
      }),
    );
  }

  // ─────────────────────────────── start ───────────────────────────────
  run(spec: RunSpec): string {
    const { ctx } = this;
    const tp = ctx.features.teleport;
    if (!tp?.arm || !tp.disarm) return 'error: Try this! needs the teleport feature (G02)';
    const st = ctx.game.state;
    if (st === 'garage' || st === 'boot') return 'error: not now (leave the garage first)';
    if (this.phase !== 'idle') this.stop('replaced', true);
    // a reset's give-back still pending: do it now, so the snapshot below is the player's own world
    if (this.restoreT >= 0) this.giveBack(true);
    if (!this.snap) {
      this.snap = take(ctx);
      this.persist(this.snap);
    }
    this.spec = spec;
    this.runs++;
    this.errors = [];
    this.queue.length = 0;
    this.revealed = false;
    this.viaFade = false;
    this.appliedNow = false;
    this.climaxed = false;
    this.bigs = 0;
    this.firstBig = -1;
    this.lastBig = -1;
    this.ended = false;
    this.view?.hideEnd();
    this.liveT = 0;
    this.t = 0;
    const armed: TeleportOpts = {
      onCover: () => this.underCover(),
      beforeReveal: () => this.beforeReveal(),
      coverTitle: spec.title,
      coverIcon: spec.icon,
      coverText: `TRY THIS! · ${spec.aim}`,
      quiet: true,
    };
    if (spec.as) armed.as = spec.as;
    if (spec.alt !== undefined) armed.alt = spec.alt;
    if (spec.exact) armed.exact = true;
    if (spec.speed !== undefined) armed.speed = spec.speed;
    tp.arm(armed);
    let rep = '';
    try {
      rep = this.execLine(spec.place) || 'error: no place';
    } catch (err) {
      rep = `error: ${(err as Error)?.message ?? err}`;
    }
    const used = tp.disarm();
    if (rep.startsWith('error') || rep.startsWith('skipped')) {
      this.fail(rep);
      return `error: ${spec.title}: ${rep.replace(/^(error|skipped):\s*/, '')}`;
    }
    if (!used) {
      // the place line moved you without a warp: the same steps behind the plain fade
      this.viaFade = true;
      ctx.ui.fade(() => {
        try {
          this.underCover();
          this.beforeReveal();
        } catch (err) {
          reportError('[trythis] setup failed', err);
        }
      });
    }
    this.phase = 'warp';
    ctx.events.emit('trythis.started', { id: spec.id, title: spec.title });
    return `${spec.icon} ${spec.title} · ${rep.split('\n')[0]} · 3-2-1 after the warp (${spec.command})`;
  }

  /** At full cover, before you are placed: the previous preset's settings back, a clean slate, time + weather. */
  private underCover(): void {
    const { ctx } = this;
    const s = this.spec;
    if (!s) return;
    if (this.applied && this.snap) restore(ctx, this.snap, true);
    if (TRY.cleanSlate) {
      for (const c of ['target off', 'meteors cancel', 'chaos stop', 'strike cancel', 'despawn all']) this.execLine(c, true);
      this.clearHerds();
    }
    if (s.time !== undefined && ctx.env.setTime) {
      ctx.env.setTime(s.time);
      holdClock(ctx, true); // G10 hold: the preset's hour for lockS, then the clock runs on from it
      this.lockT = Math.max(1, Number(TRY.lockS) || 60);
    }
    const wk = s.weather ? weatherKind(s.weather) : null;
    if (wk && wk !== 'auto') {
      releaseBlend(this.blendPrev);
      this.blendPrev = holdWeather(ctx, wk, Number(TRY.weatherSnapS) || 0.6);
      this.blendT = Number.isFinite(this.blendPrev) ? 1.5 : -1;
    }
    this.applied = true;
    this.appliedNow = true;
  }

  /**
   * C05: herds a previous scene asked for (`animals herd …`, owner 'command'; `spawn animals.herd.*` already went with
   * despawn all) leave with the clean slate, so Again does not land on the last stampede's dazed cows (+ the budget
   * stays free for the new herd). The farms' pens and the wild herds stay.
   */
  private clearHerds(): void {
    const A = this.ctx.features.animals;
    if (!A?.herds || !A.removeHerd) return;
    try {
      for (const h of A.herds()) if (h.owner === 'command') A.removeHerd(h.id);
    } catch (err) {
      reportError('[trythis] clearing herds failed', err);
    }
  }

  /** At full cover, you are placed: the director, the scene, your machine. */
  private beforeReveal(): void {
    const { ctx } = this;
    const s = this.spec;
    if (!s) return;
    this.revealed = true;
    const d = ctx.features.director;
    const want = TRY.director;
    try {
      if (d?.setMode && (want === 'on' || want === 'auto') && d.mode !== want) d.setMode(want);
      if (d?.setFreq && want !== 'keep' && d.freq !== TRY.directorFreq) d.setFreq(TRY.directorFreq);
    } catch (err) {
      reportError('[trythis] director failed', err);
    }
    this.runScript(s.scene);
    this.runScript(s.vehicle);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** Game time: the scripts' queue, idle time, the escalation. */
  update(dt: number): void {
    this.simT += dt;
    while (this.queue.length && this.queue[0].at <= this.simT + 1e-6) {
      const q = this.queue.shift()!;
      this.execLine(q.line);
    }
    if (this.phase !== 'live' || !this.spec) return;
    // menus, the map, a missile view: the clock of the escalation waits (you are busy, not idle)
    if (!this.ctx.input.enabled) {
      this.touched = false;
      return;
    }
    const rdt = Math.min(0.1, this.ctx.engine.realDt || dt);
    this.liveT += rdt;
    if (this.touched) {
      this.touched = false;
      this.idleT = 0;
      if (this.view?.endShown) this.view.hideEnd();
    } else this.idleT += rdt;
    // the dust settled after the big moment(s): what that was, and the next one in one tap
    if (!this.ended && (this.bigs > 0 || this.climaxed) && this.liveT >= 10 && this.liveT - Math.max(this.lastBig, 0) >= 5) this.offerEnd();
    if (!this.climaxed) {
      const idleMax = this.spec.escalateAfter ?? (Number(TRY.escalateAfter) || 12);
      if (this.idleT >= idleMax || (this.bigs === 0 && this.liveT >= (Number(TRY.forceAfter) || 30))) this.escalate(this.idleT >= idleMax ? 'idle' : 'force');
    }
    if (this.liveT >= (Number(TRY.liveS) || 90)) this.finishLive();
  }

  /** Real time, every state: the warp watch, the countdown, ramps, the clock lock, a pending restore. */
  uiUpdate(realDt: number): void {
    const { ctx } = this;
    const dt = Math.min(0.1, realDt);
    if (this.restoreT >= 0) {
      this.restoreT -= dt;
      if (this.restoreT < 0) this.giveBack(true);
    }
    if (this.blendT >= 0) {
      this.blendT -= dt;
      if (this.blendT < 0) {
        releaseBlend(this.blendPrev);
        this.blendPrev = NaN;
      }
    }
    if (this.lockT >= 0 && ctx.game.state === 'driving') {
      this.lockT -= dt;
      // the clock runs on from the preset's hour (the player's own lock, if any, keeps it still)
      if (this.lockT < 0) holdClock(ctx, false);
    }
    if (this.rampT >= 0) {
      this.rampT += dt;
      const k = Math.min(1, this.rampT / Math.max(0.05, Number(TRY.goRampS) || 0.35));
      const s0 = Number(TRY.settleScale) || 0.2;
      if (k >= 1) this.releaseTime();
      else ctx.game.holdTimeScale(OWNER, s0 + (1 - s0) * k * k);
    }
    if (this.phase === 'live' && ctx.game.state === 'driving') this.pollPadIdle(dt);
    if (this.phase === 'warp') this.watchWarp(dt);
    else if (this.phase === 'countdown') this.stepCountdown(dt);
  }

  private watchWarp(dt: number): void {
    const tp = this.ctx.features.teleport;
    if (this.ctx.game.state !== 'driving') return;
    this.t += dt;
    const busy = !!tp?.busy;
    if (this.revealed && !busy) {
      this.startCountdown();
      return;
    }
    // the warp ended without our reveal (cancelled), or never came back
    if ((!busy && !this.revealed && this.t > (this.viaFade ? 3 : 0.6)) || this.t > 25) this.fail('the warp was interrupted');
  }

  // ─────────────────────────────── countdown ───────────────────────────────
  private startCountdown(): void {
    const { ctx } = this;
    const s = this.spec!;
    this.phase = 'countdown';
    this.t = 0;
    this.step = 0;
    this.padPrev = true; // a B held from before is not a press
    this.block(true);
    this.rampT = -1;
    this.holding = true;
    ctx.game.holdTimeScale(OWNER, Number(TRY.settleScale) || 0.2);
    if (!this.view) this.view = new Countdown(() => this.cancel(), () => this.endPick('again'), () => this.endPick('remix'));
    this.view.show(s.icon, s.title, s.aim, s.gradient[0], s.gradient[1], this.phone(), ctx.input.lastDevice);
    this.view.step(3);
    this.shown = 3;
    uiSound('click');
    ctx.events.emit('vibrate', { pattern: 18 });
  }

  private stepCountdown(dt: number): void {
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return;
    this.t += dt;
    this.pollPadCancel();
    if (this.phase !== 'countdown') return;
    const step = Math.max(0.2, Number(TRY.countdownStep) || 0.6);
    const n = Math.floor(this.t / step);
    if (n === this.step) return;
    this.step = n;
    if (n < 3) {
      this.view?.step(3 - n);
      this.shown = 3 - n;
      uiSound('click');
      ctx.events.emit('vibrate', { pattern: 18 });
    } else this.goLive();
  }

  private goLive(): void {
    const { ctx } = this;
    const s = this.spec!;
    this.phase = 'live';
    this.shown = 'GO';
    this.view?.go('GO!');
    uiSound('confirm');
    ctx.events.emit('vibrate', { pattern: [30, 40, 60] });
    this.block(false);
    this.rampT = 0;
    this.liveT = 0;
    this.idleT = 0;
    this.touched = false;
    this.runScript(s.go);
    if (s.chaos) this.runScript(`wait ${Math.max(0, Number(TRY.remixChaosAfter) || 6)}; chaos event ${s.chaos}`);
    window.setTimeout(() => {
      if (this.shown === 'GO') this.shown = null;
    }, 800);
    ctx.events.emit('trythis.go', { id: s.id });
  }

  /** Esc / pad B / ✕ during the countdown: no climax, your world back (behind a fade), control now. */
  cancel(): string {
    if (this.phase !== 'countdown' && this.phase !== 'warp') return 'nothing to cancel';
    const id = this.spec?.id ?? '';
    this.stop('cancelled', false);
    uiSound('back');
    this.ctx.ui.fade(() => this.giveBack(true));
    this.ctx.events.emit('toast', { text: '✕ Try this! cancelled · your world is back', ms: 1600 });
    this.ctx.events.emit('trythis.cancel', { id });
    return 'cancelled';
  }

  // ─────────────────────────────── escalation ───────────────────────────────
  /** The hidden climax (also `preset escalate`). */
  escalate(why: 'idle' | 'force' | 'command' = 'command'): string {
    const s = this.spec;
    if (!s || (this.phase !== 'live' && this.phase !== 'countdown')) return 'error: no preset running (preset <id> first)';
    if (this.phase === 'countdown') this.goLive();
    this.climaxed = true;
    this.view?.flash(s.icon, s.climaxText || 'Here it comes', s.gradient[0], s.gradient[1]);
    this.runScript(s.climax);
    this.ctx.events.emit('trythis.climax', { id: s.id, why });
    return `climax: ${s.climaxText} (${s.climax})`;
  }

  /** The aftermath card (not while filming: rec mode keeps the frame clean). */
  private offerEnd(): void {
    this.ended = true;
    const s = this.spec;
    if (!s || !this.view || this.ctx.ui.recMode) return;
    const t = Math.round(this.liveT);
    const stats = this.bigs > 0 ? `💥 ×${this.bigs} big moment${this.bigs > 1 ? 's' : ''} · ${t} s` : `${t} s`;
    this.view.showEnd(s.icon, s.title, stats, s.gradient[0], s.gradient[1], 9000);
  }

  private endPick(k: 'again' | 'remix'): void {
    uiSound('confirm');
    const r = k === 'again' ? this.hooks.again() : this.hooks.remix();
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `⚠ ${r.slice(6).trim()}`, ms: 2000 });
  }

  private finishLive(): void {
    this.phase = 'idle';
    this.shown = null;
  }

  // ─────────────────────────────── stop / give back ───────────────────────────────
  /** End the run (countdown, timers, queued lines). The settings stay (a reset / the next preset give them back). */
  stop(why: string, quiet: boolean): void {
    if (this.phase === 'idle' && !this.queue.length) return;
    this.phase = 'idle';
    this.shown = null;
    this.queue.length = 0;
    this.block(false);
    this.releaseTime();
    this.view?.hide();
    this.ctx.features.teleport?.disarm?.();
    if (!quiet && why !== 'cancelled') console.info(`[trythis] stopped: ${why}`);
  }

  private fail(why: string): void {
    const s = this.spec;
    this.errors.push(why);
    this.stop(why, true);
    // the warp got as far as changing the world: give it back
    if (this.appliedNow) this.ctx.ui.fade(() => this.giveBack(true));
    this.ctx.events.emit('toast', { text: `⚠ ${s ? s.title : 'Try this!'}: ${why.replace(/^(error|skipped):\s*/, '')}`, ms: 2600 });
  }

  /** A reset: stop the run and give the world back once the reset fade covers the screen. */
  private onReset(): void {
    if (!this.applied && this.phase === 'idle') return;
    this.stop('reset', true);
    if (this.applied) this.restoreT = 0.3;
  }

  /** The player's own world back (director, chaos, clock, weather, traffic). */
  giveBack(hour: boolean): void {
    this.restoreT = -1;
    if (this.snap) {
      restore(this.ctx, this.snap, hour);
      this.ctx.events.emit('trythis.restored', { id: this.spec?.id ?? '' });
      if (this.ctx.game.state === 'driving') this.ctx.events.emit('toast', { text: '🌍 Your own world is back (time, weather, director)', ms: 1600 });
    }
    this.snap = null;
    this.applied = false;
    this.lockT = -1;
    this.persist(null);
  }

  // ─────────────────────────────── scripts ───────────────────────────────
  /** "a; b; wait 2; c": lines before a wait now, the rest on game time (own queue). */
  runScript(script: string): void {
    if (!script) return;
    let offset = 0;
    for (const raw of script.split(/[;\n]+/)) {
      const p = raw.trim();
      if (!p) continue;
      const m = /^(wait|sleep|after)\s+([\d.]+)\s*s?$/i.exec(p);
      if (m) {
        offset += Math.max(0, Number(m[2]) || 0);
        continue;
      }
      if (offset > 0) {
        this.queue.push({ at: this.simT + offset, line: p });
        this.queue.sort((a, b) => a.at - b.at);
      } else this.execLine(p);
    }
  }

  /**
   * One line: `@phone ` / `@desk ` (device caps), `@retry N ` (try again every 0.5 game s on an error, up to N times:
   * things that need the streamed roads right after the warp), {ahead N}, unknown words skipped (a feature that is off).
   */
  private execLine(line: string, quiet = false): string {
    const { ctx } = this;
    let l = line.trim();
    if (!l) return '';
    let retry = 0;
    for (let k = 0; k < 3 && l.startsWith('@'); k++) {
      if (l.startsWith('@phone ')) {
        if (!this.phone()) return '';
        l = l.slice(7).trim();
      } else if (l.startsWith('@desk ')) {
        if (this.phone()) return '';
        l = l.slice(6).trim();
      } else {
        const m = /^@retry\s+(\d+)\s+/.exec(l);
        if (!m) break;
        retry = Math.min(20, Number(m[1]) || 0);
        l = l.slice(m[0].length).trim();
      }
    }
    if (l.includes('{ahead')) l = l.replace(/\{ahead\s+(\d+(?:\.\d+)?)\}/g, (_m, n: string) => this.aheadAbs(Number(n)));
    const word = (l.split(/\s+/)[0] ?? '').toLowerCase();
    if (!ctx.commands.has(word)) {
      if (!quiet) this.errors.push(`skipped: ${word}`);
      return `skipped: ${word} (feature off)`;
    }
    let r = '';
    try {
      r = ctx.commands.exec(l);
    } catch (err) {
      r = `error: ${(err as Error)?.message ?? err}`;
    }
    if (retry > 0 && r.startsWith('error') && this.phase !== 'idle') {
      this.queue.push({ at: this.simT + 0.5, line: `@retry ${retry - 1} ${l}` });
      this.queue.sort((a, b) => a.at - b.at);
      return r;
    }
    if (!quiet && r.startsWith('error')) {
      this.errors.push(`${l} → ${r}`);
      if (this.errors.length > 12) this.errors.shift();
      console.info(`[trythis] ${l} → ${r}`);
    }
    return r;
  }

  /** ABSOLUTE "X Z" n m in front of you. */
  private aheadAbs(n: number): string {
    const { ctx } = this;
    try {
      ctx.control.handoff(_h);
    } catch {
      return '0 0';
    }
    const o = ctx.origin.offset;
    const x = _h.position.x + Math.sin(_h.yaw) * n + o.x;
    const z = _h.position.z + Math.cos(_h.yaw) * n + o.z;
    return `${Math.round(x)} ${Math.round(z)}`;
  }

  phone(): boolean {
    return isMobileDevice() || this.ctx.quality.level === 'low';
  }

  // ─────────────────────────────── input ───────────────────────────────
  private onKey = (e: KeyboardEvent): void => {
    if (this.phase === 'countdown' && e.code === 'Escape' && !e.repeat) {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.cancel();
      return;
    }
    if (this.phase === 'live' && !e.repeat) this.touched = true;
  };

  private onTouch = (): void => {
    if (this.phase === 'live') this.touched = true;
  };

  private pad(): Gamepad | null {
    const pads = navigator.getGamepads?.() ?? [];
    for (const g of pads) if (g && g.connected) return g;
    return null;
  }

  private pollPadCancel(): void {
    const gp = this.pad();
    const b = !!gp?.buttons[1]?.pressed;
    if (b && !this.padPrev) this.cancel();
    this.padPrev = b;
  }

  /** 4 Hz: any pad button or a stick past the dead zone counts as playing. */
  private pollPadIdle(dt: number): void {
    this.padT -= dt;
    if (this.padT > 0) return;
    this.padT = 0.25;
    const gp = this.pad();
    if (!gp) return;
    for (const b of gp.buttons) if (b?.pressed) {
      this.touched = true;
      return;
    }
    for (const a of gp.axes) if (Math.abs(a) > 0.35) {
      this.touched = true;
      return;
    }
  }

  private block(on: boolean): void {
    if (on === this.blocked) return;
    this.blocked = on;
    this.ctx.game.blockInput(OWNER, on);
  }

  private releaseTime(): void {
    this.rampT = -1;
    if (!this.holding) return;
    this.holding = false;
    this.ctx.game.holdTimeScale(OWNER, null);
  }

  // ─────────────────────────────── state ───────────────────────────────
  get busy(): boolean {
    return this.phase !== 'idle';
  }

  get active(): boolean {
    return this.applied;
  }

  json(): Record<string, unknown> {
    const s = this.spec;
    return {
      phase: this.phase,
      id: s?.id ?? null,
      title: s?.title ?? null,
      command: s?.command ?? null,
      countdown: this.shown,
      t: this.phase === 'live' ? +this.liveT.toFixed(1) : null,
      climaxed: this.climaxed,
      bigMoments: this.bigs,
      firstBigAt: this.firstBig >= 0 ? +this.firstBig.toFixed(1) : null,
      settingsHeld: this.applied,
      queued: this.queue.length,
      errors: this.errors.slice(-4),
    };
  }

  dispose(): void {
    this.stop('unloaded', true);
    if (this.bound) {
      window.removeEventListener('keydown', this.onKey, true);
      window.removeEventListener('pointerdown', this.onTouch, true);
      window.removeEventListener('wheel', this.onTouch, true);
      this.bound = false;
    }
    for (const off of this.offs) off();
    this.offs.length = 0;
    releaseBlend(this.blendPrev);
    this.blendPrev = NaN;
    if (this.applied) releaseHolds(this.ctx); // the saved snapshot gives the rest back on the next boot
    this.view?.dispose();
    this.view = null;
  }
}
