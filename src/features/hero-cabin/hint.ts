import type { GameContext } from '../../game/contracts';

/**
 * H06 · the key hint while Kestrel is inside a plane (desktop; phones read the slot buttons): bottom centre, where the
 * walker's own hint sits (hidden in hero mode). DOM writes only when the text changes. No backdrop-filter.
 */
export class CabinHint {
  private el: HTMLDivElement | null = null;
  private text = '';
  private shown = false;
  private touchT = 0;
  private touch = false;

  constructor(private readonly ctx: GameContext) {
    try {
      const el = document.createElement('div');
      el.className = 'hc-hint';
      const st = el.style;
      st.position = 'absolute';
      st.left = '50%';
      st.bottom = 'calc(max(12px, env(safe-area-inset-bottom, 0px)) + 4px)';
      st.transform = 'translateX(-50%)';
      st.padding = '5px 14px';
      st.borderRadius = '999px';
      st.whiteSpace = 'nowrap';
      st.font = '700 11px/1.3 var(--font, system-ui)';
      st.color = '#fff';
      st.background = 'rgba(24, 34, 60, 0.62)';
      st.pointerEvents = 'none';
      st.zIndex = '5';
      st.display = 'none';
      (document.getElementById('ui-root') ?? document.body).append(el);
      this.el = el;
    } catch {
      this.el = null;
    }
  }

  update(text: string | null, realDt: number): void {
    const el = this.el;
    if (!el) return;
    this.touchT -= realDt;
    if (this.touchT <= 0) {
      this.touchT = 0.5;
      this.touch = !!document.getElementById('ui-root')?.classList.contains('is-touch');
    }
    const show = !!text && !this.touch && this.ctx.game.state === 'driving';
    if (show !== this.shown) {
      this.shown = show;
      el.style.display = show ? 'block' : 'none';
    }
    if (show && text !== this.text) {
      this.text = text!;
      el.textContent = text;
    }
  }

  dispose(): void {
    this.el?.remove();
    this.el = null;
  }
}
