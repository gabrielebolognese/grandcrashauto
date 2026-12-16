import './apocalypse.css';

/**
 * E08 · DOM overlays (pointer-events none except the CANCEL button): letterbox bars + act title cards (disaster-film
 * style), and the `apocalypse arm` confirm countdown ("APOCALYPSE IN 3" with a CANCEL button;
 * the god menu itself uses G01's 2 s hold instead).
 */
export class Titles {
  private root: HTMLDivElement | null = null;
  private top: HTMLDivElement | null = null;
  private bottom: HTMLDivElement | null = null;
  private card: HTMLDivElement | null = null;
  private kicker: HTMLDivElement | null = null;
  private title: HTMLDivElement | null = null;
  private count: HTMLDivElement | null = null;
  private countNum: HTMLSpanElement | null = null;
  private cardLeft = 0;
  private letterbox = false;
  onCancel: (() => void) | null = null;

  private ensure(): void {
    if (this.root || typeof document === 'undefined') return;
    const host = document.getElementById('ui-root') ?? document.body;
    const root = document.createElement('div');
    root.className = 'e08-root';
    const top = document.createElement('div');
    top.className = 'e08-bar e08-top';
    const bottom = document.createElement('div');
    bottom.className = 'e08-bar e08-bottom';
    const card = document.createElement('div');
    card.className = 'e08-card';
    const kicker = document.createElement('div');
    kicker.className = 'e08-kicker';
    const title = document.createElement('div');
    title.className = 'e08-title';
    card.append(kicker, title);
    const count = document.createElement('div');
    count.className = 'e08-count';
    const label = document.createElement('div');
    label.className = 'e08-count-label';
    label.textContent = '☢ APOCALYPSE IN';
    const num = document.createElement('span');
    num.className = 'e08-count-num';
    const cancel = document.createElement('button');
    cancel.className = 'e08-cancel';
    cancel.type = 'button';
    cancel.textContent = 'CANCEL';
    cancel.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onCancel?.();
    });
    count.append(label, num, cancel);
    root.append(top, bottom, card, count);
    host.appendChild(root);
    this.root = root;
    this.top = top;
    this.bottom = bottom;
    this.card = card;
    this.kicker = kicker;
    this.title = title;
    this.count = count;
    this.countNum = num;
  }

  setLetterbox(on: boolean): void {
    if (on === this.letterbox) return;
    this.letterbox = on;
    if (on) this.ensure();
    this.root?.classList.toggle('e08-lb', on);
  }

  /** A title card for `seconds` (real). */
  show(kicker: string, text: string, seconds = 3.2): void {
    this.ensure();
    if (!this.card || !this.kicker || !this.title) return;
    this.kicker.textContent = kicker;
    this.title.textContent = text;
    this.card.classList.remove('show');
    void this.card.offsetWidth; // restart the animation
    this.card.classList.add('show');
    this.cardLeft = seconds;
  }

  /** The confirm countdown: n > 0 shows it, 0 hides it. */
  countdown(n: number): void {
    if (n > 0) this.ensure();
    if (!this.count || !this.countNum) return;
    this.count.classList.toggle('show', n > 0);
    const s = String(Math.max(1, Math.ceil(n)));
    if (n > 0 && this.countNum.textContent !== s) this.countNum.textContent = s;
  }

  update(realDt: number): void {
    if (this.cardLeft <= 0) return;
    this.cardLeft -= realDt;
    if (this.cardLeft <= 0) this.card?.classList.remove('show');
  }

  hideAll(): void {
    this.setLetterbox(false);
    this.cardLeft = 0;
    this.card?.classList.remove('show');
    this.countdown(0);
  }

  dispose(): void {
    this.root?.remove();
    this.root = this.top = this.bottom = this.card = this.kicker = this.title = this.count = null;
    this.countNum = null;
  }
}
