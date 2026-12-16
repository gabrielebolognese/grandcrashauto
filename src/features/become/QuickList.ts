import './quick.css';
import { isMobileDevice } from '../../core/Quality';
import type { GameContext } from '../../game/contracts';
import { registry, type PlayableDef } from '../../game/registry';
import { uiSound } from '../../ui/widgets';
import { BECOME } from './config';
import type { Pick, Swapper } from './Swap';

/**
 * G03 · The Become quick list: Y (pad View + Y, phone long-press ☰) opens 8 tiles = your ★ combos, the god menu's
 * Become favourites, then your recent swaps (with the height you used), then a starter set; altitude chips
 * Here · 500 m · 3 km · 10 km on top. While it is open the world runs in bullet time (quickTimeScale) and gameplay
 * input is blocked ('become.quick'): pick with 1–8 / click / tap / pad A, Q E or LB RB step the height, F / pad X /
 * right-click / long-press a tile ★ pins that combo, Y / Esc / pad B close, Tab = the full list (god menu Become).
 * Desktop: a 4 × 2 card strip low in the middle; phone: a fan of 8 big tiles over the right half (thumb reach).
 */

interface Tile {
  def: PlayableDef;
  agl: number | null;
  kind: 'fav' | 'recent' | 'pick';
  el: HTMLButtonElement | null;
}

const CHIPS: { agl: number | null; label: string }[] = [
  { agl: null, label: 'Here' },
  { agl: 500, label: '500 m' },
  { agl: 3000, label: '3 km' },
  { agl: 10000, label: '10 km' },
];

/** Starter tiles before you have recents (only the ones registered). */
const STARTERS: Pick[] = [
  { id: 'plane.viper', agl: null },
  { id: 'plane.jumbo', agl: 3000 },
  { id: 'car', agl: null },
  { id: 'foot', agl: null },
  { id: 'fleet.monster', agl: null },
  { id: 'trucks.tanker', agl: null },
  { id: 'car.muscle', agl: 500 },
  { id: 'plane.wraith', agl: null },
  { id: 'fleet.bus', agl: null },
  { id: 'plane.prop', agl: null },
];

const OWNER = 'become.quick';
const aglLabel = (a: number | null) => (a === null ? '' : a >= 1000 ? `${+(a / 1000).toFixed(1)} km` : `${Math.round(a)} m`);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);

export class QuickList {
  isOpen = false;
  private el: HTMLDivElement | null = null;
  private tilesEl: HTMLDivElement | null = null;
  private chipsEl: HTMLDivElement | null = null;
  private hintEl: HTMLDivElement | null = null;
  private tiles: Tile[] = [];
  private focus = 0;
  private chip = 0;
  private chipTouched = false;
  private phone = false;
  private closing = 0;
  // time ramp (real seconds)
  private tCur = 1;
  private tFrom = 1;
  private tTo = 1;
  private tT = 0;
  private tDur = 0;
  private holding = false;
  // pad
  private padPrev: boolean[] = [];
  private padDir: 'up' | 'down' | 'left' | 'right' | null = null;
  private padRepeat = 0;
  private keyBound = false;
  private lpTimer = 0;
  private lpFired = false;

  constructor(private readonly ctx: GameContext, private readonly swap: Swapper) {}

  init(): void {
    if (!this.keyBound && typeof window !== 'undefined') {
      this.keyBound = true;
      window.addEventListener('keydown', this.onKey, true);
    }
  }

  dispose(): void {
    if (this.isOpen) this.close(false, true);
    if (this.keyBound) window.removeEventListener('keydown', this.onKey, true);
    this.keyBound = false;
    window.clearTimeout(this.lpTimer);
    this.el?.remove();
    this.el = null;
  }

