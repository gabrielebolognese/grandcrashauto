import type { GameContext } from '../../game/contracts';
import { DEMOS, type DemoId } from './AutoTrailer';
import { beatText, boardLength, CAM_LABEL, CAMS, isCam, MAX_LEN, TITLE_STYLES, type Beat, type BeatCam, type TitleStyle } from './model';
import type { Storyboard } from './Storyboard';

const OWNER = 'storyboard';
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
const AS_CHIPS: [string, string][] = [['', 'Me'], ['car', '🚗 Car'], ['foot', '🚶 On foot'], ['plane.viper', '✈ Jet'], ['plane.jumbo', '🛫 Jumbo']];
const TIME_CHIPS: [string, string][] = [['', '—'], ['6.2', '🌅 Dawn'], ['12', '☀ Noon'], ['19.3', '🌇 Sunset'], ['23', '🌙 Night']];
const WEATHER_CHIPS: [string, string][] = [['', '—'], ['clear', 'Clear'], ['storm', '⛈ Storm'], ['rain', '🌧 Rain'], ['fog', '🌫 Fog'], ['snow', '❄ Snow']];
const SLOW_CHIPS: [string, string][] = [['', 'Off'], ['0.5', '½'], ['0.25', '¼'], ['0.1', '⅒']];
const JITTER_CHIPS: [string, string][] = [['', '0'], ['10', '±10 m'], ['50', '±50 m']];
const STYLE_LABEL: Record<TitleStyle, string> = { trailer: 'Trailer', neon: 'Neon', newsreel: 'Newsreel' };
const DEMO_LABEL: Record<DemoId, string> = { sky: '☄ Sky attack', highway: '🛣 Highway apocalypse', neon: '🌃 Neon night' };

/**
 * T2-N06 · The Storyboard sheet (DOM): header (name, boards, demos, Make me a trailer, share / paste, undo), setup
 * chips, the beat editor, the timeline strip (beats as cards: drag = move in time, drag the right edge = length) and
 * the big ▶ ACTION. Keys while open: Space ACTION · Esc close · Ctrl+Z undo · Delete · 1–9 beat · ←/→ beat. Pad: D-pad
 * ←/→ beats, ↑/↓ fields, A press, X add, Y ACTION, B back, LB/RB move the beat. Phone: full-screen sheet.
 */
export class StoryboardPanel {
  private el: HTMLDivElement | null = null;
  private openFlag = false;
  private drawer: '' | 'boards' | 'demos' | 'paste' = '';
  private nav = -1;
  private padPrev: boolean[] = [];
  private padDir = '';
  private padRepeat = 0;
  private reopen = false;
  private drag: { i: number; edge: boolean; x0: number; t0: number; d0: number; pps: number; card: HTMLElement; moved: boolean } | null = null;

  constructor(
    private readonly ctx: GameContext,
    private readonly sb: Storyboard,
  ) {}

  get isOpen(): boolean {
    return this.openFlag;
  }

  private ensure(): HTMLDivElement {
    if (this.el) return this.el;
    const el = document.createElement('div');
    el.className = 'sb-panel';
    el.addEventListener('click', this.onClick);
    el.addEventListener('change', this.onChange);
    el.addEventListener('pointerdown', this.onDown);
    el.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
    this.sb.titles.root.appendChild(el);
    this.el = el;
    return el;
  }

  show(): string {
    const { ctx } = this;
    if (ctx.game.state === 'paused') ctx.game.resume();
    else if (ctx.game.state === 'title' || ctx.game.state === 'menu') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: the storyboard opens while playing';
    if (ctx.features.god?.isOpen) ctx.features.god.close();
    const el = this.ensure();
    if (!this.openFlag) {
      this.openFlag = true;
      ctx.game.blockInput(OWNER, true);
      ctx.input.clearActions();
      window.addEventListener('keydown', this.onKey, true);
      window.addEventListener('pointermove', this.onMove, true);
      window.addEventListener('pointerup', this.onUp, true);
      this.padPrev = [];
    }
    el.classList.add('show');
    this.render();
    return `storyboard open · "${this.sb.board.name}" · ${this.sb.board.beats.length} beats`;
  }

