import type { GameContext } from '../../game/contracts';

/**
 * T4-N09 · frost on your glass: a DOM vignette of frost crystals creeping in from the screen corners while you are
 * inside the freeze (class `keep`: never hidden by the HUD fades), thinner with speed (the airflow clears it), gone in
 * cinematic moments' letterbox only by its own opacity. Inline styles only (no stylesheet), pointer-events none,
 * no backdrop-filter.
 */
export class Frost {
  private el: HTMLDivElement | null = null;
  private k = 0;
  private shown = -1;

  constructor(private ctx: GameContext) {}

  private make(): HTMLDivElement {
    const el = document.createElement('div');
    el.className = 'deepfreeze-frost keep';
    const s = el.style;
    s.position = 'fixed';
    s.inset = '0';
    s.pointerEvents = 'none';
    s.zIndex = '4';
    s.opacity = '0';
    s.transition = 'opacity 0.25s linear';
    // corner frost (radial), fern streaks (repeating conic), a white rim
    s.background = [
      'radial-gradient(ellipse 75% 70% at 50% 50%, rgba(255,255,255,0) 58%, rgba(222,240,255,0.42) 82%, rgba(240,250,255,0.82) 100%)',
      'repeating-conic-gradient(from 12deg at 0% 0%, rgba(255,255,255,0.0) 0deg 4deg, rgba(235,247,255,0.22) 4.5deg 5deg)',
      'repeating-conic-gradient(from 200deg at 100% 100%, rgba(255,255,255,0.0) 0deg 5deg, rgba(235,247,255,0.2) 5.5deg 6deg)',
      'repeating-conic-gradient(from 100deg at 100% 0%, rgba(255,255,255,0.0) 0deg 6deg, rgba(235,247,255,0.16) 6.4deg 7deg)',
    ].join(',');
    s.maskImage = 'radial-gradient(ellipse 80% 75% at 50% 50%, transparent 52%, black 92%)';
    (s as unknown as Record<string, string>).webkitMaskImage = s.maskImage;
    document.body.appendChild(el);
    return el;
  }

  /** target 0..1 (inside the freeze, in a car / plane cockpit), speed m/s. */
  update(realDt: number, target: number, speed: number): void {
    const want = Math.max(0, target * (1 - Math.min(0.7, speed / 60)));
    this.k += (want - this.k) * Math.min(1, realDt * (want > this.k ? 0.35 : 1.2));
    if (this.k < 0.01 && !this.el) return;
    if (!this.el) this.el = this.make();
    const q = Math.round(this.k * 50) / 50;
    if (q !== this.shown) {
      this.shown = q;
      this.el.style.opacity = String(q);
    }
  }

  dispose(): void {
    this.el?.remove();
    this.el = null;
  }
}
