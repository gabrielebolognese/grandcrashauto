import type { ReticleState } from '../../game/contracts';

const NS = 'http://www.w3.org/2000/svg';

/**
 * U03 · The weapon reticle: one absolutely positioned SVG (dot / cross / lockbox), placed at screen px (x, y) or the
 * centre. The lockbox closes in as `lock` rises and turns from red to green at lock >= 1 (the missile control room's
 * language). DOM writes only when a field changes: callers may set it every frame. Owner: T1.
 */
export class Reticle {
  readonly el: HTMLDivElement;
  private kind: ReticleState['kind'] = 'none';
  private x = NaN;
  private y = NaN;
  private lock = -1;

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'reticle centre';
    this.el.setAttribute('aria-hidden', 'true');
    this.el.dataset.kind = 'none';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '-32 -32 64 64');
    svg.setAttribute('width', '64');
    svg.setAttribute('height', '64');
    // two strokes per shape: a dark under-stroke so the hairline reads over snow, sky and fire alike
    svg.innerHTML =
      '<g class="rt-dot"><circle r="3.2" class="rt-under"/><circle r="2.2" class="rt-fill"/></g>' +
      '<g class="rt-cross"><path class="rt-under" d="M-14 0H-5M5 0H14M0 -14V-5M0 5V14"/>' +
      '<path class="rt-line" d="M-14 0H-5M5 0H14M0 -14V-5M0 5V14"/><circle r="1.4" class="rt-fill"/></g>' +
      '<g class="rt-box"><g class="rt-corners">' +
      '<path class="rt-under" d="M-20 -12V-20H-12M12 -20H20V-12M20 12V20H12M-12 20H-20V12"/>' +
      '<path class="rt-line" d="M-20 -12V-20H-12M12 -20H20V-12M20 12V20H12M-12 20H-20V12"/></g>' +
      '<circle r="1.6" class="rt-fill"/></g>';
    this.el.append(svg);
  }

  set(r: ReticleState | null | undefined): void {
    const kind = r?.kind ?? 'none';
    if (kind !== this.kind) {
      this.kind = kind;
      this.el.dataset.kind = kind;
    }
    if (kind === 'none') return;
    const x = typeof r!.x === 'number' && Number.isFinite(r!.x) ? Math.round(r!.x) : NaN;
    const y = typeof r!.y === 'number' && Number.isFinite(r!.y) ? Math.round(r!.y) : NaN;
    if (!Object.is(x, this.x) || !Object.is(y, this.y)) {
      const centre = Number.isNaN(x) || Number.isNaN(y);
      const was = Number.isNaN(this.x) || Number.isNaN(this.y);
      this.x = x;
      this.y = y;
      if (centre !== was) this.el.classList.toggle('centre', centre);
      this.el.style.transform = centre ? '' : `translate(${x - 32}px, ${y - 32}px)`;
    }
    if (kind === 'lockbox') {
      const l = Math.round(Math.max(0, Math.min(1, r!.lock ?? 0)) * 20) / 20;
      if (l !== this.lock) {
        this.lock = l;
        this.el.style.setProperty('--lk', String(l));
        this.el.classList.toggle('locked', l >= 1);
      }
    }
  }
}