  hide(): void {
    if (!this.openFlag) return;
    this.openFlag = false;
    this.drag = null;
    this.ctx.game.blockInput(OWNER, false);
    this.ctx.input.clearActions();
    window.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('pointermove', this.onMove, true);
    window.removeEventListener('pointerup', this.onUp, true);
    this.el?.classList.remove('show');
  }

  /** After a take that was started here: the sheet comes back. */
  afterPlay(): void {
    if (!this.reopen) return;
    this.reopen = false;
    if (this.ctx.game.state === 'driving') this.show();
  }

  armAction(): void {
    this.el?.querySelector('.sb-action')?.classList.add('armed');
  }

  private toast(text: string): void {
    if (text) this.ctx.events.emit('toast', { text: text.startsWith('error:') ? `⚠ ${text.slice(6).trim()}` : text.split('\n')[0], ms: 2200 });
  }

  // ─────────────────────────────── render ───────────────────────────────
  render(): void {
    const el = this.el;
    if (!el || !this.openFlag) return;
    const sb = this.sb;
    const b = sb.board;
    const len = boardLength(b);
    const chip = (act: string, val: string, label: string, on: boolean) =>
      `<button class="sb-chip${on ? ' on' : ''}" data-act="${act}" data-val="${esc(val)}" data-nav>${label}</button>`;
    const s = b.setup;
    const setupWhere = Number.isFinite(s.ax) ? `📍 ${esc(s.name || `${s.ax} ${s.az}`)}${Number.isFinite(s.heading) ? ` · ${s.heading}°` : ''}` : 'where you are';
    let drawer = '';
    if (this.drawer === 'boards') {
      drawer =
        sb.saved.map((x, i) => `<div class="sb-row"><button class="sb-chip" data-act="loadsaved" data-val="${i}" data-nav>📂 ${esc(x.name)} · ${x.beats.length}</button><button class="sb-chip danger" data-act="delsaved" data-val="${i}" data-nav>🗑</button></div>`).join('') ||
        '<div class="sb-hint">No saved boards yet: 💾 Save keeps this one (20 max).</div>';
    } else if (this.drawer === 'demos') {
      drawer = DEMOS.map((d) => chip('demo', d, DEMO_LABEL[d], false)).join('');
    } else if (this.drawer === 'paste') {
      drawer = '<input class="sb-in sb-paste" placeholder="Paste a board: code or link" data-nav> <button class="sb-chip" data-act="pasteload" data-nav>Load</button>';
    }
    const sel = b.beats[sb.selected];
    el.innerHTML =
      `<div class="sb-head"><button class="sb-x" data-act="close" data-nav>✕</button><input class="sb-in sb-name" data-field="name" value="${esc(b.name)}" maxlength="60" data-nav>` +
      `<span class="sb-len">${len.toFixed(1)} s · ${b.beats.length} beats</span><span class="sb-sp"></span>` +
      `<button class="sb-chip" data-act="auto" data-nav>✨ Make me a trailer</button>${chip('drawer', 'demos', '🎞 Demos', this.drawer === 'demos')}` +
      `${chip('drawer', 'boards', '📂 Boards', this.drawer === 'boards')}<button class="sb-chip" data-act="save" data-nav>💾 Save</button>` +
      `<button class="sb-chip" data-act="share" data-nav>🔗 Share</button>${chip('drawer', 'paste', '📋 Paste', this.drawer === 'paste')}` +
      `<button class="sb-chip" data-act="new" data-nav>＋ New</button><button class="sb-chip" data-act="undo" data-nav>↶</button></div>` +
      (drawer ? `<div class="sb-drawer">${drawer}</div>` : '') +
      `<div class="sb-setup"><b>SETUP</b> <span class="sb-hint">${setupWhere}</span>` +
      `<button class="sb-chip" data-act="setuphere" data-nav>📍 Here now</button><button class="sb-chip" data-act="setupmap" data-nav>🗺 Map</button><button class="sb-chip" data-act="setupclear" data-nav>✕</button>` +
      `<span class="sb-lbl">As</span>${AS_CHIPS.map(([v, l]) => chip('as', v, l, (s.as ?? '') === v)).join('')}` +
      `<span class="sb-lbl">Time</span>${TIME_CHIPS.map(([v, l]) => chip('time', v, l, (Number.isFinite(s.time) ? String(s.time) : '') === v)).join('')}` +
      `<span class="sb-lbl">Sky</span>${WEATHER_CHIPS.map(([v, l]) => chip('weather', v, l, (s.weather ?? '') === v)).join('')}</div>` +
      (sel ? this.editorHtml(sel, chip) : `<div class="sb-editor sb-hint">${b.beats.length ? 'Select a beat on the timeline.' : 'Empty board: ＋ Beat picks anything from the god menu, ✨ Make me a trailer builds one from your last 3 minutes, 🎞 Demos has three.'}</div>`) +
      `<div class="sb-timeline"><div class="sb-ruler">${this.rulerHtml(len)}</div><div class="sb-track">${b.beats.map((x, i) => this.cardHtml(x, i, len)).join('')}</div></div>` +
      `<div class="sb-foot"><button class="sb-btn" data-act="add" data-nav>＋ Beat</button><button class="sb-btn" data-act="addtitle" data-nav>＋ Title card</button>` +
      `<button class="sb-btn" data-act="addcam" data-nav>＋ Camera</button><span class="sb-sp"></span>` +
      `<span class="sb-keys">Space ACTION · Esc close · Ctrl+Z undo · Del · 1–9</span><button class="sb-action" data-act="action" data-nav>▶ ACTION</button></div>`;
    this.focusNav(this.nav);
  }

