import './hero.css';
import type { GameContext } from '../../game/contracts';
import type { HeroState } from './types';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const HINT = 'hold Space: take off · Shift ×2: dash · click: punch / mouse look · Q slam · V blink · 1 2 3 forms · X burst · C camera';

/**
 * H01 · the hero readout (DOM, 0 draw calls): km/h, a MACH badge past the sound barrier, height over the ground, and
 * a key hint for the first seconds on desktop. 6 Hz text writes, only on change.
 */
export class HeroHud {
  private readonly root: HTMLDivElement;
  private readonly speed: HTMLSpanElement;
  private readonly unit: HTMLElement;
  private readonly mach: HTMLSpanElement;
  private readonly alt: HTMLSpanElement;
  private readonly hint: HTMLDivElement;
  private t = 0;
  private hintT = 0;
  private shown = false;
  private last = { kmh: -1, mach: -1, alt: -1, on: false, rec: false, hint: true };

  constructor(private ctx: GameContext) {
    this.root = el('div', 'hero-hud');
    const sp = el('div', 'hh-speed');
    this.speed = el('span', '', '0');
    this.unit = el('b', '', 'km/h');
    sp.append(this.speed, this.unit);
    const sub = el('div', 'hh-sub');
    this.mach = el('span', 'hh-mach off', 'MACH 1.0');
    this.alt = el('span', '', '0 m');
    sub.append(this.mach, this.alt);
    this.hint = el('div', 'hh-hint', HINT);
    this.root.append(sp, sub, this.hint);
    (document.getElementById('ui-root') ?? document.body).append(this.root);
  }

  /** First time the hero shows: the hint stays 9 s. */
  entered(): void {
    if (!this.shown) this.hintT = 9;
    this.shown = true;
  }

  update(realDt: number, on: boolean, s: Readonly<HeroState>): void {
    const L = this.last;
    if (on !== L.on) {
      L.on = on;
      this.root.classList.toggle('on', on);
    }
    if (!on) return;
    const rec = !!this.ctx.ui.recMode;
    if (rec !== L.rec) {
      L.rec = rec;
      this.root.classList.toggle('rec', rec);
    }
    if (this.hintT > 0) this.hintT -= realDt;
    const hint = this.hintT > 0;
    if (hint !== L.hint) {
      L.hint = hint;
      this.hint.classList.toggle('off', !hint);
    }
    this.t -= realDt;
    if (this.t > 0) return;
    this.t = 1 / 6;
    const kmh = Math.round(s.speed * 3.6);
    if (kmh !== L.kmh) {
      L.kmh = kmh;
      this.speed.textContent = kmh.toLocaleString('en-US');
    }
    const m = s.speed > 300 ? Math.round((s.speed / 343) * 100) / 100 : -1;
    if (m !== L.mach) {
      if ((m < 0) !== (L.mach < 0)) this.mach.classList.toggle('off', m < 0);
      L.mach = m;
      if (m > 0) this.mach.textContent = `MACH ${m.toFixed(2)}`;
    }
    const alt = s.mode === 'ground' ? 0 : Math.round(s.agl);
    if (alt !== L.alt) {
      L.alt = alt;
      this.alt.textContent = alt <= 0 ? (s.mode === 'ground' ? 'on foot' : '0 m') : alt >= 10000 ? `${(alt / 1000).toFixed(1)} km up` : `${alt.toLocaleString('en-US')} m up`;
    }
  }

  dispose(): void {
    this.root.remove();
  }
}
