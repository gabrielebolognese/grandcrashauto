import type { FeatureSave } from '../../core/Save';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { autoBoard, demoBoard, DEMOS, MomentLog, type DemoId } from './AutoTrailer';
import {
  beatText, boardLength, CAMS, codeOf, decode, decodeSync, emptyBoard, encode, encodeSync, isCam, MAX_BEATS, MAX_BOARDS, MAX_CODE, MAX_LEN, parseBeatOpts,
  sortBeats, splitQuoted, validate, type Beat, type Board,
} from './model';
import { StoryboardPanel } from './Panel';
import { StoryboardPlayer } from './Player';
import { StoryboardSound } from './Sound';
import { StoryboardTitles } from './Titles';

export const ACTION_OPEN = 'storyboard.open';
export const ACTION_STOP = 'storyboard.stop';

/** ctx.features.storyboard */
export interface StoryboardApi {
  readonly open: boolean;
  readonly playing: boolean;
  readonly board: Board;
  openPanel(): string;
  close(): void;
  play(board?: Board, take?: number): string;
  stop(): string;
  load(code: string): Promise<string>;
  share(): Promise<string>;
  auto(): string;
}

interface SbSave {
  boards: Board[];
  current: Board | null;
  takes: number;
}

/**
 * T2-N06 · Storyboard (feature 'storyboard'): a one-screen trailer maker. The open board is edited in the panel
 * (Panel.ts), played by StoryboardPlayer (setup → clapper → beats on cue with their cameras, titles, slow-mo, sting),
 * saved locally (20 boards), shared as `board:` codes / `?board=` links, and built for you by "Make me a trailer".
 */
export class Storyboard implements FeatureSystem, StoryboardApi {
  readonly name = 'storyboard';
  readonly titles: StoryboardTitles;
  readonly sound: StoryboardSound;
  readonly player: StoryboardPlayer;
  readonly moments: MomentLog;
  readonly panel: StoryboardPanel;
  board: Board;
  selected = -1;
  private store: FeatureSave<SbSave>;
  private undoStack: string[] = [];
  private bootCode: string | null = null;
  private bootT = 0;
  private wasPlaying = false;