  private editorHtml(x: Beat, chip: (act: string, val: string, label: string, on: boolean) => string): string {
    const w = x.where;
    const i = this.sb.selected;
    return (
      `<div class="sb-editor"><div class="sb-row"><b>BEAT ${i + 1}</b>` +
      `<span class="sb-lbl">at</span><input class="sb-in sb-num" type="number" step="0.1" min="0" max="${MAX_LEN}" data-field="t" value="${x.t}" data-nav>` +
      `<span class="sb-lbl">for</span><input class="sb-in sb-num" type="number" step="0.1" min="0.3" max="20" data-field="dur" value="${x.dur}" data-nav><span class="sb-lbl">s</span>` +
      `<input class="sb-in sb-cmd" data-field="cmd" placeholder="gca command (or pick one) · {at} = WHERE" value="${esc(x.cmd)}" data-nav>` +
      `<button class="sb-chip" data-act="pick" data-nav>🎛 Pick</button>${chip('impact', '', '⏳ Wait for impact', !!x.impact)}` +
      `<button class="sb-chip" data-act="dup" data-nav>⧉</button><button class="sb-chip danger" data-act="del" data-nav>🗑</button></div>` +
      `<div class="sb-row"><span class="sb-lbl">WHERE</span>${chip('where', 'none', 'Its own', w.k === 'none')}${chip('where', 'here', '📍 Here', w.k === 'at')}` +
      `${chip('where', 'ahead', `↑ Ahead${w.k === 'ahead' ? ` ${w.d} m` : ''}`, w.k === 'ahead')}` +
      (w.k === 'ahead' ? `<input class="sb-in sb-num" type="number" step="50" data-field="ahead" value="${w.d}" data-nav>` : '') +
      `${chip('where', 'map', '🗺 Map', false)}` +
      `<input class="sb-in sb-place" data-field="place" placeholder="or a place: downtown, beach…" value="${w.k === 'place' ? esc(w.q) : ''}" data-nav>` +
      (w.k === 'at' ? `<span class="sb-hint">${w.ax} ${w.az}</span>` : '') +
      `<span class="sb-lbl">±</span>${JITTER_CHIPS.map(([v, l]) => chip('jitter', v, l, String(x.jitter ?? '') === v)).join('')}</div>` +
      `<div class="sb-row"><span class="sb-lbl">CAMERA</span>${CAMS.map((c) => chip('cam', c, CAM_LABEL[c], x.cam === c)).join('')}</div>` +
      `<div class="sb-row"><span class="sb-lbl">TITLE</span><input class="sb-in sb-title-in" data-field="title" placeholder="title card text (optional)" value="${esc(x.title ?? '')}" maxlength="80" data-nav>` +
      `${TITLE_STYLES.map((st) => chip('style', st, STYLE_LABEL[st], (x.style ?? 'trailer') === st)).join('')}` +
      `<span class="sb-lbl">SLOW-MO</span>${SLOW_CHIPS.map(([v, l]) => chip('slow', v, l, String(x.slow ?? '') === v)).join('')}</div></div>`
    );
  }

