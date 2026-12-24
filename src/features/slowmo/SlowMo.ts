import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { FeatureSave } from '../../core/Save';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { Chip } from './Chip';
import { SLOWMO, type SlowMoConfig } from './config';
import { Ghosts } from './Ghosts';
import { Grade } from './Grade';
import { firstPad, padValue, rumble } from './pad';
import { SlowMoSound } from './Sound';

declare module '../../core/events' {
  interface GameEvents {
    /**
     * F08 bullet time switched on / off / to a freeze (not sent for plain speed changes). `scale` = the target speed
     * (1 when off). auto = the automatic dip for a huge moment. Audio plays the entry whoosh / exit snap; the
     * continuous stretch reads `engine.timeScale` every frame.
     */
    slowmo: { on: boolean; scale: number; freeze: boolean; auto: boolean };
  }
}

type RampKind = 'in' | 'out' | 'retarget';
type AutoPhase = 'idle' | 'in' | 'hold' | 'out';
interface SlowMoSettings extends Record<string, unknown> {
  auto: boolean;
  scale: number;
}

const OWNER = 'slowmo';
const OWNER_AUTO = 'slowmo.auto';
const OWNER_STOP = 'slowmo.hitstop';
const ACTION = 'slowmo.toggle';
const CRASH_OUTCOMES = new Set(['groundCrash', 'waterCrash', 'building']);

const easeOutCubic = (t: number) => 1 - (1 - t) ** 3;
const easeInQuad = (t: number) => t * t;
const easeInOutSine = (t: number) => 0.5 - 0.5 * Math.cos(Math.PI * t);
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const pct = (s: number) => `${Math.round(s * 100)} %`;

/** Public API (ctx.features.slowmo): F03 director, G09 sliders, G15 photo mode, X04 detonation, the hero… */
export interface SlowMoApi {
  readonly on: boolean;
  readonly frozen: boolean;
  readonly mode: 'off' | 'crawl' | 'frozen';
  /** Bullet-time speed when on (0..0.5). */
  readonly target: number;
  /** engine.timeScale right now (all holds × explosion dip). */
  readonly effective: number;
  toggle(): void;
  start(scale?: number): void;
  stop(): void;
  freeze(seconds?: number): void;
  toggleFreeze(): void;
  setSpeed(s: number, turnOn?: boolean): void;
  /** Freeze-frame for `seconds` real seconds on top of everything (impact frames). */
  hitStop(seconds: number): void;
  /** T2-N12: ghost streaks on whatever the speed (shrapnel cam whips / bolted-on rides) while any owner holds it. */
  forceGhosts?(owner: string, on: boolean): void;
}

/** Vector-ish payload field (events carry THREE.Vector3 positions). */
const posOf = (e: unknown): THREE.Vector3 | null => {
  const p = (e as { position?: unknown } | null)?.position as { x?: unknown; y?: unknown; z?: unknown } | undefined;
  return p && typeof p.x === 'number' && typeof p.y === 'number' && typeof p.z === 'number' ? (p as THREE.Vector3) : null;
};

/**
 * F08 · Slow-mo button. Bullet time anywhere: K sinks the world to 10 % in a quarter second (ease-out) and back over
 * 0.6 s (ease-in), all on real time; Shift+K freezes it. Time itself is Game's (Z00 `holdTimeScale` arbitration:
 * effective = min(holds) × explosion dip); this system only holds its owners every frame while active:
 *  - 'slowmo'          the player's bullet time (persists through resets: it's a player choice)
 *  - 'slowmo.auto'     automatic dips for huge moments (0.25 for 1 s, release over 0.8 s; max once per 5 s)
 *  - 'slowmo.hitstop'  freeze-frames (slow-mo detonation's first flash)
 * Below 0.3 the world gets a cool grade + vignette (Grade) and fast things leave after-images (Ghosts). The camera
 * rig, the UI and audio keep running on real time, so you can swing around a frozen fireball.
 */
export class SlowMo implements FeatureSystem, SlowMoApi {
  readonly name = 'slowmo';
  readonly cfg: SlowMoConfig = SLOWMO;

  /** Bullet time switched on by the player (also true while frozen). */
  on = false;
  /** Freeze chosen (target 0). */
  frozen = false;
  /** Speed bullet time runs at when on (0..maxScale). */
  target: number;
  /** Ramped manual scale this frame (1 = off). */
  current = 1;

