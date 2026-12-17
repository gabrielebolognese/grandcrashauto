import './struggle.css';

function el(tag: string, cls: string, text = ''): HTMLElement {
  const e = document.createElement(tag);
  e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/**
 * H10 · the struggle HUD: a pulsing MASH! prompt, a tug-of-war bar (your ki from the left, the opponent's from the
 * right, the knot = the clash point) and both mash rates; the finisher's letterbox bars + title. DOM, written only
 * when a value changed.
 */
export class MashHud {
  private root: HTMLElement | null = null;
  private you: HTMLElement | null = null;
  private knot: HTMLElement | null = null;
  private rate: HTMLElement | null = null;
  private foeRate: HTMLElement | null = null;
  private foeName: HTMLElement | null = null;
  private keys: HTMLElement | null = null;
  private bars: HTMLElement | null = null;
  private title: HTMLElement | null = null;
  private skip: HTMLElement | null = null;
  private shown = false;
  private barsOn = false;
  private lastS = -1;
  private lastRate = -1;
  private lastFoe = -1;
  private lastName = '';
  private lastCls = '';
  private lastKeys = '';

  init(): void {
    if (this.root) return;
    const host = document.getElementById('ui-root') ?? document.body;
    const root = el('div', 'clash-hud');
    root.append(el('div', 'cl-mash', 'MASH!'));
    const bar = el('div', 'cl-bar');
    this.you = el('div', 'cl-you');
    this.knot = el('div', 'cl-knot');
    bar.append(this.you, this.knot);
    const names = el('div', 'cl-names');
    const l = el('div', '');
    l.append(el('span', '', 'YOU '));
    this.rate = el('span', 'cl-rate', '0');
    l.append(this.rate);
    const r = el('div', '');
    this.foeRate = el('span', 'cl-rate', '0');
    this.foeName = el('span', '', ' VANTOR');
    r.append(this.foeRate, this.foeName);
    names.append(l, r);
    this.keys = el('div', 'cl-keys', '');
    root.append(bar, names, this.keys);
    host.append(root);
    this.root = root;
    const bars = el('div', 'fin-bars');
    bars.append(el('div', 'fb-top'), el('div', 'fb-bot'));
    this.title = el('div', 'fb-title', '');
    this.skip = el('div', 'fb-skip', '');
    bars.append(this.title, this.skip);
    host.append(bars);
    this.bars = bars;
  }

  /** Per frame: on, s (0 = on you, 1 = on them), mash rates, opponent label, key hint. */
  update(on: boolean, s: number, rate: number, foeRate: number, foe: string, keys: string): void {
    const root = this.root;
    if (!root) return;
    if (on !== this.shown) {
      this.shown = on;
      root.classList.toggle('on', on);
    }
    if (!on) return;
    // the bar: your colour fills from the left up to the knot
    const q = Math.round(s * 200) / 200;
    if (q !== this.lastS) {
      this.lastS = q;
      if (this.you) this.you.style.transform = `scaleX(${q})`;
      if (this.knot) this.knot.style.left = `${q * 100}%`;
    }
    const cls = s > 0.62 ? 'win' : s < 0.38 ? 'lose' : '';
    if (cls !== this.lastCls) {
      if (this.lastCls) root.classList.remove(this.lastCls);
      if (cls) root.classList.add(cls);
      this.lastCls = cls;
    }
    const r = Math.round(rate);
    if (r !== this.lastRate && this.rate) {
      this.lastRate = r;
      this.rate.textContent = String(r);
    }
    const f = Math.round(foeRate);
    if (f !== this.lastFoe && this.foeRate) {
      this.lastFoe = f;
      this.foeRate.textContent = String(f);
    }
    if (foe !== this.lastName && this.foeName) {
      this.lastName = foe;
      this.foeName.textContent = ` ${foe.toUpperCase()}`;
    }
    if (keys !== this.lastKeys && this.keys) {
      this.lastKeys = keys;
      this.keys.textContent = keys;
    }
  }

  /** Letterbox bars for a finisher (title = its name). */
  letterbox(on: boolean, title = '', skip = ''): void {
    if (!this.bars) return;
    if (on && this.title && this.title.textContent !== title) this.title.textContent = title;
    if (this.skip && this.skip.textContent !== skip) this.skip.textContent = skip;
    if (on === this.barsOn) return;
    this.barsOn = on;
    this.bars.classList.toggle('on', on);
  }

  dispose(): void {
    this.root?.remove();
    this.bars?.remove();
    this.root = null;
    this.bars = null;
  }
}