  private pps(len: number): number {
    const track = this.el?.querySelector('.sb-track') as HTMLElement | null;
    const W = track?.clientWidth || Math.min(window.innerWidth - 24, 1200);
    return W / Math.max(20, Math.min(MAX_LEN, len + 4));
  }

  private rulerHtml(len: number): string {
    const span = Math.max(20, Math.min(MAX_LEN, len + 4));
    const step = span > 40 ? 10 : 5;
    let h = '';
    for (let t = 0; t <= span; t += step) h += `<span style="left:${(t / span) * 100}%">${t}s</span>`;
    return h;
  }

  private cardHtml(x: Beat, i: number, len: number): string {
    const span = Math.max(20, Math.min(MAX_LEN, len + 4));
    const left = (x.t / span) * 100;
    const width = Math.max(1.5, (x.dur / span) * 100);
    const lane = x.title && !x.cmd ? 'title' : x.cam === 'static' || (!x.cmd && !x.title) ? 'cam' : 'cmd';
    const label = esc(x.label || (x.cmd ? x.cmd : x.title ? `“${x.title}”` : CAM_LABEL[x.cam]));
    const live = this.sb.player.playing && this.sb.player.current === i;
    return (
      `<div class="sb-card sb-lane-${lane}${i === this.sb.selected ? ' sel' : ''}${live ? ' live' : ''}" data-i="${i}" style="left:${left}%;width:${width}%" title="${esc(beatText(x))}">` +
      `<span class="sb-card-n">${i + 1}</span><span class="sb-card-t">${label}</span><span class="sb-card-c">${CAM_LABEL[x.cam].split(' ')[0]}${x.slow ? ' 🐢' : ''}${x.impact ? ' ⏳' : ''}</span>` +
      `<span class="sb-edge" data-edge="1"></span></div>`
    );
  }

