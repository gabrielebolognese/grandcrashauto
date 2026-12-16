import './codex.css';
import type { FeatureSave } from '../../core/Save';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type CodexEntry } from '../../game/registry';
import { h } from '../../ui/dom';
import { uiSound } from '../../ui/widgets';
import { CODEX } from './config';
import { installCoreEntries, liveScript } from './entries';
import { firstControl, liveRows } from './keys';
import { missingIds, type MissingId } from './missing';

export const CODEX_ACTION = 'god.codex';
const HOLD = 'codex.tour';

/** Saved per player: ctx.save.feature('codex', …). `seen` = entry ids known at the last visit (NEW badges). */
export interface CodexSave {
  seen: string[];
  /** The first boot marked everything there was as seen (NEW = added since). */
  seeded: boolean;
  tours: number;
}
const SAVE_DEFAULTS: CodexSave = { seen: [], seeded: false, tours: 0 };

export type Device = 'pc' | 'pad' | 'phone';

/** Public API (ctx.features.codex): the god menu's Codex tab and other features use it. */
export interface CodexApi {
  readonly touring: boolean;
  /** Bumps when a visit starts (the god menu rebuilds the tab's NEW badges). */
  readonly visits: number;
  /** Open the Codex (the god menu on its Codex tab), optionally on one entry's page. */
  open(id?: string): string;
  close(): void;
  /** Run an entry's TRY IT (closes the menu, sets the scene, caption with the main control). Returns the report. */
  tryIt(q: string, opts?: { fresh?: boolean }): string;
  tour(n?: number, seed?: number): string;
  /** ✨ WHAT'S NEW: the pages added since the last visit, played back to back. */
  tourNew(): string;
  /** NEW pages with a TRY IT scene a tour can play. */
  newScenes(): CodexEntry[];
  stopTour(why?: string): void;
  isNew(id: string): boolean;
  newCount(): number;
  /** The god menu shows the Codex tab (true) / left it or closed (false): NEW badges clear after a visit. */
  visit(on: boolean): void;
  missing(): MissingId[];
  entry(q: string): CodexEntry | undefined;
  device(): Device;
  /** The one control TRY IT captions for this device ("Hold Shift for turbo…"). */
  mainControl(e: CodexEntry, dev?: Device): string;
}

