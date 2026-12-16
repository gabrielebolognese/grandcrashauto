import './rails-hud.css';

/**
 * R03 · Cab HUD (DOM, bottom-left; above the drive stick on phones): speed (km/h), the throttle / brake lever
 * (−8 … +8 notches), tags (RUNAWAY, E-BRAKE, DERAILED, OBSTACLE), the next curve's limit and distance, and a key hint.
 * DOM writes only on change; text at 10 Hz.
 */

export interface RailHudState {
  name: string;
  kmh: number;
  notch: number;
  ebrake: boolean;
  runaway: boolean;
  derailed: boolean;
  obstacle: number;
  limitKmh: number;
  limitAt: number;
  cars: number;
  hint: string;
}

export class RailHud {
  readonly el: HTMLDivElement;
  private nameEl: HTMLDivElement;
  private spdEl: HTMLSpanElement;
  private fill: HTMLDivElement;
  private tagsEl: HTMLDivElement;
  private limEl: HTMLDivElement;
  private hintEl: HTMLDivElement;
  private shown = false;
  private textT = 0;
  private last = { name: '', kmh: '', lever: -1, tags: '', lim: '', hint: '' };

  constructor() {
    const div = (cls: string, text = '') => {
      const d = document.createElement('div');
      d.className = cls;
      if (text) d.textContent = text;
      return d;
    };
    this.el = div('rl-hud');
    const body = div('rl-body');
    const lever = div('rl-lever');
    this.fill = div('rl-fill');
    lever.append(div('rl-zero'), this.fill, div('rl-lab rl-p', 'P'), div('rl-lab rl-b', 'B'));
    const main = div('rl-main');
    this.nameEl = div('rl-name');
    const spd = div('rl-speed');
    this.spdEl = document.createElement('span');
    this.spdEl.className = 'rl-kmh';
    const unit = document.createElement('span');
    unit.className = 'rl-unit';
    unit.textContent = 'km/h';
    spd.append(this.spdEl, unit);
    this.limEl = div('rl-lim');
    this.tagsEl = div('rl-tags');
    main.append(this.nameEl, spd, this.limEl, this.tagsEl);
    body.append(lever, main);
    this.hintEl = div('rl-hint');
    this.el.append(body, this.hintEl);
  }

  show(on: boolean): void {
    if (on === this.shown) return;
    this.shown = on;
    if (on && !this.el.parentElement) (document.getElementById('ui-root') ?? document.body).append(this.el);
    this.el.classList.toggle('on', on);
  }

  update(dt: number, s: RailHudState): void {
    if (!this.shown) return;
    const L = this.last;
    const n = Math.max(-1, Math.min(1, s.runaway ? 1 : s.notch));
    const lever = (Math.round(n * 8) + 8) * 4 + (s.ebrake ? 2 : 0) + (s.runaway ? 1 : 0);
    if (lever !== L.lever) {
      L.lever = lever;
      this.fill.style.height = `${Math.abs(n) * 50}%`;
      this.fill.style.bottom = n >= 0 ? '50%' : `${50 - Math.abs(n) * 50}%`;
      this.fill.classList.toggle('brake', n < 0 || s.ebrake);
      this.fill.classList.toggle('run', s.runaway);
    }
    this.textT -= dt;
    if (this.textT > 0) return;
    this.textT = 0.1;
    if (s.name !== L.name) this.nameEl.textContent = L.name = s.name;
    const kmh = String(Math.round(s.kmh));
    if (kmh !== L.kmh) this.spdEl.textContent = L.kmh = kmh;
    let lim = '';
    if (s.limitKmh < 400 && s.limitAt < 1500) {
      const over = s.kmh > s.limitKmh * 1.05;
      lim = `${over ? '⚠ ' : ''}CURVE ${Math.round(s.limitKmh)} in ${Math.round(s.limitAt / 10) * 10} m`;
    }
    if (lim !== L.lim) {
      L.lim = lim;
      this.limEl.textContent = lim;
      this.limEl.classList.toggle('over', lim.startsWith('⚠'));
    }
    let tags = `<b class="cars">${s.cars} cars</b>`;
    if (s.runaway) tags += '<b class="run">RUNAWAY · NO BRAKES</b>';
    else if (s.ebrake) tags += '<b class="eb">EMERGENCY BRAKE</b>';
    if (s.derailed) tags += '<b class="der">DERAILED · R re-rails</b>';
    if (s.obstacle < 400) tags += `<b class="obs">OBSTACLE ${Math.round(s.obstacle)} m</b>`;
    if (tags !== L.tags) this.tagsEl.innerHTML = L.tags = tags;
    if (s.hint !== L.hint) this.hintEl.textContent = L.hint = s.hint;
  }

  dispose(): void {
    this.el.remove();
  }
}
