import { CONFIG } from '../../config';
import type { ModeCardProvider, PlayerMode } from '../../game/contracts';
import { h } from '../dom';

/**
 * U03 · The mode card (top-right, left of MAP): one compact whisper per mode. `ui.setModeCard(mode, provider)`;
 * the provider is polled at CONFIG.ui.hud.cardHz while that mode is active and returns
 * `{ big, unit, line?, meter? }` or null (hidden). The car keeps the classic speedo (Hud.ts) unless a provider is
 * set for 'car'; while a card shows, `#ui-root.has-card` hides the speedo. DOM writes only on change. Owner: T1.
 */
export class ModeCard {
  readonly el: HTMLDivElement;
  private big: HTMLSpanElement;
  private unit: HTMLSpanElement;
  private line: HTMLDivElement;
  private meter: HTMLElement;
  private providers = new Map<PlayerMode, ModeCardProvider>();
  private t = 0;
  private shown = false;
  private mode: PlayerMode | null = null;
  private lBig = '';
  private lUnit = '';
  private lLine = '';
  private lMeter = -2;

  constructor(private readonly root: () => HTMLElement | null) {
    this.big = h('span', { class: 'mc-big' });
    this.unit = h('span', { class: 'mc-unit' });
    this.line = h('div', { class: 'mc-line' });
    this.meter = h('i');
    this.el = h(
      'div',
      { class: 'mode-card', 'aria-hidden': 'true' },
      h('div', { class: 'mc-row' }, this.big, this.unit),
      this.line,
      h('div', { class: 'mc-meter' }, this.meter),
    );
  }

  set(mode: PlayerMode, p: ModeCardProvider | null): void {
    if (p) this.providers.set(mode, p);
    else this.providers.delete(mode);
    this.t = 0; // re-poll at once
  }

  has(mode: PlayerMode): boolean {
    return this.providers.has(mode);
  }

  update(realDt: number, mode: PlayerMode, driving: boolean): void {
    if (mode !== this.mode) {
      this.mode = mode;
      this.t = 0;
    }
    this.t -= realDt;
    if (this.t > 0) return;
    this.t = 1 / Math.max(1, CONFIG.ui.hud.cardHz);
    const p = driving ? this.providers.get(mode) : undefined;
    let d = null;
    if (p) {
      try {
        d = p();
      } catch {
        d = null;
      }
    }
    const show = !!d;
    if (show !== this.shown) {
      this.shown = show;
      this.el.classList.toggle('show', show);
      this.root()?.classList.toggle('has-card', show);
    }
    if (!d) return;
    if (d.big !== this.lBig) this.big.textContent = this.lBig = d.big;
    if (d.unit !== this.lUnit) this.unit.textContent = this.lUnit = d.unit;
    const line = d.line ?? '';
    if (line !== this.lLine) {
      this.line.textContent = this.lLine = line;
      this.line.hidden = !line;
    }
    const m = typeof d.meter === 'number' && Number.isFinite(d.meter) ? Math.round(Math.max(0, Math.min(1, d.meter)) * 50) / 50 : -1;
    if (m !== this.lMeter) {
      this.lMeter = m;
      this.el.classList.toggle('has-meter', m >= 0);
      if (m >= 0) this.meter.style.transform = `scaleX(${m})`;
    }
  }
}
