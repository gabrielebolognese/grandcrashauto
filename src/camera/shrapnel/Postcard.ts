import type { GameContext } from '../../game/contracts';
import type { Postcard } from './Ride';
import './shrapnel.css';

/**
 * T2-N12 · the ride's postcard (T2): a DOM card bottom-left for a few seconds ("Car door · 312 m · 94 km/h · 6.1 s
 * airtime · hit: city bus"), not hidden in cinematic moments. G15 photo gallery: when photo mode exposes
 * `capture?(caption)`, the still is saved with the card's text burned in.
 */
export class PostcardView {
  private el: HTMLDivElement | null = null;
  private left = -1;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const host = document.getElementById('ui-root') ?? document.body;
    const el = document.createElement('div');
    el.className = 't2n12-card keep';
    el.dataset.feature = 'shrapnelcam';
    host.appendChild(el);
    this.el = el;
  }

  show(p: Postcard, seconds: number): void {
    const el = this.el;
    if (!el) return;
    el.textContent = '';
    const em = document.createElement('em');
    em.textContent = p.chain ? `🎥 SHRAPNEL CAM · CHAIN ×${p.chain + 1}` : '🎥 SHRAPNEL CAM';
    el.appendChild(em);
    el.appendChild(document.createTextNode(p.text));
    el.classList.add('on');
    this.left = seconds;
    // G15 photo gallery (optional API): the still with the card burned in
    const photo = (this.ctx.features as unknown as Record<string, { capture?: (caption: string) => unknown } | undefined>).photomode;
    if (typeof photo?.capture === 'function') {
      try {
        photo.capture(p.text);
      } catch {
        /* no gallery */
      }
    }
  }

  hide(): void {
    this.left = -1;
    this.el?.classList.remove('on');
  }

  update(realDt: number): void {
    if (this.left < 0) return;
    this.left -= realDt;
    if (this.left < 0) this.el?.classList.remove('on');
  }

  dispose(): void {
    this.el?.remove();
    this.el = null;
  }
}
