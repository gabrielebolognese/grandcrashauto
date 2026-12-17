import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { FeatureSave } from '../../core/Save';
import { LoopRunner, type LoopSettings } from '../../replay/loops/LoopRunner';
import { LOOPS } from './config';
import { TimeLoopsSound } from './Sound';
import { TimeLoopsView } from './View';

/** ctx.features.timeloops */
export interface TimeLoopsApi {
  readonly takes: readonly { id: number; playable: string; name: string; seconds: number; knocked: string; muted: boolean; solo: boolean }[];
  readonly recording: boolean;
  readonly looping: boolean;
  startTake(): string;
  endTake(): string;
  loop(watch?: boolean): string;
  clear(): string;
  remove(i: number): string;
  mute(i: number, on?: boolean): string;
  solo(i: number): string;
}

const ACTION = 'timeloops.take';
const HOLD_S = 0.6;

/**
 * T2-N03 · Time loops (feature 'timeloops'): be your own stunt crew. `,` starts a take (rewind smear, 3-2-1 with your
 * past takes frozen at their start poses, GO: they all roll, you record), `,` again ends it, hold `,` = loop (rewind,
 * everything plays again). Past selves ride their recorded lines as REAL vehicles / planes / people and go fully
 * physical the moment anything knocks them off (src/replay/loops). Pad: the END TAKE offer on the director's context
 * button (DIRECTOR), the rest in GOD → Time → Time loops. Phone: ● REC in the god menu, the red STOP / ⟲ chip.
 */
export class TimeLoops implements FeatureSystem, TimeLoopsApi {
  readonly name = 'timeloops';
  readonly runner: LoopRunner;
  readonly view: TimeLoopsView;
  private readonly sound: TimeLoopsSound;
  private save: FeatureSave<LoopSettings> | null = null;
  readonly settings: LoopSettings;
  private chip: HudButtonHandle | null = null;
  private down = false;
  private fired = false;
  private offerT = 0;
  private offered = false;
  private chipSig = -1;

  constructor(private readonly ctx: GameContext) {
    this.settings = { keep: true, world: true, paradox: true, length: LOOPS.length };
    this.runner = new LoopRunner(ctx, this.settings);
    this.sound = new TimeLoopsSound(ctx);
    this.view = new TimeLoopsView(ctx, this.runner, this.sound, { run: (c) => this.runText(c) });
    this.runner.view = this.view;
    ctx.input.registerAction(ACTION, { label: 'Time loops: start / end a take (hold = loop)', keys: ['Comma'], touch: 'chip', modes: 'all' });
    this.chip = ctx.ui.addButton({
      id: 'timeloops.chip', slot: 'chip', label: 'STOP', icon: '●', modes: 'all', priority: 5, touchOnly: true, longPressMs: 600,
      visible: () => this.runner.recording || this.runner.phase !== 'idle' || this.runner.takes.length > 0,
      active: () => this.runner.recording,
      onPress: () => this.toast(this.chipTap()),
      onLongPress: () => this.toast(this.runner.recording || !this.runner.takes.length ? this.startTake() : this.loop(false)),
    });
  }

  // ─────────────────────────────── API ───────────────────────────────
  get takes(): TimeLoopsApi['takes'] {
    return this.runner.takes.map((t) => ({ id: t.id, playable: t.playable, name: t.look.name, seconds: +t.seconds.toFixed(2), knocked: t.knocked, muted: t.muted, solo: t.solo }));
  }
  get recording(): boolean {
    return this.runner.recording;
  }
  get looping(): boolean {
    return this.runner.looping;
  }
  startTake(): string {
    return this.runner.startTake();
  }
  endTake(): string {
    return this.runner.endTake();
  }
  loop(watch = false): string {
    return this.runner.loop(watch);
  }
  clear(): string {
    return this.runner.clear();
  }
  remove(i: number): string {
    return this.runner.remove(i);
  }
  mute(i: number, on?: boolean): string {
    return this.runner.mute(i, on);
  }
  solo(i: number): string {
    return this.runner.solo(i);
  }

  setting<K extends keyof LoopSettings>(k: K, v: LoopSettings[K]): void {
    this.settings[k] = v;
    this.save?.update((d) => (d[k] = v));
  }

  private chipTap(): string {
    const r = this.runner;
    if (r.recording) return r.endTake();
    if (r.phase === 'countdown' || r.phase === 'rewind') return r.endTake();
    return r.takes.length ? r.loop(false) : r.startTake();
  }

  toast(text: string): void {
    if (!text) return;
    this.ctx.events.emit('toast', { text: text.startsWith('error: ') ? `⟲ ${text.slice(7)}` : `⟲ ${text}`, ms: 2400 });
  }

  /** The take list's buttons and the god cards speak the command language. */
  runText(cmd: string): string {
    const words = cmd.trim().toLowerCase().split(/\s+/);
    if (words[0] === 'loops') words.shift();
    return this.command(words);
  }

