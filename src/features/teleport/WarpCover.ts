import './teleport.css';
import { h } from '../../ui/dom';

/**
 * G02 · The warp cover (the Z09 warp before Z09 exists): a hyperspace tunnel over the screen while the world streams
 * in at the destination (fade in → hold until ready → a white flash and the reveal), then the arrival caption, a
 * film-style lower third ("STONE ARCH · ring 2 uncanny · 3 km up"). DOM only (opacity / transform animations, no
 * backdrop-filter), under #ui-root, `data-feature="teleport"`.
 */
export class WarpCover {
  readonly el: HTMLDivElement;
  private warp: HTMLDivElement;
  private ic: HTMLElement;
  private nm: HTMLElement;
  private sub: HTMLElement;
  private bar: HTMLElement;
  private cap: HTMLDivElement;
  private capIc: HTMLElement;
  private capNm: HTMLElement;
  private capSub: HTMLElement;
  private capT = 0;
  private outT = 0;
  private shown = false;

  constructor() {
    this.ic = h('div', { class: 'tp-ic' });
    this.nm = h('div', { class: 'tp-nm' });
    this.sub = h('div', { class: 'tp-sub' });
    this.bar = h('i');
    this.warp = h(
      'div',
      { class: 'tp-warp' },
      h('div', { class: 'tp-streaks a' }),
      h('div', { class: 'tp-streaks b' }),
      h('div', { class: 'tp-core' }),
      h('div', { class: 'tp-info' }, this.ic, this.nm, this.sub, h('div', { class: 'tp-bar' }, this.bar)),
      h('div', { class: 'tp-flash' }),
    );
    this.capIc = h('span', { class: 'tc-ic' });
    this.capNm = h('b', { class: 'tc-nm' });
    this.capSub = h('span', { class: 'tc-sub' });
    this.cap = h('div', { class: 'tp-cap' }, this.capIc, h('div', { class: 'tc-tx' }, this.capNm, this.capSub));
    this.el = h('div', { class: 'feat-tp', 'data-feature': 'teleport', 'aria-hidden': 'true' }, this.warp, this.cap);
    (document.getElementById('ui-root') ?? document.body).append(this.el);
  }

  get covering(): boolean {
    return this.shown;
  }

  /** Cover the screen (fade in over `ms`) and show where we go. */
  show(icon: string, name: string, sub: string, ms: number): void {
    window.clearTimeout(this.outT);
    this.ic.textContent = icon;
    this.nm.textContent = name;
    this.sub.textContent = sub;
    this.bar.style.transform = 'scaleX(0)';
    this.warp.style.transitionDuration = `${Math.max(0, ms)}ms`;
    this.warp.classList.remove('out');
    this.warp.classList.add('on');
    this.shown = true;
    this.hideCaption();
  }

  /** Streaming progress 0..1 (the thin bar under the name). */
  progress(k: number): void {
    const v = Math.max(0, Math.min(1, k));
    this.bar.style.transform = `scaleX(${v.toFixed(3)})`;
  }

  /** Reveal: a white flash, then the tunnel fades away over `ms`. */
  hide(ms: number): void {
    if (!this.shown) return;
    this.shown = false;
    this.warp.style.transitionDuration = `${Math.max(0, ms)}ms`;
    this.warp.classList.add('out');
    this.warp.classList.remove('on');
    window.clearTimeout(this.outT);
    this.outT = window.setTimeout(() => this.warp.classList.remove('out'), Math.max(0, ms) + 400);
  }

  /** The arrival lower third for `seconds`. */
  caption(icon: string, name: string, sub: string, seconds: number): void {
    if (!(seconds > 0)) return;
    this.capIc.textContent = icon;
    this.capNm.textContent = name;
    this.capSub.textContent = sub;
    this.cap.classList.remove('on');
    void this.cap.offsetWidth; // restart the slide-in
    this.cap.classList.add('on');
    window.clearTimeout(this.capT);
    this.capT = window.setTimeout(() => this.cap.classList.remove('on'), seconds * 1000);
  }

  hideCaption(): void {
    window.clearTimeout(this.capT);
    this.cap.classList.remove('on');
  }

  dispose(): void {
    window.clearTimeout(this.capT);
    window.clearTimeout(this.outT);
    this.el.remove();
  }
}
