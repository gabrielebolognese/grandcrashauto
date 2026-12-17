import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { Rewinder, type RewindSettings } from '../../replay/rewind/Rewinder';
import { firstPad } from '../slowmo/pad';
import { REWIND } from './config';
import { RewindView } from './View';

export const ACTION = 'rewind.hold';

export interface RewindApi {
  /** Rewinding right now. */
  readonly holding: boolean;
  /** Seconds back from now (while holding). */
  readonly cursor: number;
  /** Seconds stored (how far back you can go). */
  readonly stored: number;
  readonly speed: number;
  /** Start rewinding (held until stop()). speed = fixed rewind speed (default: the 1× → 4× ramp). */
  start(speed?: number): string;
  /** Let go: branch = the world resumes from the cursor; false = back to the present. */
  stop(branch?: boolean): void;
  /** Scrub to `secondsBack` and hold there (branch = let go when it gets there). */
  to(secondsBack: number, branch?: boolean): string;
  readonly echo: boolean;
}

/**
 * T2-N05 · Rewind (feature side): input (hold `.` / pad REWIND / the ⏪ chip; wheel / RMB / R / right stick / finger
 * slide while held), settings, the HUD, commands. Engine: src/replay/rewind/.
 */
export class RewindFeature implements FeatureSystem, RewindApi {
  readonly name = 'rewind';
  readonly rw: Rewinder;
  readonly view: RewindView;
  private readonly save;
  private chip: HudButtonHandle | null = null;
  /** Held by a command (`rewind hold` / `rewind to`) until `rewind stop`. */
  private cmdHold = false;
  /** `rewind N`: held until the cursor gets there (the rewinder branches by itself). */
  private autoHold = false;
  private fixedSpeed = 0;
  /** RMB branched while `.` is still down: ignore the hold until it is released. */
  private swallow = false;
  private refusedToast = false;
  private touchDown = false;
  private touchX = 0;
  private padY = false;
  private chipT = 0;
  private readonly offs: (() => void)[] = [];
  private readonly pidRec: number;
  private readonly pidScrub: number;

  constructor(private readonly ctx: GameContext) {
    this.save = ctx.save.feature<RewindSettings>('rewind', { length: REWIND.length, world: true, echo: true });
    const s = this.save.data;
    const settings: RewindSettings = {
      length: clampLen(Number(s.length) || REWIND.length),
      world: s.world !== false,
      echo: s.echo !== false,
    };
    this.rw = new Rewinder(ctx, REWIND, settings);
    this.pidRec = ctx.perf.id('rewind.record');
    this.pidScrub = ctx.perf.id('rewind.scrub');
    this.view = new RewindView(ctx);
    ctx.input.registerAction(ACTION, {
      label: 'Rewind (hold; release = resume)',
      keys: ['Period'],
      pad: ['REWIND'],
      touch: 'chip',
      modes: 'all',
      kind: 'hold',
      ui: true,
    });
  }