  private rampFrom = 1;
  private rampTo = 1;
  private rampT = 1;
  private rampDur = 0;
  private rampKind: RampKind = 'in';

  private autoPhase: AutoPhase = 'idle';
  private autoT = 0;
  private autoCur = 1;
  private lastAutoAt = -1e9;
  private autoCount = 0;

  private freezeLeft = -1;
  private freezeRestore: { on: boolean; target: number } | null = null;
  private hitStopLeft = -1;
  private readonly ghostHolds = new Set<string>();
  private armDetonate = -1;
  private lastOwnStop = -1e9;
  /** The 'slowmo' hold is set (so it is released exactly once). */
  private holding = false;
  /** A pad SLOWMO press waits for its release (tap = toggle) or the long-press (pad speed sheet). */
  private padHold = false;
  /** Bullet time was last switched from the pad: rumble goes with it. */
  private padUser = false;

  private clock = 0;
  private settings: FeatureSave<SlowMoSettings>;
  /** While the ?agent build still binds K to its own freeze (until U01 moves it to F4), keyboard K is left to the agent there. */
  private agentOwnsK = false;
  private ghosts: Ghosts;
  private grade: Grade;
  private sound: SlowMoSound;
  private chip: Chip;
  private unsubs: (() => void)[] = [];
  private domCleanup: (() => void)[] = [];
  private altUsed = false;
  /** U03 'F08' cinematic hold is set. */
  private cine = false;

  constructor(private readonly ctx: GameContext) {
    // K; Shift+K (keyboard) or LT held (pad) at the press = the freeze chord, read in update(). `ui`: it also works
    // while gameplay input is blocked (missile / NUKE CAM views, god menu, Codex, the pad speed sheet itself).
    ctx.input.registerAction(ACTION, { label: 'Slow-mo (Shift+K freeze)', keys: ['KeyK'], pad: ['SLOWMO'], touch: 'chip', modes: 'all', ui: true });
    this.settings = ctx.save.feature<SlowMoSettings>('slowmo', { auto: true, scale: SLOWMO.scale });
    this.target = clamp(Number(this.settings.data.scale) || this.cfg.scale, 0.01, this.cfg.maxScale);
    this.ghosts = new Ghosts(ctx, this.cfg);
    this.grade = new Grade(ctx, this.cfg);
    this.sound = new SlowMoSound(ctx);
    this.sound.onBeat = (depth, dub) => this.beatRumble(depth, dub);
    this.chip = new Chip(ctx, this);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const { ctx } = this;
    ctx.game.setAutoSlowMo(this.auto); // the saved choice rules every feature's slow motion (FR-0015)
    this.ghosts.init();
    this.grade.init();
    this.chip.init();
    this.bindEvents();
    this.bindWheel();
    // The agent's own K handler (freeze) exists until U01 moves it to F4: detect it, don't fight it. Self-heals: once the
    // agent's onKey no longer mentions KeyK, K toggles bullet time in ?agent too (F08-b).
    const onKey = (ctx.agent as unknown as { onKey?: unknown } | undefined)?.onKey;
    this.agentOwnsK = typeof onKey === 'function' && /KeyK/.test(String(onKey));
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    for (const d of this.domCleanup) d();
    this.unsubs = [];
    this.domCleanup = [];
    this.release();
    this.ghosts.dispose();
    this.grade.dispose();
    this.sound.dispose();
    this.chip.dispose();
  }

  // ─────────────────────────────── public API (chip, commands, god menu) ───────────────────────────────
  get auto(): boolean {
    return !!this.settings.data.auto;
  }

  get effective(): number {
    return this.ctx.engine.timeScale;
  }

  get autoActive(): boolean {
    return this.autoPhase !== 'idle';
  }

  /** K: bullet time on/off. */
  toggle(): void {
    if (this.on) this.stop();
    else this.start();
  }

  /** off | crawl (bullet time) | frozen: announcements (sound, toast, event) fire when this changes. */
  get mode(): 'off' | 'crawl' | 'frozen' {
    return !this.on ? 'off' : this.frozen ? 'frozen' : 'crawl';
  }