  // ─────────────────────────────── open / close ───────────────────────────────
  /** Open it (phone = the right-half fan). Report text for the agent. */
  open(phone?: boolean): string {
    const { ctx } = this;
    if (ctx.game.state === 'paused' && !ctx.nav?.mapOpen) ctx.game.resume();
    if (ctx.game.state !== 'driving') return 'error: the quick list opens while playing';
    if (ctx.features.god?.isOpen) ctx.features.god.close();
    if (this.isOpen) return this.report();
    this.phone = phone ?? (ctx.input.lastDevice === 'touch' || (isMobileDevice() && ctx.input.lastDevice !== 'gamepad' && ctx.input.lastDevice !== 'keyboard'));
    this.tiles = this.build();
    this.focus = 0;
    this.chip = 0;
    this.chipTouched = false;
    this.ensureDom();
    this.render();
    this.isOpen = true;
    this.closing = 0;
    this.el!.classList.toggle('phone', this.phone);
    this.el!.classList.remove('bq-going');
    this.el!.classList.add('open');
    ctx.game.blockInput(OWNER, true);
    ctx.input.clearActions();
    this.ramp(Math.max(0, Math.min(1, Number(BECOME.quickTimeScale) || 0)), Math.max(0.01, BECOME.quickRampS));
    this.padPrev = [];
    this.padDir = null;
    uiSound('confirm');
    ctx.events.emit('vibrate', { pattern: 10 });
    ctx.events.emit('become.quick', { open: true });
    // Z02 predictive warm-up: whatever owns these playables may compile them now, before you pick (once per key)
    for (const t of this.tiles) ctx.events.emit('perf.prewarm', { key: `became:${t.def.id}` });
    return this.report();
  }

  /** picked = a swap happened (time snaps back at once). */
  close(picked = false, instant = false): void {
    if (!this.isOpen) return;
    const { ctx } = this;
    this.isOpen = false;
    window.clearTimeout(this.lpTimer);
    ctx.game.blockInput(OWNER, false);
    ctx.input.clearActions();
    if (picked || instant) this.releaseTime();
    else this.ramp(1, 0.16);
    if (this.el) {
      if (picked && !instant) {
        this.el.classList.add('bq-going');
        this.closing = 0.22;
      } else this.el.classList.remove('open');
    }
    ctx.events.emit('become.quick', { open: false });
  }

  toggle(phone?: boolean): string {
    if (this.isOpen) {
      uiSound('back');
      this.close();
      return 'quick list closed';
    }
    return this.open(phone);
  }

  report(): string {
    const rows = this.tiles.map((t, i) => `${i + 1} ${t.def.icon} ${t.def.id}${t.agl !== null ? ` @ ${aglLabel(t.agl)}` : ''}${t.kind === 'fav' ? ' ★' : ''}`);
    return `quick list (height ${CHIPS[this.chip].label}): ${rows.join(' · ') || 'empty'}`;
  }

  /** The tiles as the quick list would show them now (agent state / `become quick`). */
  preview(): string[] {
    return this.build().map((t) => `${t.def.id}${t.agl !== null ? `@${t.agl}` : ''}`);
  }

