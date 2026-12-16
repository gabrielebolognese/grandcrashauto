import { CONFIG } from '../../config';
import type { FeatureSystem } from '../../game/features';
import type { GameContext, PlayerMode } from '../../game/contracts';
import type { Replay } from '../../replay/Replay';
import { ANGLES, type Angle } from '../../replay/AutoEdit';
import type { TapeEvent } from '../../replay/Tracks';
import { exportSupported, shareOrDownload } from '../../replay/Export';
import { PAD } from '../../core/padMap';
import './replay2.css';

export type AutoMode = 'off' | 'director' | 'on';

/** Modes that get the post-crash REPLAY prompt (planes keep the classic 🎬 REPLAY button). */
const PROMPT_MODES: readonly PlayerMode[] = ['car', 'foot', 'hero', 'machine', 'ship'];

/**
 * F12 · Replay 2.0, the feature side (T2): the REPLAY prompt after a big moment (context button · Enter · pad
 * INTERACT, 6 s), the "Auto replay" setting (off / with the director's auto mode / after every big moment), the replay
 * HUD (● REPLAY tag, shot name, slow-mo, NEXT · SAVE · EXPORT · ✕, tap anywhere skips on phones), keys while it plays
 * (C next · Space / Esc skip · S save · E export; pad CAM / INTERACT / SPECIAL1 / SPECIAL2), the freeze-frame title
 * card, the export (record → share / download) and the blend back (the rig's late pass, order 101).
 */
export class Replay2Feature implements FeatureSystem {
  readonly name = 'replay2';
  private readonly save: { data: { auto: AutoMode }; update(fn: (d: { auto: AutoMode }) => void): void };
  private root: HTMLDivElement | null = null;
  private uiRoot: HTMLElement | null = null;
  private wasOn = false;
  private tagEl: HTMLDivElement | null = null;
  private cardEl: HTMLDivElement | null = null;
  private savedBtn: HTMLButtonElement | null = null;
  private exportBtn: HTMLButtonElement | null = null;
  private shareEl: HTMLDivElement | null = null;
  private recEl: HTMLDivElement | null = null;
  private cleanups: (() => void)[] = [];
  private seen: TapeEvent | null = null;
  private promptUntil = -1;
  private autoAt = -1;
  private lastAuto = -1e9;
  private padPrev = 0;
  private lastTag = '';
  private lastCard = '';
  private uiT = 0;
  /** Last export (bytes), for the agent state; -1 = none yet. */
  exportBytes = -1;
  exportState: 'idle' | 'recording' | 'done' | 'failed' = 'idle';
  private lastBlob: Blob | null = null;

  constructor(private ctx: GameContext) {
    this.save = ctx.save.feature('replay2', { auto: 'director' as AutoMode });
    ctx.input.registerAction('replay2.prompt', {
      label: 'Watch the replay (after a big crash)',
      pad: ['INTERACT'],
      modes: PROMPT_MODES,
      when: () => this.promptUp,
    });
    ctx.ui.addButton({
      id: 'replay2.prompt', slot: 'context', label: 'Replay', icon: '🎬', modes: PROMPT_MODES, priority: 40,
      visible: () => this.promptUp,
      onPress: () => this.playNow(),
    });
  }

  get replay(): Replay {
    return this.ctx.replay as unknown as Replay;
  }

  get auto(): AutoMode {
    return this.save.data.auto;
  }

  setAuto(m: AutoMode): void {
    this.save.update((d) => (d.auto = m));
  }

  get promptUp(): boolean {
    return this.promptUntil > performance.now() && !this.ctx.replay.active && this.ctx.game.state === 'driving' && this.ctx.game.mode !== 'plane';
  }

  playNow(): boolean {
    this.promptUntil = -1;
    this.autoAt = -1;
    const r = this.ctx.replay;
    if (r.active) return true;
    if (!r.canReplay) return false;
    r.start();
    return r.active;
  }