  /** Bullet time on at `scale` (default: the saved speed). 0 = freeze. */
  start(scale?: number): void {
    const before = this.mode;
    const s = scale === undefined ? this.target : clamp(scale, 0, this.cfg.maxScale);
    if (scale !== undefined && s > 0) this.setSavedScale(s);
    const wasOn = this.on;
    this.target = s > 0 ? s : this.target;
    this.on = true;
    this.frozen = s <= 0;
    this.freezeLeft = -1;
    this.freezeRestore = null;
    this.ramp(this.frozen ? 0 : this.target, wasOn ? this.cfg.retarget : this.cfg.rampIn, wasOn ? 'retarget' : 'in');
    if (this.mode !== before) this.announce();
  }

  /** Back to full speed (0.6 s ease-in). */
  stop(): void {
    if (!this.on && this.current >= 1) return;
    const before = this.mode;
    this.on = false;
    this.frozen = false;
    this.freezeLeft = -1;
    this.freezeRestore = null;
    this.ramp(1, this.cfg.rampOut, 'out');
    if (this.mode !== before) this.announce();
  }

  /** Shift+K: freeze ⇄ crawl. From normal speed it freezes; frozen → bullet time at the saved speed. */
  toggleFreeze(): void {
    if (this.frozen) this.start(this.target);
    else this.freeze();
  }

  /** Total freeze; with `seconds` (real time) it returns to the previous state afterwards (`wait` can't run while frozen). */
  freeze(seconds?: number): void {
    const restore = { on: this.on && !this.frozen, target: this.target };
    this.start(0);
    if (seconds !== undefined && seconds > 0) {
      this.freezeLeft = seconds;
      this.freezeRestore = restore;
    }
  }

  /** Speed while on (Alt+wheel, sheet, d-pad): 0..maxScale; 0 freezes. Turns bullet time on when `turnOn`. */
  setSpeed(s: number, turnOn = false): void {
    const v = clamp(Math.round(s * 1000) / 1000, 0, this.cfg.maxScale);
    if (v <= 0) {
      if (this.on || turnOn) this.freeze();
      return;
    }
    this.setSavedScale(v);
    this.target = v;
    if (this.on) {
      const before = this.mode;
      this.frozen = false;
      this.ramp(v, this.cfg.retarget, 'retarget');
      if (this.mode !== before) this.announce();
    } else if (turnOn) this.start(v);
  }

  /** Next faster (+1) / slower (-1) preset speed (the pad sheet's d-pad); below the slowest it freezes. */
  stepPreset(dir: 1 | -1, toast = true): void {
    const list = [...this.cfg.presets].sort((a, b) => a - b);
    const cur = this.frozen ? 0 : this.target;
    let next = dir > 0 ? list.find((s) => s > cur + 1e-4) : [...list].reverse().find((s) => s < cur - 1e-4);
    if (next === undefined) next = dir > 0 ? list[list.length - 1] : list[0];
    this.setSpeed(next, true);
    if (toast) this.ctx.events.emit('toast', { text: next <= 0 ? '🧊 Frozen' : `⏱ ${pct(next)}`, ms: 600 });
  }

  /** Back to a snapshot of the bullet-time state (B on the pad speed sheet). */
  restore(r: { on: boolean; frozen: boolean; target: number }): void {
    const s = clamp(r.target, 0.01, this.cfg.maxScale);
    this.setSavedScale(s);
    this.target = s;
    if (!r.on) this.stop();
    else this.start(r.frozen ? 0 : s);
  }

  setAuto(on: boolean): void {
    this.settings.update((d) => (d.auto = on));
    if (!on) this.endAuto(true);
    this.ctx.game.setAutoSlowMo(on);
  }

  /** Freeze-frame for `seconds` of real time on top of everything (slow-mo detonation's first flash). */
  forceGhosts(owner: string, on: boolean): void {
    if (on) this.ghostHolds.add(owner);
    else this.ghostHolds.delete(owner);
  }