  // ─────────────────────────────── content ───────────────────────────────
  private build(): Tile[] {
    const max = Math.max(1, Math.min(8, Math.round(Number(BECOME.quickMax) || 8)));
    const out: Tile[] = [];
    const seen = new Set<string>();
    const add = (id: string, agl: number | null, kind: Tile['kind']) => {
      if (out.length >= max) return;
      const def = registry.playable(id);
      if (!def) return;
      const key = `${id}@${agl ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ def, agl, kind, el: null });
    };
    const s = this.swap.store.data;
    for (const p of s.fav) add(p.id, p.agl, 'fav');
    // the god menu's ★ Become cards (raw read: never merge another feature's save defaults)
    const god = (this.ctx.save.data.features as Record<string, unknown> | undefined)?.god as { fav?: unknown } | undefined;
    if (Array.isArray(god?.fav)) for (const k of god!.fav as unknown[]) if (typeof k === 'string' && k.startsWith('become:')) add(k.slice(7), null, 'fav');
    const cur = this.swap.currentId();
    for (const p of s.recent) if (p.id !== cur || p.agl !== null) add(p.id, p.agl, 'recent'); // you already are that, here
    for (const p of STARTERS) add(p.id, p.agl, 'pick');
    // still room: one of every group not shown yet
    for (const d of registry.playables()) {
      if (out.length >= max) break;
      if (!out.some((t) => t.def.group === d.group)) add(d.id, null, 'pick');
    }
    return out;
  }

  // ─────────────────────────────── DOM ───────────────────────────────
  private ensureDom(): void {
    if (this.el) return;
    const el = document.createElement('div');
    el.className = 'feat-become-quick';
    el.dataset.feature = 'become';
    el.innerHTML =
      '<div class="bq-dim"></div>' +
      '<div class="bq-panel" role="dialog" aria-label="Become quick list">' +
      '<div class="bq-head"><div class="bq-title"><span class="bq-mask">🎭</span>BECOME</div><div class="bq-chips"></div><button class="bq-x" aria-label="Close">✕</button></div>' +
      '<div class="bq-tiles"></div>' +
      '<div class="bq-hint"></div>' +
      '</div>';
    this.tilesEl = el.querySelector('.bq-tiles');
    this.chipsEl = el.querySelector('.bq-chips');
    this.hintEl = el.querySelector('.bq-hint');
    el.querySelector('.bq-dim')!.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      uiSound('back');
      this.close();
    });
    el.querySelector('.bq-x')!.addEventListener('click', (e) => {
      e.stopPropagation();
      uiSound('back');
      this.close();
    });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    (document.getElementById('ui-root') ?? document.body).append(el);
    this.el = el;
  }

  private render(): void {
    const tl = this.tilesEl;
    const cl = this.chipsEl;
    if (!tl || !cl) return;
    cl.textContent = '';
    CHIPS.forEach((c, i) => {
      const b = document.createElement('button');
      b.className = 'bq-chip' + (i === this.chip ? ' on' : '');
      b.textContent = c.label;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setChip(i, true);
      });
      cl.append(b);
    });
    tl.textContent = '';
    const cur = this.swap.currentId();
    this.tiles.forEach((t, i) => {
      const b = document.createElement('button');
      b.className = 'bq-tile';
      b.style.setProperty('--i', String(i));
      b.style.setProperty('--acc', ACCENT[t.def.group] ?? '#b8a6e8');
      const sub = t.def.air ? 'flies' : t.def.group === 'Characters' ? 'on foot' : t.def.group.replace(/s$/, '').toLowerCase();
      b.innerHTML =
        `<span class="bq-key">${i + 1}</span>` +
        `<span class="bq-ico">${esc(t.def.icon || '🎭')}</span>` +
        `<span class="bq-name">${esc(shortName(t.def.name))}</span>` +
        `<span class="bq-sub"><span class="bq-alt"></span>${esc(sub)}</span>` +
        (t.def.id === cur ? '<span class="bq-you">YOU</span>' : '') +
        `<span class="bq-star">★</span>`;
      b.addEventListener('pointerenter', (e) => {
        if (e.pointerType === 'mouse') this.setFocus(i);
      });
      b.addEventListener('pointerdown', (e) => {
        if (e.button === 2) {
          e.preventDefault();
          this.pin(i);
          return;
        }
        if (e.pointerType !== 'mouse') {
          // long-press a tile = ★ pin the combo
          this.lpFired = false;
          window.clearTimeout(this.lpTimer);
          this.lpTimer = window.setTimeout(() => {
            this.lpFired = true;
            this.pin(i);
          }, 520);
        }
      });
      const cancel = () => window.clearTimeout(this.lpTimer);
      b.addEventListener('pointerleave', cancel);
      b.addEventListener('pointercancel', cancel);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        window.clearTimeout(this.lpTimer);
        if (this.lpFired) {
          this.lpFired = false;
          return;
        }
        this.pick(i);
      });
      t.el = b;
      tl.append(b);
    });
    if (!this.tiles.length) tl.innerHTML = '<div class="bq-empty">Nothing to become yet</div>';
    this.refreshTiles();
    this.setFocus(this.focus);
    if (this.hintEl) {
      const pad = this.ctx.input.lastDevice === 'gamepad';
      this.hintEl.textContent = this.phone
        ? 'Tap to become · long-press = ★ · ☰ → Become = everything'
        : pad
          ? 'A become · LB/RB height · X ★ · B close · GOD = everything'
          : '1–8 become · Q/E height · F ★ · Y close · Tab = everything';
    }
  }

  /** Height label + ★ of every tile (the chip changed / a pin). */
  private refreshTiles(): void {
    for (const t of this.tiles) {
      const el = t.el;
      if (!el) continue;
      const agl = this.aglOf(t);
      const alt = el.querySelector('.bq-alt');
      if (alt) alt.textContent = agl !== null ? `@ ${aglLabel(agl)} · ` : '';
      el.classList.toggle('fav', this.swap.isPinned(t.def.id, t.agl) || t.kind === 'fav');
    }
    if (this.chipsEl) this.chipsEl.querySelectorAll('.bq-chip').forEach((c, i) => c.classList.toggle('on', i === this.chip));
  }

  /** A tile's height: the chip you picked in this open wins, else the combo's own height. */
  private aglOf(t: Tile): number | null {
    if (this.chipTouched) return CHIPS[this.chip].agl;
    return t.agl;
  }

  private setFocus(i: number): void {
    const n = this.tiles.length;
    if (!n) return;
    this.focus = ((i % n) + n) % n;
    this.tiles.forEach((t, k) => t.el?.classList.toggle('focus', k === this.focus));
  }

  private setChip(i: number, touched: boolean): void {
    this.chip = ((i % CHIPS.length) + CHIPS.length) % CHIPS.length;
    if (touched) this.chipTouched = true;
    uiSound('click');
    this.refreshTiles();
  }

  private pin(i: number): void {
    const t = this.tiles[i];
    if (!t) return;
    const agl = this.aglOf(t);
    const on = this.swap.togglePin(t.def.id, agl);
    t.agl = agl;
    t.kind = on ? 'fav' : 'recent';
    uiSound('toggle');
    this.ctx.events.emit('vibrate', { pattern: 16 });
    this.ctx.events.emit('toast', { text: on ? `★ ${t.def.name}${agl !== null ? ` @ ${aglLabel(agl)}` : ''} pinned to the quick list` : `☆ ${t.def.name} unpinned`, ms: 1400 });
    this.refreshTiles();
  }

  /** Become tile i. */
  pick(i: number): string {
    const t = this.tiles[i];
    if (!t || !this.isOpen) return 'error: no tile ' + (i + 1);
    const agl = this.aglOf(t);
    t.el?.classList.add('bq-picked');
    this.close(true);
    uiSound('confirm');
    const rep = this.swap.become(t.def.id, { agl });
    if (rep.startsWith('error')) this.ctx.events.emit('toast', { text: `⚠ ${rep.slice(7)}`, ms: 2200 });
    return rep;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  uiUpdate(realDt: number): void {
    if (this.holding) this.stepTime(realDt);
    if (this.closing > 0) {
      this.closing -= realDt;
      if (this.closing <= 0) this.el?.classList.remove('open', 'bq-going');
    }
    if (!this.isOpen) return;
    const { ctx } = this;
    if (ctx.game.state !== 'driving' || ctx.features.god?.isOpen || ctx.nav?.mapOpen) {
      this.close(false, true);
      return;
    }
    this.pollPad(realDt);
  }

  // ─────────────────────────────── keys ───────────────────────────────
  private readonly onKey = (e: KeyboardEvent): void => {
    if (!this.isOpen) return;
    const c = e.code;
    let used = true;
    const dig = /^(Digit|Numpad)([1-8])$/.exec(c);
    const cols = this.phone ? 2 : 4;
    if (dig) {
      if (!e.repeat) this.pick(parseInt(dig[2], 10) - 1);
    } else if (c === 'Escape' || c === 'KeyY' || c === 'Backspace') {
      if (!e.repeat) {
        uiSound('back');
        this.close();
      }
    } else if (c === 'Enter' || c === 'Space' || c === 'NumpadEnter') {
      if (!e.repeat) this.pick(this.focus);
    } else if (c === 'ArrowLeft' || c === 'KeyA') this.setFocus(this.focus - 1);
    else if (c === 'ArrowRight' || c === 'KeyD') this.setFocus(this.focus + 1);
    else if (c === 'ArrowUp' || c === 'KeyW') this.setFocus(this.focus - cols);
    else if (c === 'ArrowDown' || c === 'KeyS') this.setFocus(this.focus + cols);
    else if (c === 'KeyQ' || c === 'PageDown' || c === 'BracketLeft' || c === 'Minus') this.setChip(this.chip - 1, true);
    else if (c === 'KeyE' || c === 'PageUp' || c === 'BracketRight' || c === 'Equal') this.setChip(this.chip + 1, true);
    else if (c === 'KeyF') {
      if (!e.repeat) this.pin(this.focus);
    } else if (c === 'Tab') {
      if (!e.repeat) {
        this.close(false, true);
        this.ctx.features.god?.open('become');
      }
    } else used = false;
    if (used) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };

  // ─────────────────────────────── pad (raw: input is blocked while open) ───────────────────────────────
  private pollPad(dt: number): void {
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (const g of pads) {
      if (g && g.connected) {
        gp = g;
        break;
      }
    }
    if (!gp) {
      this.padPrev = [];
      this.padDir = null;
      return;
    }
    const btn = (i: number) => gp!.buttons[i]?.pressed ?? false;
    const edge = (i: number) => {
      const now = btn(i);
      const was = this.padPrev[i] ?? true; // held when it opened = not a press
      this.padPrev[i] = now;
      return now && !was;
    };
    const view = btn(8);
    const ax = gp.axes[0] ?? 0;
    const ay = gp.axes[1] ?? 0;
    const dir = view ? null : btn(12) || ay < -0.55 ? 'up' : btn(13) || ay > 0.55 ? 'down' : btn(14) || ax < -0.55 ? 'left' : btn(15) || ax > 0.55 ? 'right' : null;
    const cols = this.phone ? 2 : 4;
    const move = (d: 'up' | 'down' | 'left' | 'right') => this.setFocus(this.focus + (d === 'left' ? -1 : d === 'right' ? 1 : d === 'up' ? -cols : cols));
    if (dir !== this.padDir) {
      this.padDir = dir;
      this.padRepeat = 0.38;
      if (dir) move(dir);
    } else if (dir) {
      this.padRepeat -= dt;
      if (this.padRepeat <= 0) {
        this.padRepeat = 0.12;
        move(dir);
      }
    }
    if (edge(0)) {
      this.pick(this.focus);
      return;
    }
    if (edge(1)) {
      uiSound('back');
      this.close();
      return;
    }
    if (edge(2)) this.pin(this.focus);
    if (edge(4) || edge(6)) this.setChip(this.chip - 1, true);
    if (edge(5) || edge(7)) this.setChip(this.chip + 1, true);
  }

  // ─────────────────────────────── bullet time while picking ───────────────────────────────
  private ramp(to: number, dur: number): void {
    this.tFrom = this.tCur;
    this.tTo = to;
    this.tT = 0;
    this.tDur = Math.max(0.001, dur);
    this.holding = true;
    this.stepTime(0);
  }

  private stepTime(dt: number): void {
    this.tT += dt;
    const k = Math.min(1, this.tT / this.tDur);
    const e = 1 - (1 - k) * (1 - k);
    this.tCur = this.tFrom + (this.tTo - this.tFrom) * e;
    if (k >= 1 && this.tTo >= 1) {
      this.releaseTime();
      return;
    }
    this.ctx.game.holdTimeScale(OWNER, this.tCur);
  }

  private releaseTime(): void {
    this.holding = false;
    this.tCur = 1;
    this.ctx.game.holdTimeScale(OWNER, null);
  }
}

const ACCENT: Record<string, string> = {
  Cars: '#ff7a6b', Trucks: '#ffb38a', Machines: '#ffe39a', Planes: '#5cc8d6', Jets: '#8fd0ec', Helicopters: '#9ee0c8',
  Ships: '#2aa3c4', Characters: '#f39ac2', Other: '#b8a6e8',
};

/** "Viper (Saltworks V-1)" → "Viper"; long names keep 18 chars. */
function shortName(n: string): string {
  const s = n.replace(/\s*\(.*\)\s*$/, '');
  return s.length > 18 ? s.slice(0, 17) + '…' : s;
}