  init(): void {
    const { ctx } = this;
    this.rw.init();
    this.view.init();
    this.rw.onEdge = () => this.view.edge();
    this.rw.onBranch = (back) => this.view.branched(back);
    this.chip = ctx.ui.addButton({
      id: 'rewind.chip',
      slot: 'chip',
      label: '0s',
      icon: '⏪',
      modes: 'all',
      action: ACTION,
      priority: 6,
      touchOnly: true,
      visible: () => this.rw.holding || this.rw.stored >= REWIND.minStored,
      active: () => this.rw.holding,
    });
    const el = this.chip.el;
    const down = (e: PointerEvent) => {
      this.touchDown = true;
      this.touchX = e.clientX;
    };
    const move = (e: PointerEvent) => {
      if (!this.touchDown || !this.rw.holding) return;
      const dx = e.clientX - this.touchX;
      if (Math.abs(dx) < 12 && this.rw.mode !== 'stick') return;
      this.rw.mode = 'stick';
      this.rw.stick = Math.max(-1, Math.min(1, -dx / REWIND.slidePx));
    };
    const up = () => {
      this.touchDown = false;
    };
    el.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move, { passive: true });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    // while held: wheel = fine scrub, RMB = branch now, R = the oldest moment (window capture: before the camera / weapons)
    const wheel = (e: WheelEvent) => {
      if (!this.rw.holding || e.deltaY === 0) return;
      e.preventDefault();
      e.stopPropagation();
      this.rw.nudge(e.deltaY > 0 ? REWIND.wheelStep : -REWIND.wheelStep);
    };
    const mouse = (e: MouseEvent) => {
      if (!this.rw.holding || e.button !== 2) return;
      e.preventDefault();
      e.stopPropagation();
      this.branchNow();
    };
    const menu = (e: MouseEvent) => {
      if (this.rw.holding || this.swallow) e.preventDefault();
    };
    const key = (e: KeyboardEvent) => {
      if (!this.rw.holding || e.code !== 'KeyR' || e.repeat) return;
      e.preventDefault();
      e.stopPropagation();
      this.rw.toOldest();
    };
    window.addEventListener('wheel', wheel, { capture: true, passive: false });
    window.addEventListener('mousedown', mouse, { capture: true });
    window.addEventListener('contextmenu', menu, { capture: true });
    window.addEventListener('keydown', key, { capture: true });
    this.offs.push(
      () => el.removeEventListener('pointerdown', down),
      () => window.removeEventListener('pointermove', move),
      () => window.removeEventListener('pointerup', up),
      () => window.removeEventListener('pointercancel', up),
      () => window.removeEventListener('wheel', wheel, { capture: true }),
      () => window.removeEventListener('mousedown', mouse, { capture: true }),
      () => window.removeEventListener('contextmenu', menu, { capture: true }),
      () => window.removeEventListener('keydown', key, { capture: true }),
    );
  }

  private branchNow(): void {
    if (!this.rw.holding) return;
    this.cmdHold = false;
    this.autoHold = false;
    this.swallow = true;
    this.rw.stop(true);
  }

  update(dt: number): void {
    const { ctx } = this;
    const rw = this.rw;
    const rdt = ctx.engine.realDt;
    const inp = ctx.input;
    if (this.autoHold && !rw.holding) this.autoHold = false;
    const keyHeld = inp.held(ACTION);
    if (!keyHeld) {
      this.swallow = false;
      this.refusedToast = false;
    }
    const want = (keyHeld && !this.swallow) || this.cmdHold || this.autoHold;
    if (want && !rw.holding) {
      const why = rw.start();
      if (why) {
        if (!this.cmdHold && !this.refusedToast && ctx.game.state === 'driving') {
          this.refusedToast = true;
          ctx.events.emit('toast', { text: `⏪ ${why}`, ms: 1400 });
        }
        this.cmdHold = false;
      } else {
        this.view.started();
        this.padY = true;
      }
    } else if (!want && rw.holding) rw.stop(true);
    if (rw.holding) this.padScrub();
    const perf = ctx.perf;
    perf.begin(this.pidScrub);
    rw.update(rdt);
    perf.end(this.pidScrub);
    if (!rw.holding) {
      perf.begin(this.pidRec);
      rw.record(dt);
      perf.end(this.pidRec);
    }
    rw.updateEcho(dt);
  }

  /** Pad while held: right stick ← / → = fine scrub, Y = the oldest moment. */
  private padScrub(): void {
    const gp = firstPad();
    if (!gp) return;
    const rx = gp.axes[2] ?? 0;
    if (Math.abs(rx) > 0.22) {
      this.rw.mode = 'stick';
      this.rw.stick = -(rx - Math.sign(rx) * 0.22) / 0.78;
    } else if (this.rw.mode === 'stick' && !this.touchDown && this.fixedSpeed === 0) this.rw.stick = 0;
    const y = !!gp.buttons[3]?.pressed;
    if (y && !this.padY) this.rw.toOldest();
    this.padY = y;
  }

  uiUpdate(realDt: number): void {
    this.rw.lateUpdate();
    this.view.update(realDt, this.rw);
    this.chipT -= realDt;
    if (this.chipT < 0 && this.chip) {
      this.chipT = 0.5;
      const s = this.rw.holding ? this.rw.back : this.rw.stored;
      this.chip.setLabel(this.rw.holding ? `−${s.toFixed(1)}s` : `${Math.floor(s)}s`);
    }
  }

  toast(text: string): void {
    this.ctx.events.emit('toast', { text, ms: 1600 });
  }

  // ─────────────────────────────── API ───────────────────────────────
  get holding(): boolean {
    return this.rw.holding;
  }
  get cursor(): number {
    return this.rw.back;
  }
  get stored(): number {
    return this.rw.stored;
  }
  get speed(): number {
    return this.rw.speed;
  }
  get echo(): boolean {
    return this.rw.settings.echo;
  }

  start(speed?: number): string {
    this.fixedSpeed = speed && speed > 0 ? Math.min(REWIND.maxSpeed * 2, speed) : 0;
    const why = this.rw.start();
    if (why) return `error: ${why}`;
    this.rw.fixed = this.fixedSpeed;
    this.cmdHold = true;
    this.view.started();
    return '';
  }

  stop(branch = true): void {
    this.cmdHold = false;
    this.autoHold = false;
    this.fixedSpeed = 0;
    this.rw.stop(branch);
  }

  to(secondsBack: number, branch = false): string {
    const back = Math.max(0, secondsBack);
    const why = this.rw.start(back, branch);
    if (why) return `error: ${why}`;
    this.cmdHold = !branch;
    this.autoHold = branch;
    this.fixedSpeed = 0;
    this.view.started();
    return '';
  }

  setLength(s: number): number {
    const v = clampLen(s);
    this.rw.settings.length = v;
    this.save.update((d) => (d.length = v));
    return v;
  }
  setWorld(on: boolean): void {
    this.rw.settings.world = on;
    this.save.update((d) => (d.world = on));
  }
  setEcho(on: boolean): void {
    this.rw.settings.echo = on;
    this.save.update((d) => (d.echo = on));
    if (!on) this.rw.echo.stop();
  }

  json(): Record<string, unknown> {
    const rw = this.rw;
    return {
      holding: rw.holding,
      cursor: +rw.back.toFixed(2),
      stored: +rw.stored.toFixed(2),
      speed: +rw.speed.toFixed(2),
      bodies: rw.bodies,
      branches: rw.branches,
      lastBack: +rw.lastBack.toFixed(2),
      echo: rw.echo.active,
      length: rw.settings.length,
      world: rw.settings.world,
      capSeconds: rw.capSeconds,
    };
  }

  // ─────────────────────────────── command ───────────────────────────────
  command(args: string[]): string {
    const a = args[0] ?? '';
    const num = (w: string | undefined) => (w !== undefined && w !== '' && Number.isFinite(Number(w)) ? Number(w) : NaN);
    const n0 = num(a);
    if (a === '' || a === 'status') {
      const j = this.json();
      return `rewind: ${j.holding ? `rewinding −${j.cursor}s ×${j.speed}` : 'idle'} · stored ${j.stored}s of ${j.length}s · ${j.bodies} bodies · ${j.branches} branches · world ${j.world ? 'on' : 'off'} · echo ${j.echo ? 'playing' : this.rw.settings.echo ? 'on' : 'off'}`;
    }
    if (Number.isFinite(n0)) {
      const r = this.to(n0, true);
      return r || `rewinding ${n0}s, then the world branches`;
    }
    switch (a) {
      case 'hold': {
        const sp = args[1] === 'speed' ? num(args[2]) : num(args[1]);
        const r = this.start(Number.isFinite(sp) ? sp : undefined);
        return r || `rewinding${Number.isFinite(sp) ? ` at ${sp}×` : ' (1× → 4×)'} until \`rewind stop\``;
      }
      case 'stop':
      case 'release': {
        if (!this.rw.holding) return 'error: not rewinding';
        const nb = args[1] === 'nobranch' || args[1] === 'cancel';
        const back = this.rw.back;
        this.stop(!nb);
        return nb ? 'back to the present' : `branched ${back.toFixed(1)}s into the past`;
      }
      case 'to': {
        const s = num(args[1]);
        if (!Number.isFinite(s)) return 'error: rewind to <seconds back>';
        const r = this.to(s, false);
        return r || `scrubbing to −${s}s and holding there (\`rewind stop\` = branch)`;
      }
      case 'oldest': {
        if (!this.rw.holding) {
          const r = this.to(this.rw.stored, false);
          if (r) return r;
        }
        this.rw.toOldest();
        return 'at the oldest moment';
      }
      case 'length': {
        const s = num(args[1]);
        if (!Number.isFinite(s)) return 'error: rewind length 5|10|20';
        return `buffer ${this.setLength(s)}s`;
      }
      case 'world': {
        const on = args[1] !== 'off';
        this.setWorld(on);
        return on ? 'the whole world rewinds' : 'only you rewind (the world keeps its state)';
      }
      case 'echo': {
        const on = args[1] !== 'off';
        this.setEcho(on);
        return `echo ${on ? 'on' : 'off'}`;
      }
      case 'clear':
        this.rw.clear();
        return 'buffer cleared';
    }
    return `error: unknown rewind option "${a}"`;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.chip?.remove();
    this.chip = null;
    this.rw.dispose();
    this.view.dispose();
  }
}

function clampLen(s: number): number {
  return Math.max(2, Math.min(REWIND.maxSeconds, Math.round(s)));
}