  hitStop(seconds: number): void {
    if (!this.auto && !this.on) return; // FR-0015: no freeze-frame the player didn't ask for
    this.hitStopLeft = Math.max(this.hitStopLeft, seconds);
    this.ctx.game.holdTimeScale(OWNER_STOP, 0);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    const rdt = Math.min(0.1, Math.max(0, ctx.engine.realDt));
    this.clock += rdt;
    const playing = ctx.game.state === 'driving';
    // a restored save (gca.film.reset between batch shots) changes the switch without setAuto()
    if (ctx.game.autoSlowMo !== this.auto) this.setAuto(this.auto);

    // K toggles on the press (snappy); Shift+K = freeze ⇄ crawl. Pad SLOWMO: LT held at the press = freeze ⇄ crawl,
    // else tap = on/off (decided on the release) and hold = the pad speed sheet. The ⏱ chip calls toggle() itself.
    const input = ctx.input;
    if (input.pressed(ACTION)) {
      const fromK = input.isKeyDown('KeyK');
      this.padHold = false;
      if (playing && !ctx.replay.active && !(fromK && ctx.agent && this.agentOwnsK)) {
        const chord = input.isKeyDown('ShiftLeft') || input.isKeyDown('ShiftRight') || (!fromK && padValue(6) > 0.5);
        this.padUser = !fromK && firstPad() !== null;
        const sheetOpen = this.chip.padSheetOpen;
        if (sheetOpen) this.chip.closeSheet();
        if (sheetOpen && !fromK) {
          // SLOWMO again while the pad sheet is open = keep that speed (K closes it and toggles as usual)
        } else if (chord) this.toggleFreeze();
        else if (fromK || !this.padUser || !this.cfg.padDpadSpeed) this.toggle();
        else this.padHold = true;
      }
    }
    if (this.padHold) {
      if (!playing || ctx.replay.active) this.padHold = false;
      else if (!input.held(ACTION)) {
        this.padHold = false;
        this.toggle();
      } else if (input.heldFor(ACTION) * 1000 >= this.cfg.longPressMs) {
        this.padHold = false;
        this.chip.openSheet(true);
      }
    }
    input.released(ACTION); // release edges are read through held() above: never leave one queued

    // `bullettime freeze N`: real-time countdown, then back to what was running before
    if (this.freezeLeft >= 0) {
      this.freezeLeft -= rdt;
      if (this.freezeLeft < 0) {
        const r = this.freezeRestore;
        this.freezeRestore = null;
        if (r?.on) this.start(r.target);
        else this.stop();
      }
    }

    // manual ramp
    if (this.rampT < 1) {
      this.rampT = this.rampDur > 0 ? Math.min(1, this.rampT + rdt / this.rampDur) : 1;
      const k = this.rampKind === 'in' ? easeOutCubic(this.rampT) : this.rampKind === 'out' ? easeInQuad(this.rampT) : easeInOutSine(this.rampT);
      this.current = this.rampFrom + (this.rampTo - this.rampFrom) * k;
    }
    if (this.on || this.current < 1) ctx.game.holdTimeScale(OWNER, this.current);
    else if (this.holding) ctx.game.holdTimeScale(OWNER, null);
    this.holding = this.on || this.current < 1;

    this.updateAuto(rdt);
    this.syncCine(playing);

    if (this.hitStopLeft >= 0) {
      this.hitStopLeft -= rdt;
      if (this.hitStopLeft < 0) ctx.game.holdTimeScale(OWNER_STOP, null);
    }
    if (this.armDetonate >= 0) this.armDetonate -= rdt;

    const eff = this.effective;
    const deep = playing && !ctx.replay.active;
    try {
      // T2-N12: a forced hold shows the streaks at any speed (as if just under the threshold)
      const ge = deep ? (this.ghostHolds.size ? Math.min(eff, this.cfg.ghostBelow * 0.9) : eff) : 1;
      this.ghosts.update(dt, rdt, ge);
      this.grade.update(rdt, deep ? eff : 1, this.on);
      this.sound.update(rdt, deep ? eff : 1);
    } catch (err) {
      reportError('[slowmo] visuals failed', err);
    }
    this.chip.update(rdt);
  }

  // ─────────────────────────────── internals ───────────────────────────────
  private hapticsOn(): boolean {
    return !!this.cfg.haptics && this.ctx.settings.values.vibration !== false;
  }

  /** Time sinks / freezes / snaps back: a phone buzz (UI's `vibrate`) and, when driven from the pad, a rumble. */
  private haptic(kind: 'in' | 'freeze' | 'out'): void {
    if (!this.hapticsOn()) return;
    if (this.ctx.input.lastDevice === 'touch') this.ctx.events.emit('vibrate', { pattern: kind === 'in' ? [16, 60, 30] : kind === 'freeze' ? 55 : 14 });
    if (!this.padUser) return;
    if (kind === 'in') rumble(300, 0.7, 0.08); // a deep, slow sag
    else if (kind === 'freeze') rumble(130, 1, 0.55); // a hard stop
    else rumble(90, 0.12, 0.75); // a crisp snap
  }

