import './heli.css';

/**
 * P05 · the cockpit HUD (DOM, bottom-left; on phones beside the move stick): collective bar, name, speed, height above
 * ground, vertical speed, rotor rpm, heading, a warning line (TAIL ROTOR · SPIN-OUT, ENGINE OUT · AUTOROTATE,
 * BLADES LOST, DASH, RAMP…) and the desktop key hint. DOM writes only on change, text at CONFIG.features.heli.hudHz.
 */

export interface HeliHudState {
  name: string;
  kmh: number;
  agl: number;
  vs: number;
  rpm: number;
  collective: number;
  heading: number;
  warn: string;
  red: boolean;
  hint: string;
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

export class HeliHud {
  readonly el: HTMLDivElement;
  private fill: HTMLDivElement;
  private nameEl: HTMLDivElement;
  private spd: HTMLDivElement;
  private alt: HTMLDivElement;
  private vs: HTMLDivElement;
  private rpm: HTMLDivElement;
  private hdg: HTMLDivElement;
  private warnEl: HTMLDivElement;
  private hintEl: HTMLDivElement;
  private shown = false;
  private textT = 0;
  private last = { name: '', spd: '', alt: '', vs: '', rpm: '', hdg: '', warn: '', red: false, hint: '', col: -1 };

  constructor() {
    const div = (cls: string, text = '') => {
      const d = document.createElement('div');
      d.className = cls;
      if (text) d.textContent = text;
      return d;
    };
    this.el = div('hel-hud');
    const body = div('hel-body');
    const col = div('hel-col');
    this.fill = div('hel-col-fill');
    col.append(this.fill, div('hel-col-tag', 'COL'));
    const main = div('hel-main');
    this.nameEl = div('hel-name');
    const grid = div('hel-grid');
    const pair = (k: string, big = false) => {
      const v = div(`hel-v${big ? ' big' : ''}`, '–');
      const cell = div('');
      cell.append(div('hel-k', k), v);
      grid.append(cell);
      return v;
    };
    this.spd = pair('KM/H', true);
    this.alt = pair('ALT AGL', true);
    this.vs = pair('V/S');
    this.rpm = pair('ROTOR');
    this.hdg = pair('HDG');
    main.append(this.nameEl, grid);
    this.warnEl = div('hel-warn');
    this.hintEl = div('hel-hint');
    main.append(this.warnEl, this.hintEl);
    body.append(col, main);
    this.el.append(body);
    (document.getElementById('ui-root') ?? document.body).append(this.el);
  }

  show(on: boolean): void {
    if (on === this.shown) return;
    this.shown = on;
    this.el.classList.toggle('on', on);
    this.textT = 0;
  }

  update(realDt: number, s: HeliHudState, hz: number): void {
    if (!this.shown) return;
    const L = this.last;
    const col = Math.round(s.collective * 100);
    if (col !== L.col) {
      L.col = col;
      this.fill.style.height = `${col}%`;
    }
    this.textT -= realDt;
    if (this.textT > 0) return;
    this.textT = 1 / Math.max(1, hz);
    const set = (el: HTMLElement, key: 'name' | 'spd' | 'alt' | 'vs' | 'rpm' | 'hdg' | 'warn' | 'hint', v: string) => {
      if (L[key] === v) return;
      L[key] = v;
      el.textContent = v;
    };
    set(this.nameEl, 'name', s.name);
    set(this.spd, 'spd', String(Math.round(s.kmh)));
    set(this.alt, 'alt', s.agl < 1000 ? `${Math.max(0, Math.round(s.agl))} m` : `${(s.agl / 1000).toFixed(1)} km`);
    set(this.vs, 'vs', `${s.vs >= 0 ? '+' : ''}${s.vs.toFixed(1)}`);
    set(this.rpm, 'rpm', `${Math.round(s.rpm * 100)} %`);
    const h = ((Math.round(s.heading) % 360) + 360) % 360;
    set(this.hdg, 'hdg', `${String(h).padStart(3, '0')} ${COMPASS[Math.round(h / 45) % 8]}`);
    set(this.warnEl, 'warn', s.warn);
    if (s.red !== L.red) {
      L.red = s.red;
      this.warnEl.classList.toggle('red', s.red);
    }
    set(this.hintEl, 'hint', s.hint);
  }

  dispose(): void {
    this.el.remove();
  }
}
