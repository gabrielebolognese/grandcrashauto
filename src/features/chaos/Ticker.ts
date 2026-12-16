import type { GameContext } from '../../game/contracts';
import { CC } from './config';
import './chaos.css';

interface Item {
  tag: string;
  text: string;
  meta: string;
}

/**
 * F06 news ticker: ONE DOM line at the bottom ("● BREAKING  Gas main explodes under Coral Avenue  ↗ 420 m · WILD").
 * 0 draw calls; DOM writes only when a line appears / leaves. Hidden in recording mode, while the HUD is hidden and
 * with `chaos ticker off`. Lines queue (max 4); each stays ≥ 2.2 s, then the next one slides in.
 */
export class Ticker {
  private root: HTMLDivElement | null = null;
  private tagEl: HTMLSpanElement | null = null;
  private textEl: HTMLSpanElement | null = null;
  private metaEl: HTMLSpanElement | null = null;
  private queue: Item[] = [];
  private showT = 0;
  private minT = 0;
  private shown = false;
  private allowed = true;

  constructor(private ctx: GameContext) {}

  init(): void {
    const host = document.getElementById('ui-root') ?? document.body;
    const root = document.createElement('div');
    root.className = 'f06-ticker';
    root.setAttribute('aria-live', 'polite');
    root.innerHTML = '<span class="f06-tag"><i></i><b>BREAKING</b></span><span class="f06-text"></span><span class="f06-meta"></span>';
    host.appendChild(root);
    this.root = root;
    this.tagEl = root.querySelector('.f06-tag b');
    this.textEl = root.querySelector('.f06-text');
    this.metaEl = root.querySelector('.f06-meta');
  }

  push(text: string, meta = '', tag = 'BREAKING'): void {
    if (!text) return;
    if (this.queue.length >= 4) this.queue.shift();
    this.queue.push({ tag, text, meta });
  }

  clear(): void {
    this.queue.length = 0;
    this.hide();
  }

  /** Every frame (real time): advance the queue; `allowed` = not hidden by rec mode / the user. */
  update(realDt: number): void {
    const allowed = CC.ticker && !this.ctx.ui.recMode && this.ctx.game.state === 'driving';
    if (allowed !== this.allowed) {
      this.allowed = allowed;
      if (!allowed) this.hide();
    }
    if (!allowed) {
      this.queue.length = 0;
      return;
    }
    if (this.shown) {
      this.showT -= realDt;
      this.minT -= realDt;
      if (this.queue.length && this.minT <= 0) this.next();
      else if (this.showT <= 0) this.hide();
    } else if (this.queue.length) this.next();
  }

  private next(): void {
    const it = this.queue.shift();
    if (!it || !this.root) return;
    if (this.tagEl) this.tagEl.textContent = it.tag;
    if (this.textEl) this.textEl.textContent = it.text;
    if (this.metaEl) this.metaEl.textContent = it.meta;
    // restart the slide-in
    this.root.classList.remove('show');
    void this.root.offsetWidth;
    this.root.classList.add('show');
    this.shown = true;
    this.showT = CC.tickerSeconds;
    this.minT = 2.2;
  }

  private hide(): void {
    if (!this.shown) return;
    this.shown = false;
    this.root?.classList.remove('show');
  }

  dispose(): void {
    this.root?.remove();
    this.root = null;
  }
}