  /** The heartbeat (Sound) in your hands while bullet time crawls: lub (stronger), dub. Pad only. */
  private beatRumble(depth: number, dub: boolean): void {
    if (!this.padUser || !this.on || !this.hapticsOn() || this.ctx.game.state !== 'driving') return;
    rumble(dub ? 55 : 75, (dub ? 0.2 : 0.32) * depth, 0);
  }

  /** Your own car / plane exploding while bullet time crawls: the first flash hangs (impact frame). */
  private ownBlast(pos: THREE.Vector3 | null, kind: 'car' | 'plane'): void {
    const { ctx } = this;
    const t = this.cfg.ownBlastFreeze;
    if (!(t > 0) || !pos || !this.on || this.frozen || ctx.game.state !== 'driving' || ctx.replay.active) return;
    if (this.clock - this.lastOwnStop < 2) return;
    const mine =
      kind === 'car'
        ? ctx.game.mode !== 'plane' && ctx.vehicle.active && ctx.vehicle.state.position.distanceTo(pos) < 15
        : ctx.game.mode === 'plane' && ctx.planes.state.position.distanceTo(pos) < 80;
    if (!mine) return;
    this.lastOwnStop = this.clock;
    this.hitStop(t);
  }

  private ramp(to: number, dur: number, kind: RampKind): void {
    this.rampFrom = this.current;
    this.rampTo = to;
    this.rampT = 0;
    this.rampDur = Math.max(0, dur);
    this.rampKind = kind;
  }

  private setSavedScale(s: number): void {
    if (s > 0 && Math.abs(s - Number(this.settings.data.scale)) > 1e-4) this.settings.update((d) => (d.scale = s));
  }

  /** The player's bullet time changed mode (off / crawl / frozen): event, whoosh or snap, grade pulse, toast. */
  private announce(): void {
    const on = this.on;
    const scale = !on ? 1 : this.frozen ? 0 : this.target;
    this.ctx.events.emit('slowmo', { on, scale, freeze: on && this.frozen, auto: false });
    if (on) this.sound.enter(this.frozen);
    else this.sound.exit();
    this.haptic(!on ? 'out' : this.frozen ? 'freeze' : 'in');
    this.grade.pulse(on);
    this.chip.flash();
    const touch = this.ctx.input.lastDevice === 'touch';
    const text = !on ? '⏱ Bullet time off' : this.frozen ? `🧊 Time frozen${touch ? '' : ' · Shift+K crawls on'}` : `⏱ Bullet time · ${pct(this.target)}`;
    this.ctx.events.emit('toast', { text, ms: 1100 });
  }

  /** U03: letterbox + clean frame while a big-moment dip runs or your bullet time crawls / freezes. */
  private syncCine(playing: boolean): void {
    const c = this.cfg.cinematic;
    const want =
      playing &&
      this.ctx.settings.values.hudDensity !== 'full' &&
      ((!!c?.auto && this.autoPhase !== 'idle') || (!!c?.manual && this.on));
    if (want === this.cine) return;
    this.cine = want;
    this.ctx.ui.setCinematic('F08', want);
  }

  /** Everything back to normal at once (menus, garage, dispose). */
  private release(): void {
    if (this.cine) this.ctx.ui.setCinematic('F08', false);
    this.cine = false;
    this.chip.closeSheet();
    this.padHold = false;
    this.on = false;
    this.frozen = false;
    this.current = 1;
    this.rampT = 1;
    this.freezeLeft = -1;
    this.freezeRestore = null;
    this.hitStopLeft = -1;
    this.endAuto(true);
    this.holding = false;
    this.ctx.game.holdTimeScale(OWNER, null);
    this.ctx.game.holdTimeScale(OWNER_STOP, null);
    this.ghosts.clear();
  }

  // ── auto slow-mo ──
  private tryAuto(pos: THREE.Vector3 | null, range: number, eventReplay = false): void {
    const { ctx } = this;
    const a = this.cfg.auto;
    if (!this.auto || this.on || eventReplay || ctx.replay.active || ctx.game.state !== 'driving') return;
    if (this.autoPhase !== 'idle' || this.clock - this.lastAutoAt < a.cooldown) return;
    if (pos && ctx.engine.camera.position.distanceTo(pos) > range) return;
    this.lastAutoAt = this.clock;
    this.autoCount++;
    this.autoPhase = 'in';
    this.autoT = 0;
    this.autoCur = 1;
    this.ctx.events.emit('slowmo', { on: true, scale: a.hold, freeze: false, auto: true });
  }

