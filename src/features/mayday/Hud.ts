import './mayday.css';
import { KIND_ICON } from './Sites';
import type { Site } from './types';

export interface HudFlight {
  title: string;
  flight: string;
  agl: number;
  vs: number;
  kmh: number;
  sites: readonly Site[];
  chosen: Site | null;
  chosenIdx: number;
  ap: string;
  hint: string;
  /** Relative bearing to the chosen site (deg, + = right), NaN = none. */
  rel: number;
  dist: number;
}

const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const esc = (s: string) => s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));

/**
 * T7-N05 · Mayday HUD (own DOM, `fade-cine` except the meter / evac counter which are the story of a cinematic
 * moment): the failure panel + ranked sites (green / amber / red), the bearing caret to the chosen site, the "HOLD IT
 * TOGETHER" structure meter during the slide, the evacuation counter + fire clock. Text written at 8 Hz, on change.
 */
export class MaydayHud {
  private panel: HTMLDivElement;
  private caret: HTMLDivElement;
  private caretI: HTMLElement;
  private caretB: HTMLElement;
  private meter: HTMLDivElement;
  private meterL: HTMLElement;
  private fill: HTMLElement;
  private evac: HTMLDivElement;
  private t = 0;
  private last = '';
  private lastEvac = '';
  private lastMeter = '';

  constructor() {
    const p = document.createElement('div');
    p.className = 'md-hud fade-cine off';
    document.body.appendChild(p);
    this.panel = p;
    const c = document.createElement('div');
    c.className = 'md-caret fade-cine off';
    c.innerHTML = '<i>▲</i><b></b>';
    document.body.appendChild(c);
    this.caret = c;
    this.caretI = c.querySelector('i') as HTMLElement;
    this.caretB = c.querySelector('b') as HTMLElement;
    const m = document.createElement('div');
    m.className = 'md-meter keep off';
    m.innerHTML = '<span>HOLD IT TOGETHER</span><div class="md-bar"><div class="md-fill"></div><div class="md-mark"></div></div>';
    document.body.appendChild(m);
    this.meter = m;
    this.meterL = m.querySelector('span') as HTMLElement;
    this.fill = m.querySelector('.md-fill') as HTMLElement;
    const e = document.createElement('div');
    e.className = 'md-evac keep off';
    document.body.appendChild(e);
    this.evac = e;
  }

  hideAll(): void {
    this.panel.classList.add('off');
    this.caret.classList.add('off');
    this.meter.classList.add('off');
    this.evac.classList.add('off');
    this.last = this.lastEvac = this.lastMeter = '';
  }

  flight(realDt: number, f: HudFlight | null): void {
    if (!f) {
      this.panel.classList.add('off');
      this.caret.classList.add('off');
      return;
    }
    // caret every frame (transform only)
    if (Number.isFinite(f.rel)) {
      this.caret.classList.remove('off');
      const r = Math.max(-80, Math.min(80, f.rel));
      this.caretI.style.transform = `translateX(${(r * 2.2).toFixed(0)}px) rotate(${f.rel.toFixed(0)}deg)`;
    } else this.caret.classList.add('off');
    this.t -= realDt;
    if (this.t > 0) return;
    this.t = 0.125;
    let h = `<div class="md-title">${esc(f.title)}</div><div class="md-fl">${esc(f.flight)}</div>`;
    h += `<div>AGL ${Math.round(f.agl)} m · ${f.vs >= 0 ? '↑' : '↓'}${Math.abs(f.vs).toFixed(0)} m/s · ${Math.round(f.kmh)} km/h</div>`;
    for (let i = 0; i < f.sites.length; i++) {
      const s = f.sites[i];
      const sel = f.chosen && f.chosenIdx === i;
      h += `<div class="md-row${sel ? ' sel' : ''}">${sel ? '▸' : '·'} <span class="${s.feas}">●</span> ${KIND_ICON[s.kind]} ${esc(s.name)} · ${km(s.dist)}</div>`;
    }
    if (!f.sites.length) h += '<div class="md-row red">no landing site in reach</div>';
    if (f.ap) h += `<div class="md-ap">${esc(f.ap)}</div>`;
    if (f.hint) h += `<div class="md-hint">${esc(f.hint)}</div>`;
    if (h !== this.last) {
      this.last = h;
      this.panel.innerHTML = h;
    }
    this.panel.classList.remove('off');
    const cb = f.chosen ? `${f.chosen.name} · ${km(f.dist)}` : '';
    if (this.caretB.textContent !== cb) this.caretB.textContent = cb;
  }

  structure(v: number | null): void {
    if (v === null) {
      this.meter.classList.add('off');
      this.lastMeter = '';
      return;
    }
    const k = `${Math.round(v)}`;
    if (k === this.lastMeter) return;
    this.lastMeter = k;
    this.meter.classList.remove('off');
    this.meter.classList.toggle('crit', v >= 80);
    this.fill.style.width = `${Math.min(100, v).toFixed(0)}%`;
    this.meterL.textContent = v >= 100 ? 'THE FUSELAGE BREAKS' : v >= 60 ? `HOLD IT TOGETHER · ${k} % · WINGS AT RISK` : `HOLD IT TOGETHER · ${k} %`;
  }

  evacuation(text: string | null): void {
    if (!text) {
      this.evac.classList.add('off');
      this.lastEvac = '';
      return;
    }
    if (text === this.lastEvac) return;
    this.lastEvac = text;
    this.evac.innerHTML = text;
    this.evac.classList.remove('off');
  }

  dispose(): void {
    this.panel.remove();
    this.caret.remove();
    this.meter.remove();
    this.evac.remove();
  }
}