  init(): void {
    const host = document.getElementById('ui-root') ?? document.body;
    this.uiRoot = document.getElementById('ui-root');
    const root = document.createElement('div');
    root.className = 'feat-rp2';
    root.dataset.feature = 'replay2';
    root.innerHTML =
      '<div class="rp2-tag"></div><div class="rp2-rec">● REC</div>' +
      '<div class="rp2-card"><div class="rp2-card-k">REPLAY</div><div class="rp2-card-name"></div><div class="rp2-card-stats"></div></div>' +
      '<div class="rp2-btns"><button class="rp2-b" data-a="next">⏭ NEXT</button><button class="rp2-b" data-a="save">💾 SAVE</button>' +
      '<button class="rp2-b" data-a="export">⬇ EXPORT</button><button class="rp2-b x" data-a="stop">✕</button></div>' +
      '<div class="rp2-share"><button class="rp2-b" data-a="share">📤 SHARE CLIP</button><button class="rp2-b x" data-a="unshare">✕</button></div>';
    host.append(root);
    this.root = root;
    this.tagEl = root.querySelector('.rp2-tag');
    this.cardEl = root.querySelector('.rp2-card');
    this.savedBtn = root.querySelector('[data-a=save]');
    this.exportBtn = root.querySelector('[data-a=export]');
    this.shareEl = root.querySelector('.rp2-share');
    this.recEl = root.querySelector('.rp2-rec');
    if (this.exportBtn && !exportSupported(this.ctx.engine.renderer.domElement)) this.exportBtn.style.display = 'none';
    const onDown = (e: PointerEvent) => {
      const b = (e.target as HTMLElement).closest?.('[data-a]') as HTMLElement | null;
      if (b) {
        e.stopPropagation();
        e.preventDefault();
        this.button(b.dataset.a ?? '');
        return;
      }
      // a tap anywhere else skips (touch only: a stray desktop click must not end the replay)
      if (e.pointerType === 'touch' && this.ctx.replay.active && !this.replay.exporting) this.ctx.replay.stop();
    };
    root.addEventListener('pointerdown', onDown);
    this.cleanups.push(() => root.removeEventListener('pointerdown', onDown));
    const onKey = (e: KeyboardEvent) => this.onKey(e);
    window.addEventListener('keydown', onKey, true);
    this.cleanups.push(() => window.removeEventListener('keydown', onKey, true));
  }

  private button(a: string): void {
    const r = this.ctx.replay;
    if (a === 'next') r.nextCam();
    else if (a === 'save') this.doSave();
    else if (a === 'export') void this.doExport();
    else if (a === 'stop') r.stop();
    else if (a === 'share') void this.share();
    else if (a === 'unshare') {
      this.lastBlob = null;
      this.shareEl?.classList.remove('on');
    }
  }

