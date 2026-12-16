import './trythis.css';
import { h } from '../../ui/dom';

/**
 * G13 · The 3-2-1 overlay (DOM, under #ui-root, `data-feature="trythis"`): a gradient title card on top (icon, preset
 * name, what to do), a big number pulsing in a ring in the middle, a Cancel button (Esc / pad B / tap), and the
 * escalation banner ("YOUR BRAKES ARE GONE!") later. Opacity / transform animations only, no backdrop-filter.
 */
export class Countdown {
  readonly el: HTMLDivElement;
  private card: HTMLDivElement;
  private ic: HTMLElement;
  private nm: HTMLElement;
  private aim: HTMLElement;
  private num: HTMLElement;
  private ring: HTMLElement;
  private x: HTMLButtonElement;
  private banner: HTMLDivElement;
  private bannerTx: HTMLElement;
  private bannerIc: HTMLElement;
  private end: HTMLDivElement;
  private endIc: HTMLElement;
  private endNm: HTMLElement;
  private endSt: HTMLElement;
  private hideT = 0;
  private bannerT = 0;
  private endT = 0;

  constructor(onCancel: () => void, onAgain: () => void, onRemix: () => void) {
    this.ic = h('span', { class: 'tt-ic' });
    this.nm = h('b', { class: 'tt-nm' });
    this.aim = h('span', { class: 'tt-aim' });
    this.card = h('div', { class: 'tt-card' }, this.ic, h('div', { class: 'tt-tx' }, this.nm, this.aim));
    this.num = h('div', { class: 'tt-num' });
    this.ring = h('div', { class: 'tt-ring' });
    this.x = h('button', {
      class: 'tt-x', type: 'button', text: '✕ Cancel',
      onPointerDown: (e: PointerEvent) => {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      },
    });
    this.bannerIc = h('span', { class: 'tb-ic' });
    this.bannerTx = h('b', { class: 'tb-tx' });
    this.banner = h('div', { class: 'tt-banner' }, this.bannerIc, this.bannerTx);
    // the aftermath card: what that was, and the next one in one tap
    const btn = (cls: string, text: string, fn: () => void) =>
      h('button', {
        class: `tt-eb ${cls}`, type: 'button', text,
        onPointerDown: (e: PointerEvent) => {
          e.preventDefault();
          e.stopPropagation();
          this.hideEnd();
          fn();
        },
      });
    this.endIc = h('span', { class: 'te-ic' });
    this.endNm = h('b', { class: 'te-nm' });
    this.endSt = h('span', { class: 'te-st' });
    this.end = h(
      'div',
      { class: 'tt-end' },
      this.endIc,
      h('div', { class: 'te-tx' }, this.endNm, this.endSt),
      h('div', { class: 'te-btns' }, btn('again', '↻ Again', onAgain), btn('remix', '🔀 Remix', onRemix)),
    );
    this.el = h('div', { class: 'feat-trythis', 'data-feature': 'trythis', 'aria-hidden': 'true' }, this.card, h('div', { class: 'tt-mid' }, this.ring, this.num), this.x, this.banner, this.end);
    (document.getElementById('ui-root') ?? document.body).append(this.el);
  }

  /** Show the title card and the first number. */
  show(icon: string, title: string, aim: string, from: string, to: string, phone: boolean, device: string): void {
    window.clearTimeout(this.hideT);
    this.ic.textContent = icon;
    this.nm.textContent = title;
    this.aim.textContent = aim;
    this.el.style.setProperty('--g1', from);
    this.el.style.setProperty('--g2', to);
    this.x.textContent = phone || device === 'touch' ? '✕ Cancel' : device === 'gamepad' ? 'Ⓑ Cancel' : '✕ Cancel (Esc)';
    this.el.classList.toggle('phone', phone);
    this.el.classList.remove('go', 'out');
    this.el.classList.add('on', 'counting');
    this.el.setAttribute('aria-hidden', 'false');
  }

  /** 3 / 2 / 1 (re-triggers the pulse). */
  step(n: number): void {
    this.num.textContent = String(n);
    this.pulse();
  }

  /** GO! then fade everything but a banner out. */
  go(label = 'GO!'): void {
    this.num.textContent = label;
    this.el.classList.add('go');
    this.el.classList.remove('counting');
    this.pulse();
    window.clearTimeout(this.hideT);
    this.hideT = window.setTimeout(() => this.hide(), 700);
  }

  hide(): void {
    window.clearTimeout(this.hideT);
    this.el.classList.remove('on', 'counting', 'go');
    if (!this.el.classList.contains('banner-on')) this.el.setAttribute('aria-hidden', 'true');
  }

  /** The escalation flash: big, gradient, ~2.4 s. */
  flash(icon: string, text: string, from: string, to: string): void {
    window.clearTimeout(this.bannerT);
    this.bannerIc.textContent = icon;
    this.bannerTx.textContent = text;
    this.el.style.setProperty('--g1', from);
    this.el.style.setProperty('--g2', to);
    this.el.setAttribute('aria-hidden', 'false');
    this.el.classList.remove('banner-on');
    void this.banner.offsetWidth;
    this.el.classList.add('banner-on');
    this.bannerT = window.setTimeout(() => {
      this.el.classList.remove('banner-on');
      if (!this.el.classList.contains('on')) this.el.setAttribute('aria-hidden', 'true');
    }, 2600);
  }

  /** "That was: <title> · 💥 ×3" + Again / Remix, for `ms` (any input hides it). */
  showEnd(icon: string, title: string, stats: string, from: string, to: string, ms: number): void {
    window.clearTimeout(this.endT);
    this.endIc.textContent = icon;
    this.endNm.textContent = `That was: ${title}`;
    this.endSt.textContent = stats;
    this.end.style.setProperty('--g1', from);
    this.end.style.setProperty('--g2', to);
    this.el.setAttribute('aria-hidden', 'false');
    this.el.classList.add('end-on');
    this.endT = window.setTimeout(() => this.hideEnd(), Math.max(1000, ms));
  }

  hideEnd(): void {
    window.clearTimeout(this.endT);
    if (!this.el.classList.contains('end-on')) return;
    this.el.classList.remove('end-on');
    if (!this.el.classList.contains('on') && !this.el.classList.contains('banner-on')) this.el.setAttribute('aria-hidden', 'true');
  }

  get endShown(): boolean {
    return this.el.classList.contains('end-on');
  }

  private pulse(): void {
    for (const e of [this.num, this.ring]) {
      e.classList.remove('beat');
      void e.offsetWidth;
      e.classList.add('beat');
    }
  }

  get visible(): boolean {
    return this.el.classList.contains('on');
  }

  dispose(): void {
    window.clearTimeout(this.hideT);
    window.clearTimeout(this.bannerT);
    window.clearTimeout(this.endT);
    this.el.remove();
  }
}