  constructor(private readonly ctx: GameContext) {
    ctx.input.registerAction(ACTION_OPEN, { label: 'Storyboard (trailer maker)', keys: ['F7'], modes: 'all', ui: true });
    this.store = ctx.save.feature<SbSave>('storyboard', { boards: [], current: null, takes: 0 });
    this.board = this.store.data.current ? validate(this.store.data.current) : emptyBoard();
    this.titles = new StoryboardTitles(() => this.stop());
    this.sound = new StoryboardSound(ctx);
    this.player = new StoryboardPlayer(ctx, this.titles, this.sound);
    this.moments = new MomentLog(ctx);
    this.panel = new StoryboardPanel(ctx, this);
    try {
      const q = new URLSearchParams(location.search).get('board') ?? /[#&]board=([A-Za-z0-9:_-]+)/.exec(location.hash)?.[1] ?? null;
      if (q) this.bootCode = codeOf(`board=${q.replace(/^board:/, '')}`);
    } catch {
      /* no location */
    }
  }

  init(): void {
    /* DOM is built in the constructors (cheap) */
  }

  // ─────────────────────────────── API ───────────────────────────────
  get open(): boolean {
    return this.panel.isOpen;
  }
  get playing(): boolean {
    return this.player.playing;
  }

  openPanel(): string {
    if (this.player.playing) this.player.stop('stopped');
    return this.panel.show();
  }

  close(): void {
    this.panel.hide();
  }

  play(board?: Board, take?: number): string {
    if (board) this.setBoard(board, false);
    this.panel.hide();
    this.persist();
    const n = take ?? this.store.data.takes + 1;
    this.store.update((d) => (d.takes = n));
    return this.player.play(validate(this.board), n);
  }

  stop(): string {
    return this.player.stop('stopped');
  }

  async load(text: string): Promise<string> {
    try {
      const b = await decode(text);
      this.setBoard(b, true);
      return `board "${b.name}" loaded · ${b.beats.length} beats · ${boardLength(b).toFixed(1)} s · storyboard play`;
    } catch (err) {
      return `error: ${(err as Error)?.message ?? err}`;
    }
  }

  async share(): Promise<string> {
    let code = await encode(this.board);
    if (code.length > MAX_CODE) code = encodeSync(this.board);
    const link = this.link(code);
    try {
      await navigator.clipboard?.writeText(link);
    } catch {
      /* no clipboard (headless, insecure origin) */
    }
    return code.length > MAX_CODE ? `error: the board is too big to share (${code.length} > ${MAX_CODE} chars): remove some beats` : code;
  }

  link(code: string): string {
    try {
      return `${location.origin}${location.pathname}?board=${encodeURIComponent(code.slice(6))}`;
    } catch {
      return code;
    }
  }

  auto(): string {
    const b = autoBoard(this.ctx, this.moments, this.store.data.takes + this.moments.count);
    if (!b) {
      this.setBoard(demoBoard(this.ctx, 'sky'), true);
      return 'no big moments in the last 3 minutes yet (blow something up first!) · opened the demo "IT CAME FROM THE SKY" instead';
    }
    this.setBoard(b, true);
    return `"${b.name}": ${b.beats.length} beats from your last ${Math.round(Math.min(180, this.moments.count * 30))} s of chaos · ▶ ACTION (storyboard play)`;
  }

  demo(id: DemoId): string {
    this.setBoard(demoBoard(this.ctx, id), true);
    return `demo board "${this.board.name}" · ${this.board.beats.length} beats · ${boardLength(this.board).toFixed(1)} s · storyboard play`;
  }

  toast(text: string): void {
    if (text) this.ctx.events.emit('toast', { text: text.startsWith('error:') ? `⚠ ${text.slice(6).trim()}` : `🎬 ${text.split('\n')[0]}`, ms: 2400 });
  }

  // ─────────────────────────────── editing ───────────────────────────────
  setBoard(b: Board, undoable: boolean): void {
    if (undoable) this.pushUndo();
    this.board = validate(b);
    this.selected = this.board.beats.length ? 0 : -1;
    this.persist();
    this.panel.render();
  }

  pushUndo(): void {
    this.undoStack.push(JSON.stringify(this.board));
    if (this.undoStack.length > 40) this.undoStack.shift();
  }

  undo(): string {
    const s = this.undoStack.pop();
    if (!s) return 'nothing to undo';
    this.board = validate(JSON.parse(s));
    this.selected = Math.min(this.selected, this.board.beats.length - 1);
    this.persist();
    this.panel.render();
    return 'undone';
  }

  /** Mutate the open board (undo point first), re-sort, save, re-render. */
  edit(fn: (b: Board) => void, keepSel = true): void {
    this.pushUndo();
    const sel = this.board.beats[this.selected];
    fn(this.board);
    sortBeats(this.board);
    for (const x of this.board.beats) if (x.t + x.dur > MAX_LEN) x.t = Math.max(0, MAX_LEN - x.dur);
    if (keepSel && sel) this.selected = this.board.beats.indexOf(sel);
    if (this.selected >= this.board.beats.length) this.selected = this.board.beats.length - 1;
    this.persist();
    this.panel.render();
  }

  addBeat(partial: Partial<Beat> = {}): string {
    if (this.board.beats.length >= MAX_BEATS) return `error: ${MAX_BEATS} beats max`;
    const end = boardLength(this.board);
    const beat: Beat = { t: Math.min(end, MAX_LEN - 1), dur: 3, cmd: '', where: { k: 'none' }, cam: 'auto', ...partial };
    if (beat.t + beat.dur > MAX_LEN) beat.dur = Math.max(0.3, MAX_LEN - beat.t);
    this.edit((b) => b.beats.push(beat), false);
    this.selected = this.board.beats.indexOf(beat);
    this.panel.render();
    return `beat ${this.selected + 1}: ${beatText(beat)}`;
  }

  removeBeat(i: number): string {
    if (!this.board.beats[i]) return 'error: no such beat';
    this.edit((b) => b.beats.splice(i, 1), false);
    this.selected = Math.min(i, this.board.beats.length - 1);
    this.panel.render();
    return `beat ${i + 1} removed`;
  }

  persist(): void {
    this.store.update((d) => (d.current = this.board));
  }

  get saved(): readonly Board[] {
    return this.store.data.boards;
  }

  saveBoard(): string {
    const b = validate(this.board);
    this.store.update((d) => {
      d.boards = d.boards.filter((x) => x.name !== b.name);
      d.boards.unshift(b);
      if (d.boards.length > MAX_BOARDS) d.boards.length = MAX_BOARDS;
    });
    return `board "${b.name}" saved (${this.store.data.boards.length}/${MAX_BOARDS})`;
  }

  loadSaved(i: number): string {
    const b = this.store.data.boards[i];
    if (!b) return 'error: no such saved board';
    this.setBoard(b, true);
    return `board "${b.name}" open`;
  }

  deleteSaved(i: number): string {
    const b = this.store.data.boards[i];
    if (!b) return 'error: no such saved board';
    this.store.update((d) => d.boards.splice(i, 1));
    return `board "${b.name}" deleted`;
  }

  /** The setup = where you are now (place, heading, what you are). */
  setupHere(): string {
    const { ctx } = this;
    const h = ctx.control.handoff();
    const off = ctx.origin.offset;
    const heading = (((Math.PI - h.yaw) * 180) / Math.PI + 720) % 360;
    const id = ctx.control.active?.id;
    this.edit((b) => {
      b.setup.ax = Math.round(h.position.x + off.x);
      b.setup.az = Math.round(h.position.z + off.z);
      b.setup.name = 'my spot';
      b.setup.heading = Math.round(heading);
      b.setup.alt = h.grounded ? 'ground' : String(Math.round(Math.max(0, h.agl)));
      if (id) b.setup.as = id;
    });
    return `setup: here (${this.board.setup.ax} ${this.board.setup.az}), heading ${this.board.setup.heading}°, as ${this.board.setup.as ?? 'you'}`;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(): void {
    /* real-time work in uiUpdate */
  }

  uiUpdate(realDt: number): void {
    const { ctx } = this;
    if (ctx.input.pressed(ACTION_OPEN)) {
      if (this.player.playing) this.player.stop('stopped');
      else if (this.panel.isOpen) this.panel.hide();
      else if (ctx.game.state === 'driving' || ctx.game.state === 'paused') this.openPanel();
    }
    if (this.player.playing) {
      // Esc pauses the game: that is "stop" for a take (the garage / menus too)
      if (ctx.game.state === 'paused' || ctx.game.state === 'garage') this.player.stop('stopped');
      else if (ctx.game.state === 'driving') this.player.update(realDt);
    }
    if (this.wasPlaying && !this.player.playing) this.panel.afterPlay();
    this.wasPlaying = this.player.playing;
    this.panel.update(realDt);
    // ?board=<code>: opens it with ACTION armed once the game is driving
    if (this.bootCode && ctx.game.state === 'driving') {
      this.bootT += realDt;
      if (this.bootT > 1) {
        const code = this.bootCode;
        this.bootCode = null;
        void this.load(code).then((r) => {
          ctx.events.emit('toast', { text: r.startsWith('error') ? `⚠ ${r.slice(6)}` : `🎬 ${r.split(' · ')[0]} · press ▶ ACTION`, ms: 3000 });
          if (!r.startsWith('error')) {
            this.panel.show();
            this.panel.armAction();
          }
        });
      }
    }
  }

  // ─────────────────────────────── agent ───────────────────────────────
  json(): Record<string, unknown> {
    const p = this.player;
    return {
      open: this.panel.isOpen,
      playing: p.playing,
      phase: p.phase,
      beat: p.playing ? p.current + 1 : 0,
      t: p.playing ? Math.round(p.clock * 10) / 10 : 0,
      take: p.take,
      board: { name: this.board.name, beats: this.board.beats.length, length: Math.round(boardLength(this.board) * 10) / 10 },
      moments: this.moments.count,
    };
  }

  command(args: string[], raw: string): string {
    const sub = (args[0] ?? 'state').toLowerCase();
    // the case-preserving words after the sub-command (titles, names, codes)
    const rawWords = splitQuoted(raw).slice(1);
    switch (sub) {
      case 'state':
      case 'status':
        return JSON.stringify(this.json());
      case 'open':
        return this.openPanel();
      case 'close':
        this.close();
        return 'storyboard closed';
      case 'new': {
        const name = rawWords.slice(1).join(' ').trim() || 'My trailer';
        this.setBoard(emptyBoard(name.slice(0, 60)), true);
        return `new board "${this.board.name}" · storyboard add <t> "<command>" …`;
      }
      case 'name':
      case 'rename': {
        const name = rawWords.slice(1).join(' ').trim();
        if (!name) return 'error: storyboard name <text>';
        this.edit((b) => (b.name = name.slice(0, 60)));
        return `board renamed "${this.board.name}"`;
      }
      case 'add':
        return this.cmdAdd(rawWords.slice(1));
      case 'remove':
      case 'delete': {
        const n = parseInt(args[1] ?? '', 10);
        return Number.isFinite(n) ? this.removeBeat(n - 1) : 'error: storyboard remove <beat number>';
      }
      case 'clear':
        this.edit((b) => (b.beats = []), false);
        this.selected = -1;
        return 'board cleared';
      case 'setup':
        return this.cmdSetup(args.slice(1));
      case 'play':
      case 'action': {
        const ti = args.indexOf('take');
        const n = ti >= 0 ? parseInt(args[ti + 1] ?? '', 10) : NaN;
        return this.play(undefined, Number.isFinite(n) ? n : undefined);
      }
      case 'stop':
      case 'cut':
        return this.stop();
      case 'list': {
        const lines = this.board.beats.map((b, i) => `${i + 1}. ${beatText(b)}${b.title ? ` · title "${b.title}"` : ''}${b.cmd ? ` · ${b.cmd}` : ''}`);
        const saved = this.saved.map((b, i) => `  [${i + 1}] ${b.name} (${b.beats.length} beats)`);
        return [`board "${this.board.name}" · ${this.board.beats.length} beats · ${boardLength(this.board).toFixed(1)} s`, ...lines, saved.length ? 'saved:' : '', ...saved].filter(Boolean).join('\n');
      }
      case 'save':
        return this.saveBoard();
      case 'saved':
      case 'boards':
        return this.saved.map((b, i) => `[${i + 1}] ${b.name} (${b.beats.length} beats)`).join('\n') || 'no saved boards (storyboard save)';
      case 'open#':
      case 'loadsaved': {
        const n = parseInt(args[1] ?? '', 10);
        return this.loadSaved(n - 1);
      }
      case 'load': {
        const code = rawWords.slice(1).join(' ').trim();
        if (/^\d+$/.test(code)) return this.loadSaved(parseInt(code, 10) - 1);
        if (!codeOf(code)) return 'error: storyboard load <board:… code | link | saved number>';
        const b = decodeSync(code);
        if (b) {
          this.setBoard(b, true);
          return `board "${b.name}" loaded · ${b.beats.length} beats · ${boardLength(b).toFixed(1)} s · storyboard play`;
        }
        void this.load(code).then((r) => this.ctx.events.emit('toast', { text: r.startsWith('error') ? `⚠ ${r.slice(6)}` : `🎬 ${r}`, ms: 2500 }));
        return 'loading the board (compressed code)… storyboard list shows it';
      }
      case 'share': {
        const c = encodeSync(this.board);
        if (c.length > MAX_CODE * 2) return `error: the board is too big to share (${c.length} chars): remove some beats`;
        void this.share(); // the short (compressed) link goes to the clipboard
        return `${c}\nlink: ${this.link(c)}`;
      }
      case 'demo': {
        const id = (args[1] ?? 'sky') as DemoId;
        if (!DEMOS.includes(id)) return `error: storyboard demo ${DEMOS.join('|')}`;
        return this.demo(id);
      }
      case 'auto':
      case 'trailer':
        return this.auto();
      case 'undo':
        return this.undo();
      case 'log':
        return this.player.log.join('\n') || 'nothing played yet';
      default:
        return `error: ${BOARD_DOC}`;
    }
  }

  private cmdAdd(words: string[]): string {
    // storyboard add <t> "<command>" [options]  ·  storyboard add title "TEXT" [t] …  ·  storyboard add <t> title "TEXT"
    let t = NaN;
    let i = 0;
    if (/^-?\d+(\.\d+)?$/.test(words[0] ?? '')) {
      t = Number(words[0]);
      i = 1;
    }
    const beat: Beat = { t: Number.isFinite(t) ? t : boardLength(this.board), dur: 3, cmd: '', where: { k: 'none' }, cam: 'auto' };
    const first = (words[i] ?? '').toLowerCase();
    const optStart = first === 'title' || first === 'cam' || isCam(first) || first === 'where' || first === 'dur';
    if (!optStart && words[i] !== undefined) {
      beat.cmd = words[i];
      i++;
    }
    const err = parseBeatOpts(words.slice(i), beat);
    if (err) return err;
    if (!beat.cmd && !beat.title && beat.cam === 'auto') return 'error: storyboard add <t> "<gca command>" [cam K] [dur S] [title "T"] [slow F] [where …] [impact]';
    if (beat.cam === 'static') beat.pose = this.player.captureCam();
    if (beat.where.k === 'place' && beat.where.q === '@here') {
      const h = this.ctx.control.handoff();
      const off = this.ctx.origin.offset;
      beat.where = { k: 'at', ax: Math.round(h.position.x + off.x), az: Math.round(h.position.z + off.z) };
    }
    return this.addBeat(beat);
  }

  private cmdSetup(w: string[]): string {
    if (!w.length) return `setup: ${JSON.stringify(this.board.setup)}`;
    if (w[0] === 'here') return this.setupHere();
    if (w[0] === 'clear' || w[0] === 'none') {
      this.edit((b) => (b.setup = {}));
      return 'setup cleared (the board plays where you are)';
    }
    const s = { ...this.board.setup };
    const opt = new Set(['alt', 'as', 'time', 'weather', 'heading']);
    let i = 0;
    const place: string[] = [];
    while (i < w.length && !opt.has(w[i])) place.push(w[i++]);
    if (place.length) {
      if (place[0] === 'at' && Number.isFinite(Number(place[1])) && Number.isFinite(Number(place[2]))) {
        s.ax = Math.round(Number(place[1]));
        s.az = Math.round(Number(place[2]));
        s.name = `${s.ax} ${s.az}`;
      } else {
        const tg = this.ctx.commands.findTarget(place);
        if (!tg) return `error: unknown place "${place.join(' ')}" (places lists them, or at X Z)`;
        s.ax = Math.round(tg.x);
        s.az = Math.round(tg.z);
        s.name = tg.name;
      }
    }
    for (; i < w.length; i += 2) {
      const k = w[i];
      const v = w[i + 1];
      if (v === undefined) return `error: storyboard setup … ${k} <value>`;
      if (k === 'alt') s.alt = v;
      else if (k === 'as') s.as = v;
      else if (k === 'time') s.time = Number(v);
      else if (k === 'weather') s.weather = v;
      else if (k === 'heading') s.heading = Number(v);
    }
    this.edit((b) => (b.setup = s));
    return `setup: ${JSON.stringify(validate(this.board).setup)}`;
  }

  dispose(): void {
    this.player.dispose();
    this.moments.dispose();
    this.panel.dispose();
    this.titles.dispose();
    this.sound.dispose();
  }
}

export const BOARD_DOC =
  `storyboard new [name] · storyboard add <t> "<gca command>" [cam ${CAMS.join('|')}] [dur 3] [title "TEXT"] [style trailer|neon|newsreel] [slow 0.2] ` +
  '[where ahead 300 | where at X Z | where here | where <place>] [impact] [jitter M] [r R] · storyboard setup <place | at X Z | here | clear> [alt 500] [as plane.jumbo] ' +
  '[time 19.5] [weather storm] [heading 90] · storyboard play [take N] · storyboard stop · storyboard list · storyboard save · storyboard saved · storyboard load <code | n> · storyboard share · ' +
  'storyboard demo sky|highway|neon · storyboard auto (Make me a trailer: your last 3 minutes of chaos) · storyboard remove <n> · storyboard undo · storyboard log · storyboard open|close — ' +
  'T2-N06 Storyboard: a timeline of command beats; ▶ ACTION sets the scene up, counts 3-2-1 and plays every beat on cue with its own camera, ' +
  'title cards, slow-mo and a logo sting. WHERE fills `{at}` (→ at X Z), `{x} {z} {xz}` in the command, or appends `at X Z` to spawn / meteor / blast / tornado / damage / chaos …';
