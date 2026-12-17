import type { GameContext } from '../../game/contracts';
import { AB } from './config';
import type { AbyssSystem } from './System';
import './abyss.css';

/**
 * T7-N04 · the sub HUD (DOM): a DEPTH GAUGE under the mode card (your depth, the seabed, test depth in red, the
 * periscope band), and the PERISCOPE (a round eyepiece vignette, crosshair, stadimeter ticks, the bearing and the zoom)
 * while the periscope view is up at periscope depth. `fade-ext` melts with the HUD, `fade-cine` hides in cinematic
 * moments. Never backdrop-filter (T7 rule).
 */
export class Hud {
  private gauge: HTMLDivElement | null = null;
  private mark: HTMLDivElement | null = null;
  private bed: HTMLDivElement | null = null;
  private test: HTMLDivElement | null = null;
  private label: HTMLDivElement | null = null;
  private scope: HTMLDivElement | null = null;
  private brg: HTMLDivElement | null = null;
  private warn: HTMLDivElement | null = null;
  private on = false;
  private lastLabel = '';
  private lastBrg = '';
  private lastWarn = '';
  private t = 0;

  constructor(
    private ctx: GameContext,
    private sys: AbyssSystem,
  ) {}

  init(): void {
    const g = document.createElement('div');
    g.className = 'ab-gauge fade-ext fade-cine';
    g.innerHTML = '<div class="ab-col"><div class="ab-scope-band"></div><div class="ab-test"></div><div class="ab-bed"></div><div class="ab-mark"></div></div><div class="ab-lbl"></div>';
    g.style.display = 'none';
    document.body.appendChild(g);
    this.gauge = g;
    this.mark = g.querySelector('.ab-mark');
    this.bed = g.querySelector('.ab-bed');
    this.test = g.querySelector('.ab-test');
    this.label = g.querySelector('.ab-lbl');
    const s = document.createElement('div');
    s.className = 'ab-periscope fade-cine';
    s.innerHTML = '<div class="ab-ring"></div><div class="ab-cross"></div><div class="ab-stadia"></div><div class="ab-brg"></div>';
    s.style.display = 'none';
    document.body.appendChild(s);
    this.scope = s;
    this.brg = s.querySelector('.ab-brg');
    const w = document.createElement('div');
    w.className = 'ab-warn fade-cine';
    w.style.display = 'none';
    document.body.appendChild(w);
    this.warn = w;
  }

  show(on: boolean): void {
    this.on = on;
    if (this.gauge) this.gauge.style.display = on ? '' : 'none';
    if (!on) {
      if (this.scope) this.scope.style.display = 'none';
      if (this.warn) this.warn.style.display = 'none';
    }
  }

  update(realDt: number): void {
    if (!this.on || !this.gauge) return;
    const p = this.sys.player;
    if (!p) return;
    this.t -= realDt;
    const s = p.sim;
    // depth gauge: 0 … max(test depth × 1.15, seabed), 10 Hz
    if (this.t <= 0) {
      this.t = 0.1;
      const max = Math.max(s.spec.test * 1.15, 60);
      const d = Math.max(0, s.depth);
      const bed = s.level === s.level ? s.level - s.ground : max;
      this.mark!.style.top = `${Math.min(100, (d / max) * 100).toFixed(1)}%`;
      this.bed!.style.top = `${Math.min(100, (bed / max) * 100).toFixed(1)}%`;
      this.test!.style.top = `${Math.min(100, (s.spec.test / max) * 100).toFixed(1)}%`;
      const lbl = `${Math.round(d)} m · bed ${Math.round(bed)} m`;
      if (lbl !== this.lastLabel) {
        this.lastLabel = lbl;
        this.label!.textContent = lbl;
      }
      const warn = s.crushed ? '' : s.depth > s.spec.test ? 'TEST DEPTH — BLOW (hold B)' : s.flood > 0.6 ? 'FLOODING' : bed - d - s.R < 6 && !s.surfaced ? 'SEABED' : '';
      if (warn !== this.lastWarn) {
        this.lastWarn = warn;
        this.warn!.textContent = warn;
        this.warn!.style.display = warn ? '' : 'none';
      }
    }
    // the periscope eyepiece
    const scopeUp = this.sys.cam.mode === 'periscope' && s.depth < AB.periscope + 6;
    if (this.scope) {
      if (scopeUp !== (this.scope.style.display !== 'none')) this.scope.style.display = scopeUp ? '' : 'none';
      if (scopeUp) {
        const deg = ((((this.sys.cam.scopeHeading * 180) / Math.PI) % 360) + 360) % 360;
        // compass: 0 = north (−Z): yaw 0 faces +Z (south)
        const brg = `${String(Math.round((540 - deg) % 360)).padStart(3, '0')}°  ×${this.sys.zoom >= 2 ? 12 : this.sys.zoom >= 1 ? 4 : 1.5}`;
        if (brg !== this.lastBrg) {
          this.lastBrg = brg;
          this.brg!.textContent = brg;
        }
      }
    }
  }

  dispose(): void {
    this.gauge?.remove();
    this.scope?.remove();
    this.warn?.remove();
    this.gauge = this.scope = this.warn = null;
  }
}
