import type { ShotKind } from '../../camera/director/Shots';
import type { DirectorView } from '../../camera/director/Director';
import type { GameContext } from '../../game/contracts';
import type { DirectorConfig } from './config';
import './director.css';

const LABELS: Record<ShotKind, string> = {
  anticipation: 'WAITING FOR IT',
  track: 'LOW TRACK',
  orbit: 'ORBIT',
  flyby: 'FLYBY',
  wide: 'WIDE',
  top: 'TOP',
  witness: 'WITNESS',
  timber: 'TIMBER',
  worm: 'LOOKING UP',
  crown: 'DROP ZONE',
  trunk: 'CRANE UP',
};

/** Minimum letterbox time (U03 rule: no flicker). */
const MIN_ON_MS = 1200;

/**
 * F03 overlays (DOM only, 0 draw calls): the 2.39:1 letterbox + HUD fade while the director films, the shot tag, the
 * witness cam's phone frame (9:16 window, ● REC, a running timestamp) and the lens hit (a cracked-glass star + dirt
 * spatter for a second). Uses U03's `ui.setCinematic` once it exists.
 */
export class DirectorOverlay implements DirectorView {
  private root: HTMLDivElement | null = null;
  private label: HTMLDivElement | null = null;
  private takeEl: HTMLDivElement | null = null;
  private phone: HTMLDivElement | null = null;
  private stamp: HTMLSpanElement | null = null;
  private crack: HTMLDivElement | null = null;
  private crackSvg: SVGSVGElement | null = null;
  private dirt: HTMLDivElement[] = [];
  private cineOn = false;
  private onAt = 0;
  private offAt = -1;
  private witnessT = -1;
  private stampShown = -1;
  private crackT = -1;

  constructor(
    private readonly ctx: GameContext,
    private readonly cfg: DirectorConfig,
  ) {}

  init(): void {
    const host = document.getElementById('ui-root') ?? document.body;
    const root = document.createElement('div');
    root.className = 'f03-overlay';
    root.setAttribute('aria-hidden', 'true');
    root.innerHTML =
      '<div class="f03-bar top"></div><div class="f03-bar bot"></div>' +
      '<div class="f03-phone"><div class="f03-mask l"></div><div class="f03-mask r"></div><div class="f03-win">' +
      '<div class="f03-rec"><i></i>REC</div><span class="f03-stamp">00:00:00</span><div class="f03-focus"></div>' +
      '<div class="f03-meta">4K · 60 · ×1.0</div></div></div>' +
      '<div class="f03-crack"></div><div class="f03-label"></div><div class="f03-take"></div>';
    host.prepend(root);
    this.root = root;
    this.label = root.querySelector('.f03-label');
    this.takeEl = root.querySelector('.f03-take');
    this.phone = root.querySelector('.f03-phone');
    this.stamp = root.querySelector('.f03-stamp');
    this.crack = root.querySelector('.f03-crack');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 100 100');
    svg.setAttribute('preserveAspectRatio', 'none');
    this.crack?.append(svg);
    this.crackSvg = svg;
    for (let i = 0; i < 9; i++) {
      const d = document.createElement('div');
      d.className = 'f03-dirt';
      this.crack?.append(d);
      this.dirt.push(d);
    }
  }

  // ─────────────────────────────── DirectorView ───────────────────────────────
  cinematic(on: boolean, instant = false): void {
    const u3 = (this.ctx.ui as unknown as { setCinematic?: (owner: string, on: boolean) => void }).setCinematic;
    if (typeof u3 === 'function') {
      // U03 owns the letterbox + HUD fade (reference-counted by owner, minimum on-time included)
      u3.call(this.ctx.ui, 'F03', on && !!this.cfg.letterbox);
      this.cineOn = on;
      return;
    }
    // TODO(U03): local letterbox until ui.setCinematic lands
    if (on) {
      this.offAt = -1;
      if (!this.cineOn) this.onAt = performance.now();
      this.cineOn = true;
      this.apply(true, false);
      return;
    }
    if (!this.cineOn) {
      if (instant) this.apply(false, true); // T1 hook (HEALTH-609): an instant off also cuts a running bar fade-out
      return;
    }
    const left = MIN_ON_MS - (performance.now() - this.onAt);
    if (instant || left <= 0) {
      this.cineOn = false;
      this.offAt = -1;
      this.apply(false, instant);
    } else this.offAt = performance.now() + left;
  }

  shot(kind: ShotKind | null): void {
    const root = this.root;
    if (!root) return;
    if (this.label) {
      this.label.textContent = kind ? `🎬 ${LABELS[kind]}` : '';
      this.label.classList.toggle('show', !!kind && !!this.cfg.label);
    }
    const witness = kind === 'witness';
    root.classList.toggle('witness', witness);
    this.phone?.classList.toggle('on', witness);
    this.witnessT = witness ? 0 : -1;
    this.stampShown = -1;
  }