  private updateAuto(rdt: number): void {
    if (this.autoPhase === 'idle') return;
    const a = this.cfg.auto;
    this.autoT += rdt;
    if (this.autoPhase === 'in') {
      const t = a.in > 0 ? Math.min(1, this.autoT / a.in) : 1;
      this.autoCur = 1 + (a.hold - 1) * easeOutCubic(t);
      if (t >= 1) {
        this.autoPhase = 'hold';
        this.autoT = 0;
      }
    } else if (this.autoPhase === 'hold') {
      this.autoCur = a.hold;
      if (this.autoT >= a.s) {
        this.autoPhase = 'out';
        this.autoT = 0;
      }
    } else {
      const t = a.out > 0 ? Math.min(1, this.autoT / a.out) : 1;
      this.autoCur = a.hold + (1 - a.hold) * easeInOutSine(t);
      if (t >= 1) {
        this.endAuto(false);
        return;
      }
    }
    this.ctx.game.holdTimeScale(OWNER_AUTO, this.autoCur);
  }

  private endAuto(silent: boolean): void {
    const was = this.autoPhase !== 'idle';
    this.autoPhase = 'idle';
    this.autoCur = 1;
    if (was) this.ctx.game.holdTimeScale(OWNER_AUTO, null);
    if (was && !silent) this.ctx.events.emit('slowmo', { on: false, scale: 1, freeze: false, auto: true });
  }

  private bindEvents(): void {
    const { events } = this.ctx;
    const a = () => this.cfg.auto;
    const on = (name: string, fn: (e: unknown) => void) => this.unsubs.push(events.on(name, fn));
    // F01: huge / nuke blasts (tier ≥ huge within range)
    on('blast', (e) => {
      const tier = String((e as { tier?: unknown })?.tier ?? '');
      this.onFlash();
      if (tier === 'huge') this.tryAuto(posOf(e), a().range);
      else if (tier === 'nuke') this.tryAuto(posOf(e), a().nukeRange);
    });
    // planes (today): a crash outcome near the camera, a whole-plane explosion near it, any nuke in view
    on('planeImpact', (e) => {
      const p = e as { outcome?: string; replay?: boolean };
      if (p && CRASH_OUTCOMES.has(String(p.outcome))) this.tryAuto(posOf(e), a().range, !!p.replay);
    });
    on('planeExplosion', (e) => {
      const p = e as { kind?: string; replay?: boolean };
      this.onFlash();
      if (p?.replay) return;
      if (p?.kind === 'total') this.ownBlast(posOf(e), 'plane');
      if (p?.kind === 'nuke') this.tryAuto(posOf(e), a().nukeRange);
      else if (p?.kind === 'total') this.tryAuto(posOf(e), a().range);
    });
    on('explosion', (e) => {
      this.onFlash();
      this.ownBlast(posOf(e), 'car');
    });
    // F04 meteors, H-series finishers / any big moment scored ≥ 2 (F03's feed)
    on('meteorImpact', (e) => this.tryAuto(posOf(e), a().meteorRange));
    on('bigMoment', (e) => {
      const score = Number((e as { score?: unknown })?.score);
      if (score >= 2) this.tryAuto(posOf(e), a().range);
    });
    // X04 / D07: detonating charges while bullet time is on → freeze-frame on the first flash
    on('detonate', () => {
      if (this.on && !this.frozen) this.armDetonate = 3;
    });
    // reset keeps bullet time (a player choice) but clears the automatic dips
    on('carReset', () => this.endAuto(true));
    on('planeSpawned', () => this.endAuto(true));
    on('stateChanged', (e) => {
      const to = (e as { to?: string }).to;
      if (to !== 'driving') this.chip.closeSheet(); // never leave gameplay input blocked behind the pad sheet
      if (to === 'menu' || to === 'garage' || to === 'title') this.release();
    });
    on('originShift', (e) => {
      const d = (e as { delta?: THREE.Vector3 }).delta;
      if (d) this.ghosts.shift(d.x, d.z);
    });
    on('qualityChanged', () => {
      this.ghosts.onQuality();
      this.grade.onQuality();
    });
  }

  private onFlash(): void {
    if (this.armDetonate < 0) return;
    this.armDetonate = -1;
    this.hitStop(this.cfg.detonateFreeze);
  }