/** Deterministic 0..1 generator (mulberry32) for seeded tours. */
function rng(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** TRY IT scripts that open UI, toggle the screen or start another tour: never in a SURPRISE TOUR. */
const TOUR_SKIP = /\b(codex|tour|god|rec|record|bookmark|panel|menu|pause|map|surprise|keys|registry|fstate|places|help)\b/;

/**
 * G11 · The Codex: how to play everything. The pages are the god menu's Codex tab (G01 renders them: category list,
 * live keys, NEW badges, TRY IT); this system owns the rest: F1 / / / pad View+D↓ (`god.codex`, also while a menu
 * blocks input), the NEW bookkeeping (`save.feature('codex').seen`, cleared when a visit ends), TRY IT (closes the
 * menu, cancels the last demo's queued commands, runs the script through the normal teleport path, then a 2.5 s
 * caption with the one control to try) and the SURPRISE TOUR (n seeded scenes, a title card between them, slow-mo
 * on the big hit of each, any key / tap / pad button hands control back).
 */
export class Codex implements FeatureSystem, CodexApi {
  readonly name = 'codex';
  private store: FeatureSave<CodexSave>;
  private visiting = false;
  private baseline: Set<string> | null = null;
  private seenArr: string[] | null = null;
  private missV = -1;
  private missN = 0;
  private seenSet: Set<string> | null = null;
  visits = 0;
  private offs: (() => void)[] = [];
  // DOM (built on first use)
  private root: HTMLDivElement | null = null;
  private cap: { el: HTMLDivElement; k: HTMLElement; t: HTMLElement; c: HTMLElement } | null = null;
  private card: { el: HTMLDivElement; n: HTMLElement; ic: HTMLElement; tt: HTMLElement; p: HTMLElement; id: HTMLElement } | null = null;
  private chip: { el: HTMLDivElement; tx: HTMLElement; bar: HTMLElement } | null = null;
  private barPaused = false;
  // caption
  private capPending: { title: string; text: string; icon: string; waited: number } | null = null;
  private capT = 0;
  private lastTry = '';
  // tour
  private tourList: CodexEntry[] = [];
  private tourI = -1;
  private tourPhase: 'off' | 'intro' | 'card' | 'scene' | 'outro' = 'off';
  private tourT = 0;
  private tourSeed = 0;
  private tourHead = '';
  private tourAgain = '';
  private tourAge = 0;
  private hitDone = false;
  /** The tour itself is calling tryIt (a TRY IT from anywhere else stops the tour). */
  private fromTour = false;
  private padPrev: boolean[] = [];
  private listening = false;
  // slow-mo on the big hit (real time)
  private slowPhase: 'off' | 'in' | 'hold' | 'out' = 'off';
  private slowT = 0;
  private slowCur = 1;

  constructor(private ctx: GameContext) {
    this.store = ctx.save.feature<CodexSave>('codex', SAVE_DEFAULTS);
    ctx.input.registerAction(CODEX_ACTION, { label: 'Codex (how to play everything)', keys: ['F1', 'Slash'], pad: ['CODEX'], modes: 'all', ui: true });
  }

  init(): void {
    const { ctx } = this;
    installCoreEntries(ctx);
    // the first boot: everything that exists now is "seen" (NEW = what lands after)
    if (!this.store.data.seeded) {
      const ids = registry.codex().map((e) => e.id);
      this.store.update((d) => {
        d.seen = ids;
        d.seeded = true;
      });
    }
    const bus = ctx.events as unknown as { on(t: string, fn: (p: unknown) => void): () => void };
    for (const n of ['explosion', 'planeExplosion', 'planeBreak', 'bigMoment', 'meteorImpact', 'giantImpact', 'collapse.start']) {
      this.offs.push(bus.on(n, (p) => this.onBigHit(n, p)));
    }
    this.offs.push(
      ctx.events.on('stateChanged', ({ to }) => {
        if (this.tourPhase !== 'off' && to !== 'driving' && to !== 'paused') this.stopTour('menu');
      }),
    );
  }

  update(): void {
    /* everything runs in uiUpdate (real time) */
  }

  uiUpdate(realDt: number): void {
    const { ctx } = this;
    if (ctx.input.pressed(CODEX_ACTION)) this.onKey();
    if (this.capPending) this.stepCaptionWait(realDt);
    if (this.capT > 0) {
      this.capT -= realDt;
      if (this.capT <= 0) this.cap?.el.classList.remove('on');
    }
    if (this.tourPhase !== 'off') this.stepTour(realDt);
    if (this.slowPhase !== 'off') this.stepSlow(realDt);
  }

  /** F1 / / / View+D↓: open the Codex; on the Codex already = close; on another god-menu tab = switch to it. */
  private onKey(): void {
    const god = this.ctx.features.god;
    if (!god) return;
    if (this.tourPhase !== 'off') this.stopTour('key');
    if (god.isOpen && god.tab === 'codex') {
      uiSound('back');
      god.close();
      return;
    }
    const st = this.ctx.game.state;
    if (st === 'driving' || st === 'paused' || god.isOpen) this.open();
  }

  // ─────────────────────────────── CodexApi ───────────────────────────────
  get touring(): boolean {
    return this.tourPhase !== 'off';
  }

  open(id?: string): string {
    const god = this.ctx.features.god;
    if (!god) return 'error: the Codex lives in the god menu (?no=god turned it off)';
    if (id) {
      const e = this.entry(id);
      if (!e) return `error: no Codex entry "${id}" (codex lists them)`;
      return god.openCodex(e.id);
    }
    return god.openCodex();
  }

  close(): void {
    const god = this.ctx.features.god;
    if (god?.isOpen) god.close();
  }

  entry(q: string): CodexEntry | undefined {
    const s = String(q ?? '').trim().toLowerCase();
    if (!s) return undefined;
    const all = registry.codex();
    return (
      all.find((e) => e.id.toLowerCase() === s) ??
      all.find((e) => e.id.toLowerCase() === `core.${s}`) ??
      all.find((e) => e.title.toLowerCase() === s) ??
      all.find((e) => e.id.toLowerCase().split(/[.-]/).includes(s)) ??
      all.find((e) => e.title.toLowerCase().includes(s))
    );
  }

  device(): Device {
    const d = this.ctx.input.lastDevice;
    return d === 'gamepad' ? 'pad' : d === 'touch' ? 'phone' : 'pc';
  }

  tryIt(q: string, opts?: { fresh?: boolean }): string {
    const { ctx } = this;
    const e = this.entry(q);
    if (!e) return `error: no Codex entry "${q}" (codex lists them)`;
    const script = liveScript(ctx, e.id) ?? e.tryIt;
    if (!script) return `error: ${e.title} has no TRY IT demo`;
    if (this.tourPhase !== 'off' && !this.fromTour) this.stopTour('try');
    const god = ctx.features.god;
    if (god?.isOpen) god.close();
    if (ctx.game.state === 'paused') ctx.game.resume();
    else if (ctx.game.state !== 'driving') ctx.game.play();
    // a new demo replaces the last one: its queued commands ("wait 3; engine 2") must not fire into this scene
    if (opts?.fresh) ctx.commands.exec('cancel');
    this.lastTry = e.id;
    let rep = '';
    try {
      rep = ctx.commands.run(script);
    } catch (err) {
      rep = `error: ${(err as Error)?.message ?? err}`;
    }
    // (a script that started a tour — G11's own TRY IT — has the tour's cards instead of a caption)
    if (this.fromTour || this.tourPhase === 'off') this.queueCaption(e);
    ctx.events.emit('codex.tried', { id: e.id, script });
    return `TRY IT · ${e.title} (${e.id})\nscript: ${script}\n${rep}`;
  }

  isNew(id: string): boolean {
    if (!this.store.data.seeded) return false;
    return !this.base().has(id);
  }

  newCount(): number {
    if (!this.store.data.seeded) return 0;
    const base = this.base();
    let n = 0;
    for (const e of registry.codex()) if (!base.has(e.id)) n++;
    return n;
  }

  /** What counts as seen: the snapshot of this visit, else the saved list (Set cached per saved array). */
  private base(): Set<string> {
    if (this.baseline) return this.baseline;
    const arr = this.store.data.seen;
    if (arr !== this.seenArr || !this.seenSet) {
      this.seenArr = arr;
      this.seenSet = new Set(arr);
    }
    return this.seenSet;
  }

  visit(on: boolean): void {
    if (on === this.visiting) return;
    this.visiting = on;
    if (on) {
      this.baseline = new Set(this.store.data.seen);
      this.visits++;
      return;
    }
    // the visit ended: what was NEW is seen now (saved: a reload keeps the badges gone)
    const ids = registry.codex().map((e) => e.id);
    const prev = this.baseline;
    this.baseline = null;
    if (prev && ids.every((id) => prev.has(id))) return;
    this.store.update((d) => {
      const s = new Set(d.seen);
      for (const id of ids) s.add(id);
      d.seen = [...s];
    });
  }

  missing(): MissingId[] {
    return missingIds();
  }

  /** Agent state reads it often (debug panel): cached per registry version. */
  private missingCount(): number {
    const v = registry.version;
    if (v !== this.missV) {
      this.missV = v;
      this.missN = missingIds().length;
    }
    return this.missN;
  }

  // ─────────────────────────────── caption ───────────────────────────────
  /** The main control of an entry for this device: its caption, else its first live key, else its first control. */
  mainControl(e: CodexEntry, dev: Device = this.device()): string {
    const c = e.caption?.[dev];
    if (c) return c;
    const rows = liveRows(e, this.ctx.input).filter((r) => !r.missing);
    const r = rows[0];
    if (r) {
      const how = dev === 'pad' ? r.pad.join(' / ') : dev === 'phone' ? r.phone : r.pc.join(' / ');
      if (how) return `${r.hold ? 'Hold' : 'Press'} ${how}: ${r.label}`;
    }
    return firstControl(e.controls?.[dev]) || firstControl(e.controls?.pc) || e.pitch;
  }

  private queueCaption(e: CodexEntry): void {
    this.capPending = { title: e.title, text: this.mainControl(e), icon: e.icon ?? '', waited: 0 };
  }

  /** The caption waits for the warp to land (G02's cover owns the screen until then). */
  private stepCaptionWait(dt: number): void {
    const p = this.capPending!;
    p.waited += dt;
    const busy = !!this.ctx.features.teleport?.busy;
    if (busy && p.waited < CODEX.captionMaxWaitS) return;
    if (p.waited < 0.35) return; // one beat after the scene starts
    this.capPending = null;
    const cap = this.ensureCap();
    cap.k.textContent = this.tourPhase !== 'off' ? `SURPRISE TOUR · ${this.tourI + 1} / ${this.tourList.length}` : 'TRY IT';
    cap.t.textContent = `${p.icon ? `${p.icon} ` : ''}${p.title}`;
    cap.c.textContent = p.text;
    cap.el.classList.remove('on');
    void cap.el.offsetWidth; // restart the slide-in
    cap.el.classList.add('on');
    this.capT = Math.max(0.5, Number(CODEX.captionMs) / 1000 || 2.5);
  }

  // ─────────────────────────────── DOM ───────────────────────────────
  private ensureRoot(): HTMLDivElement {
    if (this.root) return this.root;
    this.root = h('div', { class: 'feat-codex', 'data-feature': 'codex', 'aria-hidden': 'true' });
    (document.getElementById('ui-root') ?? document.body).append(this.root);
    return this.root;
  }

  private ensureCap(): NonNullable<Codex['cap']> {
    if (this.cap) return this.cap;
    const k = h('span', { class: 'cx-k' });
    const t = h('b', { class: 'cx-t' });
    const c = h('span', { class: 'cx-c' });
    const el = h('div', { class: 'cx-cap' }, k, t, c);
    this.ensureRoot().append(el);
    return (this.cap = { el, k, t, c });
  }

  private ensureCard(): NonNullable<Codex['card']> {
    if (this.card) return this.card;
    const n = h('div', { class: 'cx-n' });
    const ic = h('div', { class: 'cx-ic' });
    const tt = h('div', { class: 'cx-tt' });
    const p = h('div', { class: 'cx-p' });
    const id = h('div', { class: 'cx-id' });
    const el = h('div', { class: 'cx-card' }, h('div', { class: 'cx-band' }, n, ic, tt, p, id));
    this.ensureRoot().append(el);
    return (this.card = { el, n, ic, tt, p, id });
  }

  private ensureChip(): NonNullable<Codex['chip']> {
    if (this.chip) return this.chip;
    const tx = h('span', { class: 'cx-tx' });
    const bar = h('i', { class: 'cx-bar' });
    const el = h('div', { class: 'cx-tour' }, tx, bar);
    this.ensureRoot().append(el);
    return (this.chip = { el, tx, bar });
  }

  // ─────────────────────────────── SURPRISE TOUR ───────────────────────────────
  /** Entries a tour can play (a scene that does not open UI or start another tour). */
  private tourable(e: CodexEntry): boolean {
    return !!e.tryIt && e.id !== 'G11' && e.category !== 'Debug' && !TOUR_SKIP.test(e.tryIt.toLowerCase());
  }

  newScenes(): CodexEntry[] {
    if (!this.store.data.seeded) return [];
    return registry.codex().filter((e) => this.isNew(e.id) && this.tourable(e));
  }

  tour(n?: number, seed?: number): string {
    const count = Math.max(1, Math.min(20, Math.round(Number.isFinite(n) ? n! : Number(CODEX.tourDefault) || 5)));
    const s = Number.isFinite(seed) ? Math.floor(Math.abs(seed!)) : 1 + Math.floor(Math.random() * 99999);
    // sorted first: the seed picks the same scenes whatever order the features registered in
    const pool = registry.codex().filter((e) => this.tourable(e)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (!pool.length) return 'error: no Codex entry has a TRY IT scene yet';
    const r = rng(s * 2654435761 + 17);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      const t = pool[i];
      pool[i] = pool[j];
      pool[j] = t;
    }
    const list = pool.slice(0, Math.min(count, pool.length));
    return this.startTour(list, s, {
      head: `SURPRISE TOUR · seed ${s}`,
      icon: '🎬',
      title: `${list.length} scene${list.length > 1 ? 's' : ''}, hands off`,
      text: 'A self-running trailer of the whole game. Any key, tap or button takes the controls back.',
      again: `codex tour ${list.length} ${s}`,
    });
  }

  tourNew(): string {
    const list = this.newScenes().slice(0, 20);
    if (!list.length) return 'nothing new with a TRY IT scene since the last visit (codex tour plays random ones)';
    return this.startTour(list, 0, {
      head: "✨ WHAT'S NEW",
      icon: '✨',
      title: `${list.length} new since your last visit`,
      text: 'Everything that landed since you last opened the Codex, back to back. Any key, tap or button takes the controls back.',
      again: 'codex tour new',
    });
  }

  private startTour(list: CodexEntry[], seed: number, intro: { head: string; icon: string; title: string; text: string; again: string }): string {
    const { ctx } = this;
    if (this.tourPhase !== 'off') this.stopTour('restart', true);
    const god = ctx.features.god;
    if (god?.isOpen) god.close();
    if (ctx.game.state === 'paused') ctx.game.resume();
    else if (ctx.game.state !== 'driving') ctx.game.play();
    this.tourList = list;
    this.tourSeed = seed;
    this.tourHead = intro.head;
    this.tourAgain = intro.again;
    this.tourI = -1;
    this.tourAge = 0;
    this.tourPhase = 'intro';
    this.tourT = 0;
    this.store.update((d) => (d.tours = (d.tours ?? 0) + 1));
    this.listen(true);
    this.padPrev = [];
    // intro card: the tour's name and its seed (the video maker's `codex tour N seed` films the same reel)
    const c = this.ensureCard();
    c.n.textContent = intro.head;
    c.ic.textContent = intro.icon;
    c.tt.textContent = intro.title;
    c.p.textContent = intro.text;
    c.id.textContent = list.map((e) => e.title).join(' · ');
    this.showCard(true);
    this.updateChip(0);
    uiSound('confirm');
    return `${intro.head}: ${list.map((e) => `${e.id} (${e.title})`).join(' → ')}\n${Math.round(Number(CODEX.tourSceneS) || 20)} s each, a title card between them; any key / tap / pad button stops it (codex stop) · again: ${intro.again}`;
  }

  stopTour(why = 'stop', silent = false): void {
    if (this.tourPhase === 'off') return;
    const { ctx } = this;
    this.tourPhase = 'off';
    this.tourList = [];
    this.tourI = -1;
    this.listen(false);
    this.showCard(false);
    this.chip?.el.classList.remove('on');
    this.endSlow(true);
    // nothing of the last scene fires after control is back
    try {
      ctx.commands.exec('cancel');
    } catch {
      /* agent */
    }
    if (!silent) {
      const text = why === 'end' ? '🎬 That was the tour · F1 / ☰ → Codex for every feature' : '🎮 Tour stopped: the controls are yours';
      ctx.events.emit('toast', { text, ms: 2400 });
    }
    ctx.events.emit('codex.tour', { on: false, scene: 0, of: 0, id: '' });
  }

  private stepTour(dt: number): void {
    const busy = !!this.ctx.features.teleport?.busy;
    this.tourAge += dt;
    // a scene's clock starts when its warp has landed (the chip's progress line waits with it)
    const hold = this.tourPhase === 'scene' && busy;
    if (!hold) this.tourT += dt;
    if (hold !== this.barPaused && this.chip) {
      this.barPaused = hold;
      this.chip.bar.classList.toggle('paused', hold);
    }
    const cardS = Math.max(0.3, (Number(CODEX.tourCardMs) || 1200) / 1000);
    if (this.tourPhase === 'intro') {
      if (this.tourT >= cardS + 0.8) this.nextCard();
    } else if (this.tourPhase === 'card') {
      if (this.tourT >= cardS) this.startScene();
    } else if (this.tourPhase === 'scene') {
      if (this.tourT >= Math.max(3, Number(CODEX.tourSceneS) || 20)) {
        if (this.tourI + 1 < this.tourList.length) this.nextCard();
        else this.outro();
      }
    } else if (this.tourPhase === 'outro') {
      if (this.tourT >= 1.6) this.stopTour('end');
    }
    if (this.tourPhase !== 'off') this.pollPad();
  }

  private nextCard(): void {
    this.tourI++;
    const e = this.tourList[this.tourI];
    if (!e) {
      this.outro();
      return;
    }
    this.tourPhase = 'card';
    this.tourT = 0;
    this.endSlow(false);
    const c = this.ensureCard();
    c.n.textContent = `${this.tourI + 1} / ${this.tourList.length}`;
    c.ic.textContent = e.icon || '📖';
    c.tt.textContent = e.title;
    c.p.textContent = e.pitch;
    c.id.textContent = `${e.category} · try ${e.id.toLowerCase()}`;
    this.showCard(true);
    this.updateChip(0);
    uiSound('click');
  }

  private startScene(): void {
    const e = this.tourList[this.tourI];
    this.showCard(false);
    this.tourPhase = 'scene';
    this.tourT = 0;
    this.hitDone = false;
    if (!e) return;
    this.updateChip(Math.max(3, Number(CODEX.tourSceneS) || 20));
    this.fromTour = true;
    let rep = '';
    try {
      rep = this.tryIt(e.id, { fresh: true });
    } finally {
      this.fromTour = false;
    }
    console.info(`[codex] tour ${this.tourI + 1}/${this.tourList.length}: ${rep.split('\n').slice(0, 2).join(' · ')}`);
    this.ctx.events.emit('codex.tour', { on: true, scene: this.tourI + 1, of: this.tourList.length, id: e.id });
  }

  private outro(): void {
    this.tourPhase = 'outro';
    this.tourT = 0;
    const c = this.ensureCard();
    c.n.textContent = this.tourHead;
    c.ic.textContent = '✷';
    c.tt.textContent = 'Now you try';
    c.p.textContent = 'Every feature has a page and a TRY IT: F1 · ☰ → Codex · View + D-pad ↓';
    c.id.textContent = `${this.tourAgain} films this reel again`;
    this.showCard(true);
    this.chip?.el.classList.remove('on');
  }

  private showCard(on: boolean): void {
    if (!on && !this.card) return;
    const c = this.ensureCard();
    if (on) {
      c.el.classList.remove('on');
      void c.el.offsetWidth;
    }
    c.el.classList.toggle('on', on);
  }

  /** The chip on top: which scene, how to take over, and a progress line over `sceneS` (0 = none: a title card). */
  private updateChip(sceneS: number): void {
    const chip = this.ensureChip();
    const touch = this.ctx.input.lastDevice === 'touch';
    const name = this.tourHead.startsWith('✨') ? "WHAT'S NEW" : 'SURPRISE TOUR';
    chip.tx.textContent = `● ${name} ${Math.max(1, this.tourI + 1)} / ${this.tourList.length} · ${touch ? 'tap' : 'any key'} to take over`;
    chip.el.classList.add('on');
    const b = chip.bar;
    b.classList.remove('run', 'paused');
    this.barPaused = false;
    if (sceneS > 0) {
      b.style.animationDuration = `${sceneS}s`;
      void b.offsetWidth; // restart the line
      b.classList.add('run');
    }
  }

  /** Any key / tap (after the arming delay) stops the tour; that press does nothing else. */
  private listen(on: boolean): void {
    if (on === this.listening) return;
    this.listening = on;
    if (on) {
      window.addEventListener('keydown', this.onAnyKey, true);
      window.addEventListener('pointerdown', this.onAnyTap, true);
    } else {
      window.removeEventListener('keydown', this.onAnyKey, true);
      window.removeEventListener('pointerdown', this.onAnyTap, true);
    }
  }

  private onAnyKey = (e: KeyboardEvent): void => {
    if (this.tourPhase === 'off' || this.tourAge < (Number(CODEX.tourArmS) || 0.6)) return;
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || /^(Shift|Control|Alt|Meta)/.test(e.code)) return;
    if (e.code === 'F8' || e.code === 'Backquote' || e.code === 'F4') return; // rec mode / debug / agent freeze
    e.preventDefault();
    e.stopImmediatePropagation();
    this.stopTour('key');
  };

  private onAnyTap = (e: PointerEvent): void => {
    if (this.tourPhase === 'off' || this.tourAge < (Number(CODEX.tourArmS) || 0.6)) return;
    const t = e.target as HTMLElement | null;
    if (t?.closest?.('.dbg')) return; // the debug panel stays usable
    e.preventDefault();
    e.stopImmediatePropagation();
    this.stopTour('tap');
  };

  private pollPad(): void {
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (const g of pads) if (g && g.connected) {
      gp = g;
      break;
    }
    if (!gp) return;
    let edge = false;
    for (let i = 0; i < gp.buttons.length; i++) {
      const now = !!gp.buttons[i]?.pressed;
      const was = this.padPrev[i] ?? true; // held when the tour started = not a press
      this.padPrev[i] = now;
      if (now && !was) edge = true;
    }
    if (edge && this.tourAge >= (Number(CODEX.tourArmS) || 0.6)) {
      this.ctx.input.clearActions();
      this.ctx.input.clearTriggers();
      this.stopTour('pad');
    }
  }

  // ─────────────────────────────── slow-mo on the big hit ───────────────────────────────
  private onBigHit(kind: string, p: unknown): void {
    if (this.tourPhase !== 'scene' || this.hitDone || this.tourT < (Number(CODEX.tourSlowmoAfterS) || 1.2)) return;
    if (kind === 'bigMoment') {
      const s = (p as { score?: number } | null)?.score;
      if (typeof s === 'number' && s < 0.8) return;
    }
    if (kind === 'explosion') {
      const r = (p as { radius?: number } | null)?.radius;
      if (typeof r === 'number' && r < 4) return;
    }
    this.hitDone = true;
    this.slowPhase = 'in';
    this.slowT = 0;
  }

  private stepSlow(dt: number): void {
    const lo = Math.max(0.02, Math.min(1, Number(CODEX.tourSlowmo) || 0.28));
    this.slowT += dt;
    if (this.slowPhase === 'in') {
      const k = Math.min(1, this.slowT / 0.15);
      this.slowCur = 1 + (lo - 1) * (1 - (1 - k) * (1 - k));
      if (k >= 1) {
        this.slowPhase = 'hold';
        this.slowT = 0;
      }
    } else if (this.slowPhase === 'hold') {
      this.slowCur = lo;
      if (this.slowT >= (Number(CODEX.tourSlowmoS) || 1.3)) {
        this.slowPhase = 'out';
        this.slowT = 0;
      }
    } else if (this.slowPhase === 'out') {
      const k = Math.min(1, this.slowT / Math.max(0.05, Number(CODEX.tourSlowmoOutS) || 0.7));
      this.slowCur = lo + (1 - lo) * k * k;
      if (k >= 1) {
        this.endSlow(true);
        return;
      }
    }
    this.ctx.game.holdTimeScale(HOLD, this.slowCur);
  }

  private endSlow(release: boolean): void {
    if (this.slowPhase === 'off' && !release) return;
    this.slowPhase = 'off';
    this.slowCur = 1;
    this.ctx.game.holdTimeScale(HOLD, null);
  }

  // ─────────────────────────────── agent ───────────────────────────────
  json(): Record<string, unknown> {
    const god = this.ctx.features.god;
    return {
      open: !!god?.isOpen && god.tab === 'codex',
      entries: registry.codex().length,
      new: this.newCount(),
      missing: this.missingCount(),
      lastTry: this.lastTry || null,
      tour: this.tourPhase === 'off' ? null : { phase: this.tourPhase, scene: this.tourI + 1, of: this.tourList.length, id: this.tourList[this.tourI]?.id ?? null, seed: this.tourSeed, again: this.tourAgain },
      tours: this.store.data.tours ?? 0,
    };
  }

  dispose(): void {
    this.stopTour('dispose', true);
    this.visit(false);
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.root?.remove();
    this.root = null;
    this.cap = null;
    this.card = null;
    this.chip = null;
  }
}
