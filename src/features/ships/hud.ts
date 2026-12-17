import './ship-hud.css';
import { TELEGRAPH, TELEGRAPH_NAMES } from './ShipController';

/**
 * SH02 · the helm HUD (DOM, bottom-left; on phones beside the drive stick): the engine-order telegraph (8 positions,
 * the rung one lit, a needle for the real shaft order catching up), or a throttle bar for small boats; speed in knots
 * (+ km/h), compass heading, rudder angle, and tags (OVERDRIVE, ANCHOR, BEACHED, CHAIN, AIRBORNE…). DOM writes only on
 * change; text at 10 Hz.
 */

export interface ShipHudState {
  name: string;
  small: boolean;
  tel: number;
  /** actual shaft order −1 … 1.1 (×4 thrust in OVERDRIVE) */
  n: number;
  throttle: number;
  kn: number;
  kmh: number;
  heading: number;
  /** rudder angle deg, + = starboard */
  rudder: number;
  overdrive: boolean;
  anchor: 'up' | 'running' | 'holding';
  beached: boolean;
  airborne: boolean;
  sinking: boolean;
  /** SH03: '34 % flooded · list 12° P · trim 6°' ('' = dry) */
  flood: string;
  crash: boolean;
  /** HUD hint line (desktop keys) */
  hint: string;
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const SHORT = ['FULL', 'HALF', 'SLOW', 'STOP', 'SLOW', 'HALF', 'FULL', 'FLANK'];

export class ShipHud {
  readonly el: HTMLDivElement;
  private rows: HTMLDivElement[] = [];
  private needle: HTMLDivElement;
  private tel: HTMLDivElement;
  private thr: HTMLDivElement;
  private thrFill: HTMLDivElement;
  private nameEl: HTMLDivElement;
  private knEl: HTMLSpanElement;
  private kmhEl: HTMLSpanElement;
  private hdgEl: HTMLDivElement;
  private rudMark: HTMLDivElement;
  private tagsEl: HTMLDivElement;
  private hintEl: HTMLDivElement;
  private shown = false;
  private textT = 0;
  private last = { tel: -1, kn: '', kmh: '', hdg: '', tags: '', name: '', hint: '', small: -1, needle: '', rud: '', thr: '' };

  constructor() {
    const div = (cls: string, text = '') => {
      const d = document.createElement('div');
      d.className = cls;
      if (text) d.textContent = text;
      return d;
    };
    this.el = div('shp-hud fade-cine');
    this.nameEl = div('shp-name');
    this.tel = div('shp-tel');
    // FLANK at the top … FULL ASTERN at the bottom
    for (let i = TELEGRAPH.length - 1; i >= 0; i--) {
      const r = div(`shp-row${i < 3 ? ' astern' : i === 3 ? ' stop' : ''}`);
      r.textContent = SHORT[i];
      r.title = TELEGRAPH_NAMES[i];
      this.rows[i] = r;
      this.tel.append(r);
    }
    this.needle = div('shp-needle');
    this.tel.append(this.needle);
    this.thr = div('shp-thr');
    this.thrFill = div('shp-thr-fill');
    this.thr.append(this.thrFill, div('shp-thr-zero'));
    const main = div('shp-main');
    const spd = div('shp-speed');
    this.knEl = document.createElement('span');
    this.knEl.className = 'shp-kn';
    this.kmhEl = document.createElement('span');
    this.kmhEl.className = 'shp-kmh';
    const unit = document.createElement('span');
    unit.className = 'shp-unit';
    unit.textContent = 'kn';
    spd.append(this.knEl, unit, this.kmhEl);
    this.hdgEl = div('shp-hdg');
    const rud = div('shp-rud');
    rud.append(div('shp-rud-l', 'P'), div('shp-rud-track'), div('shp-rud-r', 'S'));
    this.rudMark = div('shp-rud-mark');
    rud.append(this.rudMark);
    this.tagsEl = div('shp-tags');
    main.append(this.nameEl, spd, this.hdgEl, rud, this.tagsEl);
    const wrap = div('shp-body');
    wrap.append(this.tel, this.thr, main);
    this.hintEl = div('shp-hint fade-ext');
    this.el.append(wrap, this.hintEl);
  }

  mount(): void {
    if (this.el.parentElement) return;
    (document.getElementById('ui-root') ?? document.body).append(this.el);
  }

  show(on: boolean): void {
    if (on === this.shown) return;
    this.shown = on;
    if (on) this.mount();
    this.el.classList.toggle('on', on);
  }