  /** The slate: TAKE 07 · MEGA JUMP, top left, for two seconds. */
  take(n: number, title: string): void {
    const el = this.takeEl;
    if (!el || !this.cfg.label) return;
    el.textContent = `● TAKE ${String(n).padStart(2, '0')} · ${title}`;
    el.classList.remove('show');
    void el.offsetWidth; // restart the animation
    el.classList.add('show');
  }

  lensHit(): void {
    const c = this.crack;
    const svg = this.crackSvg;
    if (!c || !svg) return;
    // a star of cracks from a random point in the upper two thirds, with a few branches
    const cx = 18 + Math.random() * 64;
    const cy = 14 + Math.random() * 50;
    let d = '';
    const arms = 7 + Math.floor(Math.random() * 4);
    for (let i = 0; i < arms; i++) {
      let a = (i / arms) * Math.PI * 2 + (Math.random() - 0.5) * 0.5;
      let x = cx;
      let y = cy;
      d += `M${x.toFixed(1)} ${y.toFixed(1)}`;
      const segs = 3 + Math.floor(Math.random() * 3);
      for (let s = 0; s < segs; s++) {
        const len = 4 + Math.random() * 9;
        a += (Math.random() - 0.5) * 0.6;
        x += Math.cos(a) * len;
        y += Math.sin(a) * len * 1.6;
        d += `L${x.toFixed(1)} ${y.toFixed(1)}`;
        if (Math.random() < 0.35) {
          const b = a + (Math.random() < 0.5 ? 0.9 : -0.9);
          d += `M${x.toFixed(1)} ${y.toFixed(1)}l${(Math.cos(b) * len * 0.6).toFixed(1)} ${(Math.sin(b) * len).toFixed(1)}M${x.toFixed(1)} ${y.toFixed(1)}`;
        }
      }
    }
    // the ring of chipped glass round the hit
    const ring = `M${(cx + 2.2).toFixed(1)} ${cy.toFixed(1)}a2.2 3.5 0 1 0 0.01 0`;
    svg.innerHTML = `<path d="${d}" class="f03-crack-l"/><path d="${ring}" class="f03-crack-r"/>`;
    for (const blot of this.dirt) {
      const x = cx + (Math.random() - 0.5) * 46;
      const y = cy + (Math.random() - 0.3) * 40;
      const s = 3 + Math.random() * 9;
      blot.style.left = `${x}%`;
      blot.style.top = `${y}%`;
      blot.style.width = `${s}vmin`;
      blot.style.height = `${s * (0.6 + Math.random() * 0.6)}vmin`;
      blot.style.transform = `translate(-50%, -50%) rotate(${Math.round(Math.random() * 180)}deg)`;
    }
    c.classList.remove('hit');
    void c.offsetWidth; // restart the animation
    c.classList.add('hit');
    this.crackT = 1.6;
  }

  // ─────────────────────────────── per frame (uiUpdate) ───────────────────────────────
  update(realDt: number): void {
    if (this.offAt >= 0 && performance.now() >= this.offAt) {
      this.offAt = -1;
      this.cineOn = false;
      this.apply(false, false);
    }
    if (this.witnessT >= 0) {
      this.witnessT += realDt;
      const s = Math.floor(this.witnessT * 4);
      if (s !== this.stampShown && this.stamp) {
        this.stampShown = s;
        const secs = Math.floor(this.witnessT);
        this.stamp.textContent = `00:00:${String(secs).padStart(2, '0')}`;
      }
    }
    if (this.crackT >= 0) {
      this.crackT -= realDt;
      if (this.crackT < 0) this.crack?.classList.remove('hit');
    }
  }

  /** Letterbox bars + HUD fade (our local stand-in for U03). */
  private apply(on: boolean, instant: boolean): void {
    const root = this.root;
    if (!root) return;
    root.classList.toggle('instant', instant);
    root.classList.toggle('cine', on && !!this.cfg.letterbox);
    document.getElementById('ui-root')?.classList.toggle('f03-cine', on && !!this.cfg.letterbox);
  }

  /** Everything off at once (menus, dispose). */
  clear(): void {
    this.cineOn = false;
    this.offAt = -1;
    this.apply(false, true);
    this.shot(null);
    this.crack?.classList.remove('hit');
    this.takeEl?.classList.remove('show');
    this.crackT = -1;
    const u3 = (this.ctx.ui as unknown as { setCinematic?: (owner: string, on: boolean) => void }).setCinematic;
    if (typeof u3 === 'function') u3.call(this.ctx.ui, 'F03', false);
  }

  dispose(): void {
    this.clear();
    this.root?.remove();
    this.root = null;
    this.dirt = [];
  }
}