  // ─────────────────────────────── DOM events ───────────────────────────────
  private onClick = (e: MouseEvent): void => {
    const t = (e.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
    if (!t) {
      const card = (e.target as HTMLElement).closest('.sb-card') as HTMLElement | null;
      if (card && !this.drag?.moved) this.select(Number(card.dataset.i));
      return;
    }
    this.act(t.dataset.act ?? '', t.dataset.val ?? '');
  };

  private onChange = (e: Event): void => {
    const t = e.target as HTMLInputElement;
    const f = t.dataset.field;
    const sb = this.sb;
    if (f === 'name') {
      sb.edit((b) => (b.name = t.value.trim().slice(0, 60) || 'Untitled'));
      return;
    }
    const i = sb.selected;
    if (!sb.board.beats[i]) return;
    const v = t.value;
    sb.edit((b) => {
      const x = b.beats[i];
      if (f === 't') x.t = Math.max(0, Math.min(MAX_LEN - 0.3, Number(v) || 0));
      else if (f === 'dur') x.dur = Math.max(0.3, Math.min(20, Number(v) || 3));
      else if (f === 'cmd') {
        x.cmd = v.trim().slice(0, 300);
        x.label = undefined;
      } else if (f === 'title') x.title = v.trim().slice(0, 80) || undefined;
      else if (f === 'ahead') x.where = { k: 'ahead', d: Math.round(Number(v) || 0) };
      else if (f === 'place') x.where = v.trim() ? { k: 'place', q: v.trim().slice(0, 60) } : { k: 'none' };
    });
  };

  private onDown = (e: PointerEvent): void => {
    e.stopPropagation(); // the game's drag-to-look never sees the sheet
    const card = (e.target as HTMLElement).closest('.sb-card') as HTMLElement | null;
    if (!card) return;
    const i = Number(card.dataset.i);
    const x = this.sb.board.beats[i];
    if (!x) return;
    this.drag = { i, edge: !!(e.target as HTMLElement).dataset.edge, x0: e.clientX, t0: x.t, d0: x.dur, pps: this.pps(boardLength(this.sb.board)), card, moved: false };
  };

  private onMove = (e: PointerEvent): void => {
    const d = this.drag;
    if (!d) return;
    const dx = e.clientX - d.x0;
    if (!d.moved && Math.abs(dx) < 5) return;
    d.moved = true;
    const dt = Math.round((dx / d.pps) * 10) / 10;
    const span = Math.max(20, Math.min(MAX_LEN, boardLength(this.sb.board) + 4));
    if (d.edge) {
      const dur = Math.max(0.3, Math.min(20, d.d0 + dt));
      d.card.style.width = `${(dur / span) * 100}%`;
    } else {
      const t = Math.max(0, Math.min(MAX_LEN - d.d0, d.t0 + dt));
      d.card.style.left = `${(t / span) * 100}%`;
    }
  };

  private onUp = (e: PointerEvent): void => {
    const d = this.drag;
    if (!d) return;
    if (!d.moved) {
      this.drag = null;
      this.select(d.i);
      return;
    }
    const dt = Math.round(((e.clientX - d.x0) / d.pps) * 10) / 10;
    this.sb.selected = d.i;
    this.sb.edit((b) => {
      const x = b.beats[d.i];
      if (!x) return;
      if (d.edge) x.dur = Math.max(0.3, Math.min(20, d.d0 + dt));
      else x.t = Math.max(0, Math.min(MAX_LEN - x.dur, d.t0 + dt));
    });
    // the click that follows a drag must not re-select
    setTimeout(() => (this.drag = null), 0);
  };

  private onKey = (e: KeyboardEvent): void => {
    if (!this.openFlag) return;
    const tgt = e.target as HTMLElement | null;
    const typing = !!tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA');
    if (typing) {
      if (e.code === 'Enter' || e.code === 'Escape') {
        (tgt as HTMLInputElement).blur();
        if ((tgt as HTMLInputElement).classList.contains('sb-paste') && e.code === 'Enter') this.act('pasteload', '');
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    let used = true;
    const sb = this.sb;
    if (e.code === 'Space') this.act('action', '');
    else if (e.code === 'Escape' || e.code === 'Backspace') this.hide();
    else if (e.code === 'KeyZ' && (e.ctrlKey || e.metaKey)) this.toast(sb.undo());
    else if (e.code === 'Delete' && sb.selected >= 0) this.toast(sb.removeBeat(sb.selected));
    else if (/^Digit[1-9]$/.test(e.code)) this.select(Number(e.code.slice(5)) - 1);
    else if (e.code === 'ArrowLeft') this.select(sb.selected - 1);
    else if (e.code === 'ArrowRight') this.select(sb.selected + 1);
    else used = false;
    if (used) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  private select(i: number): void {
    const n = this.sb.board.beats.length;
    if (!n) return;
    this.sb.selected = Math.max(0, Math.min(n - 1, i));
    this.render();
  }

  // ─────────────────────────────── actions ───────────────────────────────
  act(a: string, v: string): void {
    const sb = this.sb;
    const { ctx } = this;
    const i = sb.selected;
    const beat = sb.board.beats[i];
    const setBeat = (fn: (x: Beat) => void) => {
      if (beat) sb.edit((b) => b.beats[i] && fn(b.beats[i]));
    };
    switch (a) {
      case 'close':
        this.hide();
        return;
      case 'action':
        this.reopen = true;
        this.toast(sb.play());
        return;
      case 'drawer':
        this.drawer = this.drawer === v ? '' : (v as typeof this.drawer);
        this.render();
        if (this.drawer === 'paste') (this.el?.querySelector('.sb-paste') as HTMLInputElement | null)?.focus();
        return;
      case 'auto':
        this.toast(sb.auto());
        return;
      case 'demo':
        this.drawer = '';
        this.toast(sb.demo(v as DemoId));
        return;
      case 'save':
        this.toast(sb.saveBoard());
        this.render();
        return;
      case 'loadsaved':
        this.drawer = '';
        this.toast(sb.loadSaved(Number(v)));
        return;
      case 'delsaved':
        this.toast(sb.deleteSaved(Number(v)));
        this.render();
        return;
      case 'share':
        void sb.share().then((c) => this.toast(c.startsWith('error') ? c : '🔗 Board link copied: send it, they press ▶ ACTION'));
        return;
      case 'pasteload': {
        const inp = this.el?.querySelector('.sb-paste') as HTMLInputElement | null;
        const text = inp?.value ?? '';
        this.drawer = '';
        void sb.load(text).then((r) => this.toast(r));
        return;
      }
      case 'new':
        sb.setBoard({ v: 1, name: 'My trailer', setup: {}, beats: [] }, true);
        return;
      case 'undo':
        this.toast(sb.undo());
        return;
      case 'add':
        this.pickInto(-1);
        return;
      case 'addtitle':
        this.toast(sb.addBeat({ title: 'COMING SOON', style: 'trailer', cam: 'hold', dur: 2.5 }));
        return;
      case 'addcam':
        this.toast(sb.addBeat({ cam: 'static', pose: sb.player.captureCam(), dur: 3, label: '📍 Static cam' }));
        return;
      case 'setuphere':
        this.toast(sb.setupHere());
        return;
      case 'setupmap':
        this.mapPick((p) => sb.edit((b) => Object.assign(b.setup, { ax: Math.round(p.ax), az: Math.round(p.az), name: `${Math.round(p.ax)} ${Math.round(p.az)}` })), 'Pick where the trailer starts');
        return;
      case 'setupclear':
        sb.edit((b) => (b.setup = {}));
        return;
      case 'as':
        sb.edit((b) => (b.setup.as = v || undefined));
        return;
      case 'time':
        sb.edit((b) => (b.setup.time = v ? Number(v) : undefined));
        return;
      case 'weather':
        sb.edit((b) => (b.setup.weather = v || undefined));
        return;
      case 'pick':
        this.pickInto(i);
        return;
      case 'impact':
        setBeat((x) => (x.impact = !x.impact || undefined));
        return;
      case 'dup':
        if (beat) this.toast(sb.addBeat({ ...JSON.parse(JSON.stringify(beat)), t: beat.t + beat.dur }));
        return;
      case 'del':
        this.toast(sb.removeBeat(i));
        return;
      case 'where':
        if (v === 'map') {
          this.mapPick((p) => setBeatAt(sb, i, { k: 'at', ax: Math.round(p.ax), az: Math.round(p.az) }), 'Pick where this beat happens');
          return;
        }
        if (v === 'here') {
          const h = ctx.control.handoff();
          const off = ctx.origin.offset;
          setBeat((x) => (x.where = { k: 'at', ax: Math.round(h.position.x + off.x), az: Math.round(h.position.z + off.z) }));
        } else if (v === 'ahead') setBeat((x) => (x.where = { k: 'ahead', d: x.where.k === 'ahead' ? x.where.d : 250 }));
        else setBeat((x) => (x.where = { k: 'none' }));
        return;
      case 'jitter':
        setBeat((x) => (x.jitter = v ? Number(v) : undefined));
        return;
      case 'cam':
        if (!isCam(v)) return;
        setBeat((x) => {
          x.cam = v as BeatCam;
          if (v === 'static') x.pose = sb.player.captureCam();
        });
        return;
      case 'style':
        setBeat((x) => (x.style = v as TitleStyle));
        return;
      case 'slow':
        setBeat((x) => (x.slow = v ? Number(v) : undefined));
        return;
    }
  }

  /** + Beat / 🎛 Pick: the god menu in pick mode; the card's command fills beat i (or a new beat). */
  private pickInto(i: number): void {
    const god = this.ctx.features.god;
    if (!god?.pick) {
      this.toast(this.sb.addBeat({}));
      return;
    }
    this.hide();
    god.pick((c) => {
      this.show();
      if (!c) return;
      const sb = this.sb;
      // a place card = a teleport beat; anything else keeps its own placement unless you give it a WHERE
      if (i >= 0 && sb.board.beats[i]) {
        sb.edit((b) => {
          b.beats[i].cmd = c.command;
          b.beats[i].label = `${c.icon} ${c.name}`.slice(0, 40);
        });
      } else this.toast(sb.addBeat({ cmd: c.command, label: `${c.icon} ${c.name}`.slice(0, 40), cam: c.tab === 'teleport' ? 'chase' : 'auto' }));
    });
  }

  private mapPick(fn: (p: { ax: number; az: number }) => void, title: string): void {
    const map = this.ctx.features.map;
    if (!map?.pickPoint) {
      this.toast('error: the map is off');
      return;
    }
    this.hide();
    const ok = map.pickPoint(
      (p) => {
        this.show();
        if (p) fn(p);
      },
      { title, icon: '🎬' },
    );
    if (!ok) this.show();
  }

  // ─────────────────────────────── pad ───────────────────────────────
  private navEls(): HTMLElement[] {
    return this.el ? Array.from(this.el.querySelectorAll<HTMLElement>('[data-nav]')) : [];
  }

  private focusNav(n: number): void {
    const els = this.navEls();
    for (const e of els) e.classList.remove('padfocus');
    if (n < 0 || !els.length) return;
    this.nav = Math.max(0, Math.min(els.length - 1, n));
    els[this.nav].classList.add('padfocus');
    els[this.nav].scrollIntoView?.({ block: 'nearest' });
  }

  update(dt: number): void {
    if (!this.openFlag) return;
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (const g of pads) if (g && g.connected) {
      gp = g;
      break;
    }
    if (!gp) {
      this.padPrev.length = 0;
      return;
    }
    const btn = (i: number) => gp!.buttons[i]?.pressed ?? false;
    const edge = (i: number) => {
      const now = btn(i);
      const was = this.padPrev[i] ?? true;
      this.padPrev[i] = now;
      return now && !was;
    };
    const ay = gp.axes[1] ?? 0;
    const ax = gp.axes[0] ?? 0;
    const dir = btn(12) || ay < -0.55 ? 'up' : btn(13) || ay > 0.55 ? 'down' : btn(14) || ax < -0.55 ? 'left' : btn(15) || ax > 0.55 ? 'right' : '';
    let step = false;
    if (dir !== this.padDir) {
      this.padDir = dir;
      this.padRepeat = 0.38;
      step = !!dir;
    } else if (dir) {
      this.padRepeat -= dt;
      if (this.padRepeat <= 0) {
        this.padRepeat = 0.12;
        step = true;
      }
    }
    const sb = this.sb;
    if (step) {
      if (dir === 'left') this.select(sb.selected - 1);
      else if (dir === 'right') this.select(sb.selected + 1);
      else this.focusNav((this.nav < 0 ? -1 : this.nav) + (dir === 'down' ? 1 : -1));
    }
    if (edge(0)) {
      const el = this.navEls()[this.nav];
      if (el) {
        if (el.tagName === 'INPUT') el.focus();
        else el.click();
      }
    }
    if (edge(1)) {
      if (this.drawer) {
        this.drawer = '';
        this.render();
      } else this.hide();
    }
    if (edge(2)) this.act('add', '');
    if (edge(3)) this.act('action', '');
    const lb = edge(4);
    const rb = edge(5);
    if ((lb || rb) && sb.board.beats[sb.selected]) {
      const i = sb.selected;
      sb.edit((b) => (b.beats[i].t = Math.max(0, Math.min(MAX_LEN - b.beats[i].dur, b.beats[i].t + (rb ? 0.5 : -0.5)))));
    }
  }

  dispose(): void {
    this.hide();
    this.el?.remove();
    this.el = null;
  }
}

function setBeatAt(sb: Storyboard, i: number, where: Beat['where']): void {
  sb.edit((b) => {
    if (b.beats[i]) b.beats[i].where = where;
  });
}