  /** Telegraph rung: the new row flashes. */
  ring(tel: number): void {
    const r = this.rows[tel];
    if (!r) return;
    r.classList.remove('ring');
    void r.offsetWidth;
    r.classList.add('ring');
  }

  update(dt: number, s: ShipHudState): void {
    if (!this.shown) return;
    const L = this.last;
    const small = s.small ? 1 : 0;
    if (small !== L.small) {
      L.small = small;
      this.el.classList.toggle('small', s.small);
    }
    if (s.tel !== L.tel) {
      if (L.tel >= 0) this.rows[L.tel]?.classList.remove('lit');
      this.rows[s.tel]?.classList.add('lit');
      L.tel = s.tel;
    }
    // needle: the real shaft order (rows are 1 unit apart, FLANK at the top)
    const pos = this.telPos(s.n);
    const nd = `${(pos * 100).toFixed(1)}%`;
    if (nd !== L.needle) {
      L.needle = nd;
      this.needle.style.top = nd;
    }
    if (s.small) {
      const t = Math.max(-1, Math.min(1, s.throttle));
      const th = `${Math.round(t * 50)}`;
      if (th !== L.thr) {
        L.thr = th;
        this.thrFill.style.height = `${Math.abs(t) * 50}%`;
        this.thrFill.style.bottom = t >= 0 ? '50%' : `${50 - Math.abs(t) * 50}%`;
        this.thrFill.classList.toggle('rev', t < 0);
      }
    }
    const rd = `${(50 + Math.max(-1, Math.min(1, s.rudder / 35)) * 46).toFixed(1)}%`;
    if (rd !== L.rud) {
      L.rud = rd;
      this.rudMark.style.left = rd;
    }
    this.textT -= dt;
    if (this.textT > 0) return;
    this.textT = 0.1;
    if (s.name !== L.name) {
      L.name = s.name;
      this.nameEl.textContent = s.name;
    }
    const kn = s.kn < 9.95 ? s.kn.toFixed(1) : String(Math.round(s.kn));
    if (kn !== L.kn) {
      L.kn = kn;
      this.knEl.textContent = kn;
    }
    const kmh = `${Math.round(s.kmh)} km/h`;
    if (kmh !== L.kmh) {
      L.kmh = kmh;
      this.kmhEl.textContent = kmh;
    }
    const h = Math.round(((s.heading % 360) + 360) % 360);
    const hdg = `HDG ${String(h).padStart(3, '0')}° ${COMPASS[Math.round(h / 45) % 8]} · ${s.small ? (s.throttle > 0.05 ? 'GAS' : s.throttle < -0.05 ? 'REVERSE' : 'IDLE') : TELEGRAPH_NAMES[s.tel]}`;
    if (hdg !== L.hdg) {
      L.hdg = hdg;
      this.hdgEl.textContent = hdg;
    }
    let tags = '';
    if (s.overdrive) tags += '<b class="od">OVERDRIVE</b>';
    if (s.crash) tags += '<b class="crash">CRASH STOP</b>';
    if (s.anchor === 'running') tags += '<b class="anc">⚓ CHAIN RUNNING</b>';
    else if (s.anchor === 'holding') tags += '<b class="anc">⚓ AT ANCHOR</b>';
    if (s.beached) tags += '<b class="beach">BEACHED · R refloats</b>';
    if (s.airborne) tags += '<b class="air">AIRBORNE</b>';
    if (s.sinking) tags += `<b class="sink">SINKING${s.flood ? ` · ${s.flood}` : ''}</b>`;
    else if (s.flood) tags += `<b class="sink">${s.flood}</b>`;
    if (tags !== L.tags) {
      L.tags = tags;
      this.tagsEl.innerHTML = tags;
    }
    if (s.hint !== L.hint) {
      L.hint = s.hint;
      this.hintEl.textContent = s.hint;
    }
  }

  /** 0 (FLANK row centre at the top) … 1 (FULL ASTERN at the bottom) for a shaft order. */
  private telPos(n: number): number {
    // piecewise linear through the telegraph positions
    const T = TELEGRAPH;
    let idx = 0;
    if (n <= T[0]) idx = 0;
    else if (n >= T[T.length - 1]) idx = T.length - 1;
    else {
      for (let i = 1; i < T.length; i++) {
        if (n <= T[i]) {
          idx = i - 1 + (n - T[i - 1]) / (T[i] - T[i - 1]);
          break;
        }
      }
    }
    const rows = T.length;
    return (rows - 1 - idx + 0.5) / rows;
  }

  dispose(): void {
    this.el.remove();
  }
}