  /** Alt + wheel while bullet time is on: speed 0..50 %. Captured before the camera zoom / weapon cycling. */
  private bindWheel(): void {
    const wheel = (e: WheelEvent) => {
      if (!e.altKey || !this.on || this.ctx.game.state !== 'driving') return;
      e.preventDefault();
      e.stopPropagation();
      this.altUsed = true;
      const dir = e.deltaY < 0 ? 1 : -1;
      const base = this.frozen ? 0 : this.target;
      this.setSpeed(base + dir * this.cfg.wheelStep, true);
      this.ctx.events.emit('toast', { text: this.frozen ? '⏱ Frozen' : `⏱ ${pct(this.target)}`, ms: 600 });
    };
    // a lone Alt release would focus the browser menu (Windows): swallow it when we used it for the wheel
    const keyup = (e: KeyboardEvent) => {
      if ((e.code === 'AltLeft' || e.code === 'AltRight') && this.altUsed) {
        e.preventDefault();
        this.altUsed = false;
      }
    };
    window.addEventListener('wheel', wheel, { capture: true, passive: false });
    window.addEventListener('keyup', keyup, true);
    this.domCleanup.push(() => {
      window.removeEventListener('wheel', wheel, { capture: true });
      window.removeEventListener('keyup', keyup, true);
    });
  }

  // ─────────────────────────────── gca (registered in index.ts) ───────────────────────────────
  /** gca.json().features.slowmo */
  json(): Record<string, unknown> {
    return {
      on: this.on,
      frozen: this.frozen,
      scale: this.frozen ? 0 : this.target,
      current: +this.current.toFixed(4),
      effective: +this.effective.toFixed(4),
      auto: this.auto,
      autoActive: this.autoActive,
      autoCount: this.autoCount,
      hitStop: this.hitStopLeft > 0,
      ghosts: this.ghosts.count,
    };
  }

  /** G14 bookmark line ('' = nothing to save). */
  bookmark(): string {
    return this.on ? (this.frozen ? 'bullettime freeze' : `bullettime on ${this.target}`) : '';
  }

  cmdBulletTime(args: string[]): string {
    const a0 = args[0] ?? '';
    const num = (s: string | undefined) => {
      const n = parseFloat(s ?? '');
      return Number.isFinite(n) ? n : NaN;
    };
    if (a0 === 'off' || a0 === 'stop') {
      this.stop();
      return `bullet time off (back to full speed over ${this.cfg.rampOut} s)`;
    }
    if (a0 === 'freeze' || a0 === 'frozen' || a0 === 'stopall') {
      const s = num(args[1]);
      this.freeze(Number.isFinite(s) ? Math.min(60, Math.max(0.05, s)) : undefined);
      return Number.isFinite(s)
        ? `time frozen for ${s} s (real time), then back to ${this.freezeRestore?.on ? `bullet time ${pct(this.target)}` : 'full speed'}`
        : 'time frozen (the camera still moves; `wait` does not advance while frozen: use "bullettime freeze 2" or "bullettime off")';
    }
    if (a0 === 'auto') return this.cmdAuto(args.slice(1));
    let s = num(a0 === 'on' || a0 === 'speed' || a0 === 'scale' ? args[1] : a0);
    if (Number.isFinite(s) && s > 1) s /= 100; // "bullettime on 10" = 10 %
    if (a0 === '' && !Number.isFinite(s)) {
      this.toggle();
      return this.on ? `bullet time on ×${this.target}` : 'bullet time off';
    }
    if (a0 !== 'on' && a0 !== 'speed' && a0 !== 'scale' && !Number.isFinite(s)) return 'error: bullettime on|off [scale 0..0.5] · bullettime freeze [seconds]';
    if (Number.isFinite(s)) {
      if (s <= 0) {
        this.freeze();
        return 'time frozen';
      }
      this.start(clamp(s, 0.01, this.cfg.maxScale));
    } else this.start();
    return `bullet time on ×${this.target.toFixed(2)} (ramping in over ${this.cfg.rampIn} s)`;
  }

  cmdAuto(args: string[]): string {
    const a0 = args[0] ?? '';
    const on = a0 === 'on' ? true : a0 === 'off' ? false : !this.auto;
    this.setAuto(on);
    return on
      ? 'auto slow-mo on: huge moments slow the game down for a moment'
      : 'auto slow-mo off: the game never slows down on its own (blasts, waves, dams, crashes, replays); slowmo, bullettime and timescale still work';
  }
}