  command(args: string[]): string {
    const r = this.runner;
    const sub = args[0] ?? 'status';
    const n = Number(args[1]);
    const idx = Number.isFinite(n) ? Math.round(n) - 1 : -1;
    const onOff = (v: string | undefined, cur: boolean) => (v === 'on' || v === 'true' || v === '1' ? true : v === 'off' || v === 'false' || v === '0' ? false : !cur);
    switch (sub) {
      case 'status':
        return JSON.stringify(this.json());
      case 'take':
      case 'rec':
      case 'record':
      case 'start':
        return r.recording ? r.endTake() : r.startTake();
      case 'end':
      case 'stop':
      case 'cut':
        return r.endTake();
      case 'go':
      case 'loop':
      case 'again':
      case 'play':
        return r.loop(false);
      case 'watch':
        return r.loop(true);
      case 'list': {
        if (!r.takes.length) return 'no takes (loops take, drive, loops end)';
        return r.takes.map((t, i) => `T${i + 1} ${t.look.name} (${t.playable}) ${t.seconds.toFixed(1)} s${t.muted ? ' muted' : ''}${t.solo ? ' solo' : ''}${t.knocked ? ` · last loop: ${t.knocked}` : ''}`).join('\n');
      }
      case 'clear':
        return r.clear();
      case 'remove':
      case 'delete':
        return r.remove(idx);
      case 'mute':
        return r.mute(idx, args[2] === undefined ? undefined : onOff(args[2], false));
      case 'solo':
        return r.solo(idx);
      case 'keep': {
        const v = onOff(args[1], this.settings.keep);
        this.setting('keep', v);
        return `keep my spot ${v ? 'on (new takes start where you are)' : 'off (new takes start beside take 1)'}`;
      }
      case 'world': {
        const v = onOff(args[1], this.settings.world);
        this.setting('world', v);
        return `rewind the world too: ${v ? 'on (buildings, glass and wrecks heal every loop)' : 'off (the chaos piles up)'}`;
      }
      case 'paradox': {
        const v = onOff(args[1], this.settings.paradox);
        this.setting('paradox', v);
        return `paradox ${v ? 'on' : 'off'}`;
      }
      case 'length': {
        if (!Number.isFinite(n)) return `take length ${this.settings.length} s (10–${LOOPS.maxSeconds})`;
        const v = Math.round(Math.min(LOOPS.maxSeconds, Math.max(10, n)));
        this.setting('length', v);
        return `takes last up to ${v} s`;
      }
      case 'panel':
      case 'menu':
        return this.view.togglePanel(args[1] === undefined ? undefined : onOff(args[1], false)) ? 'take list open' : 'take list closed';
      default:
        return `error: unknown "loops ${sub}". ${'loops take | end | go | watch | list | clear | remove N | mute N | solo N | keep | world | length S | paradox | panel'}`;
    }
  }

  json(): Record<string, unknown> {
    const r = this.runner;
    return {
      takes: r.takes.map((t, i) => ({ id: i + 1, playable: t.playable, seconds: +t.seconds.toFixed(2), knocked: t.knocked || null, muted: t.muted, solo: t.solo })),
      recording: r.recording,
      looping: r.looping,
      phase: r.phase,
      t: +r.t.toFixed(2),
      rec: r.recording ? +r.rec.time.toFixed(2) : null,
      selves: r.selves.map((s) => ({ take: r.takes.indexOf(s.take) + 1, state: s.state, why: s.why || null })),
      settings: { ...this.settings },
      stats: { ...r.stats },
      kb: Math.round(r.takes.reduce((a, t) => a + t.bytes, 0) / 1024),
    };
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    this.save = this.ctx.save.feature<LoopSettings>('timeloops', { keep: true, world: true, paradox: true, length: LOOPS.length });
    Object.assign(this.settings, this.save.data);
    this.runner.init();
    this.view.init();
  }

  fixedUpdate(dt: number): void {
    this.runner.fixedUpdate(dt);
  }

  postStep(dt: number): void {
    this.runner.postStep(dt);
  }

  update(dt: number): void {
    this.readKey();
    this.runner.update(dt, this.ctx.engine.realDt);
  }

  uiUpdate(realDt: number): void {
    this.runner.uiUpdate(realDt);
    this.view.frame();
    this.offerEnd(realDt);
    const r = this.runner;
    const sig = (r.recording ? 1 : 0) + (r.phase === 'idle' ? 2 : r.phase === 'run' ? 4 : 6) + r.takes.length * 8;
    if (sig !== this.chipSig && this.chip) {
      this.chipSig = sig;
      this.chip.setLabel(r.recording ? 'STOP' : r.phase === 'idle' ? `LOOP ${r.takes.length}` : r.phase === 'run' ? 'TAKE' : '…');
      this.chip.setIcon(r.recording ? '■' : r.phase === 'idle' ? '⟲' : '●');
    }
  }

  /** `,`: tap = start / end a take, hold 0.6 s = loop. */
  private readKey(): void {
    const input = this.ctx.input;
    if (input.pressed(ACTION)) {
      this.down = true;
      this.fired = false;
    }
    if (!this.down) return;
    if (input.held(ACTION)) {
      if (!this.fired && input.heldFor(ACTION) >= HOLD_S) {
        this.fired = true;
        this.toast(this.loop(false));
      }
      return;
    }
    this.down = false;
    input.released(ACTION);
    if (!this.fired) this.toast(this.runner.recording ? this.endTake() : this.startTake());
  }

  /** Pad: while recording, the director's context button offers END TAKE (DIRECTOR / O / a tap run it). */
  private offerEnd(realDt: number): void {
    const dir = this.ctx.director;
    if (!dir?.offer) return;
    if (this.runner.recording) {
      if ((this.offerT -= realDt) > 0) return;
      this.offerT = 0.25;
      this.offered = true;
      dir.offer({ id: 'timeloops.end', label: 'END TAKE', icon: '■', seconds: 0.6, run: () => this.endTake() });
    } else if (this.offered) {
      this.offered = false;
      dir.offer(null, 'timeloops.end');
    }
  }

  dispose(): void {
    this.runner.dispose();
    this.view.dispose();
    this.chip?.remove();
    this.chip = null;
  }
}