  private onKey(e: KeyboardEvent): void {
    if (e.repeat) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const r = this.ctx.replay;
    if (r.active && this.replay.auto.active) {
      let used = true;
      if (e.code === 'Space') r.stop();
      else if (e.code === 'KeyS') this.doSave();
      else if (e.code === 'KeyE') void this.doExport();
      else used = false;
      if (used) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    // Enter on the REPLAY prompt (core's 'skip' does nothing in these modes)
    if (e.code === 'Enter' && this.promptUp && this.ctx.input.enabled && this.playNow()) e.preventDefault();
  }

  doSave(): string {
    const n = this.ctx.replay.save?.() ?? -1;
    if (n < 0) {
      this.ctx.events.emit('toast', { text: 'Nothing to save yet: crash first', ms: 1500 });
      return 'error: nothing to save yet (crash first)';
    }
    this.ctx.events.emit('toast', { text: `💾 Replay saved (${n} this session) · replay saved ${n - 1} plays it`, ms: 1800 });
    return `replay saved: ${n}`;
  }

  async doExport(): Promise<string> {
    const r = this.ctx.replay;
    if (this.replay.exporting) return 'export already running';
    if (!r.exportClip || !exportSupported(this.ctx.engine.renderer.domElement)) {
      this.exportState = 'failed';
      return 'error: this browser cannot record the canvas';
    }
    this.exportState = 'recording';
    this.ctx.events.emit('toast', { text: '⬇ Recording the replay…', ms: 1400 });
    let blob: Blob | null = null;
    try {
      blob = await r.exportClip();
    } catch {
      blob = null;
    }
    if (!blob || !blob.size) {
      this.exportState = 'failed';
      this.ctx.events.emit('toast', { text: 'Export failed (nothing to replay?)', ms: 1600 });
      return 'error: export failed';
    }
    this.exportState = 'done';
    this.exportBytes = blob.size;
    this.lastBlob = blob;
    const mb = (blob.size / 1048576).toFixed(1);
    if (this.ctx.agent) return `exported ${blob.size} bytes`; // the video maker films the screen itself
    const touch = this.ctx.input.lastDevice === 'touch';
    if (touch) {
      // phones: the share sheet needs a fresh tap
      this.shareEl?.classList.add('on');
      this.ctx.events.emit('toast', { text: `🎬 Clip ready (${mb} MB): tap SHARE`, ms: 2200 });
    } else {
      void shareOrDownload(blob, this.fileName());
      this.ctx.events.emit('toast', { text: `⬇ Replay exported (${mb} MB WebM)`, ms: 2000 });
    }
    return `exported ${blob.size} bytes`;
  }

  private async share(): Promise<void> {
    const b = this.lastBlob;
    if (!b) return;
    const res = await shareOrDownload(b, this.fileName());
    if (res !== 'cancelled') {
      this.shareEl?.classList.remove('on');
      this.lastBlob = null;
    }
  }

  private fileName(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    return `grand-crash-replay-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.webm`;
  }

  // ─────────────────────────────── sim frames ───────────────────────────────
  update(): void {
    const { ctx } = this;
    const rp = this.replay;
    // a new moment: the prompt (6 s), and the auto replay when the setting says so
    const m = rp.tracks?.lastMoment ?? null;
    if (m && m !== this.seen) {
      this.seen = m;
      const R = CONFIG.replay;
      const now = performance.now();
      if (m.score >= R.promptMinScore && ctx.game.mode !== 'plane') {
        if (this.promptUntil < now) ctx.events.emit('toast', { text: '🎬 REPLAY: Enter · pad X · the 🎬 button', ms: 1600 });
        this.promptUntil = now + R.promptSeconds * 1000;
      }
      if (this.auto === 'on' && m.score >= R.autoMinScore && now - this.lastAuto > R.autoCooldown * 1000) this.autoAt = now + R.autoDelay * 1000;
    }
    if (ctx.input.pressed('replay2.prompt')) this.playNow();
    if (this.autoAt > 0 && performance.now() >= this.autoAt) {
      // let a director shot finish first
      if (ctx.director?.shot) this.autoAt = performance.now() + 400;
      else if (ctx.input.enabled && !ctx.replay.active) {
        this.autoAt = -1;
        this.lastAuto = performance.now();
        if (ctx.replay.startAuto?.()) this.promptUntil = -1;
      } else this.autoAt = -1;
    }
    // the blend back after a replay (the rig's late pass; the director calls it first when it is on)
    ctx.cameraRig.lateUpdate?.();
  }

  // ─────────────────────────────── every frame ───────────────────────────────
  uiUpdate(realDt: number): void {
    const r = this.ctx.replay;
    const a = this.replay.auto;
    const on = !!a?.active && r.active;
    if (on !== this.wasOn) {
      this.wasOn = on;
      this.uiRoot?.classList.toggle('rp2-on', on);
      this.root?.classList.toggle('on', on);
    }
    if (on) this.pollPad();
    else this.padPrev = 0;
    this.uiT += realDt;
    if (this.uiT < 0.1 && on) return;
    this.uiT = 0;
    if (!this.root) return;
    if (on) {
      const sp = r.speed;
      const tag = `● REPLAY · ${a.camName}${sp < 0.95 && a.phase === 'play' ? ` · ${sp < 0.15 ? '0.1' : sp.toFixed(2)}×` : ''}${a.savedIdx >= 0 ? ` · SAVED ${a.savedIdx + 1}` : ''}`;
      if (tag !== this.lastTag && this.tagEl) {
        this.lastTag = tag;
        this.tagEl.textContent = tag;
      }
      const c = a.phase === 'card' ? a.card : null;
      const ck = c ? `${c.name}|${c.topKmh}|${c.air}|${c.moment}` : '';
      if (ck !== this.lastCard && this.cardEl) {
        this.lastCard = ck;
        this.cardEl.classList.toggle('on', !!c);
        if (c) {
          (this.cardEl.querySelector('.rp2-card-name') as HTMLElement).textContent = c.name;
          const bits = [`TOP SPEED ${c.topKmh} km/h`];
          if (c.air >= 0.3) bits.push(`AIRTIME ${c.air.toFixed(1)} s`);
          bits.push(c.moment.toUpperCase());
          (this.cardEl.querySelector('.rp2-card-stats') as HTMLElement).textContent = bits.join('  ·  ');
        }
      }
      const max = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches ? CONFIG.replay.savedMaxPhone : CONFIG.replay.savedMax;
      if (this.savedBtn) this.savedBtn.textContent = `💾 SAVE ${r.saved ?? 0}/${max}`;
    }
    const rec = this.replay.exporting;
    this.root.classList.toggle('exporting', rec);
    this.recEl?.classList.toggle('on', rec);
  }

  /** Raw pad edges during a replay: INTERACT skip, SPECIAL1 save, SPECIAL2 export (CAM = Game's next camera). */
  private pollPad(): void {
    const pads = navigator.getGamepads?.() ?? [];
    let g: Gamepad | null = null;
    for (const p of pads) if (p && p.connected) {
      g = p;
      break;
    }
    if (!g) return;
    const down = (i: number) => (g!.buttons[i]?.value ?? 0) > 0.5;
    const bits = (down(PAD.INTERACT) ? 1 : 0) | (down(PAD.SPECIAL1) ? 2 : 0) | (down(PAD.SPECIAL2) ? 4 : 0);
    const edge = bits & ~this.padPrev;
    this.padPrev = bits;
    if (!edge) return;
    if (edge & 1) this.ctx.replay.stop();
    else if (edge & 2) this.doSave();
    else if (edge & 4) void this.doExport();
  }

  // ─────────────────────────────── commands / state ───────────────────────────────
  cmd(args: string[]): string {
    const r = this.ctx.replay;
    const w = args[0] ?? '';
    switch (w) {
      case '':
      case 'start':
      case 'play':
        if (r.active) return `replay already playing (${r.camName})`;
        if (!r.canReplay) return 'error: nothing to replay yet (crash first)';
        r.start();
        return `replay ${this.replay.auto.active ? `auto: ${this.replay.auto.camName} (key moment ${this.replay.auto.key?.kind ?? '?'})` : 'classic'}`;
      case 'next':
        r.nextCam();
        return `replay next: ${r.camName}`;
      case 'closer':
        if (!this.replay.auto.active) return 'error: no auto replay playing';
        r.nextCam();
        r.nextCam();
        return 'replay closer';
      case 'restart':
        r.restart();
        return 'replay restart';
      case 'stop':
      case 'exit':
      case 'skip':
        r.stop();
        return 'replay stop';
      case 'auto': {
        const v = args[1];
        if (v === 'on' || v === 'off' || v === 'director') this.setAuto(v);
        else if (v) return 'error: replay auto on|off|director';
        return `replay auto ${this.auto}`;
      }
      case 'quick':
        return r.startAuto?.({ seconds: 4 }) ? 'replay quick' : 'error: nothing to replay yet (crash first)';
      case 'angle': {
        const a = args[1] as Angle;
        if (!(ANGLES as readonly string[]).includes(a) && a !== ('classic' as string)) return `error: replay angle ${ANGLES.join('|')}|classic`;
        if ((a as string) === 'classic') {
          if (this.replay.auto.active) r.stop();
          return 'replay angle classic: planes only (the classic passes play after a plane crash)';
        }
        if (this.replay.auto.active) {
          this.replay.setAngle(a);
          return `replay angle ${a}`;
        }
        return r.startAuto?.({ angle: a }) ? `replay angle ${a}` : 'error: nothing to replay yet (crash first)';
      }
      case 'save':
        return this.doSave();
      case 'saved': {
        const n = Number(args[1] ?? r.saved ?? 0);
        if (!args[1]) return `replay saved: ${r.saved ?? 0}`;
        const i = Number.isFinite(n) ? Math.max(0, Math.floor(n) - 1) : 0;
        return r.startAuto?.({ saved: i }) ? `replay saved ${i + 1}` : `error: no saved replay ${i + 1} (${r.saved ?? 0} saved)`;
      }
      case 'export':
        if (this.ctx.engine.filming) return 'error: replay export works in live play only (the recorder already films frames)';
        void this.doExport();
        return 'replay export started (≈ 10 s; gca.json().features.replay2.export shows the result)';
      default:
        return 'error: replay [next|closer|restart|stop|quick|save|saved N|export|auto on|off|director|angle <a>]';
    }
  }

  json(): unknown {
    const rp = this.replay;
    const a = rp.auto;
    const k = a.active ? a.key : null;
    const live = !a.active ? (rp.tracks?.lastMoment ?? null) : null;
    return {
      canReplay: this.ctx.replay.canReplay,
      active: this.ctx.replay.active,
      mode: a.active ? 'auto' : this.ctx.replay.active ? 'classic' : null,
      shot: this.ctx.replay.active ? this.ctx.replay.camName : null,
      angle: a.active ? a.angle : null,
      speed: Math.round(this.ctx.replay.speed * 100) / 100,
      keyMoment: k ? { kind: k.kind, t: Math.round((k.t - a.t0) * 10) / 10 } : live ? { kind: live.kind, score: Math.round(live.score * 100) / 100 } : null,
      saved: this.ctx.replay.saved ?? 0,
      auto: this.auto,
      prompt: this.promptUp,
      export: this.exportState === 'idle' ? null : { state: this.exportState, bytes: this.exportBytes },
    };
  }

  dispose(): void {
    for (const c of this.cleanups) c();
    this.cleanups = [];
    this.root?.remove();
    this.root = null;
    document.getElementById('ui-root')?.classList.remove('rp2-on');
  }
}
