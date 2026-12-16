import './combo.css';
import type { GameContext, HudSlot } from '../../game/contracts';
import { HC } from './config';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

type SlotRectFn = (slot: HudSlot) => DOMRect | null;
const AVOID: readonly HudSlot[] = ['fire', 'alt', 'weapon', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'context'];

/** The rank word for a hit count ('' below CLEAN). */
export function rankOf(n: number): string {
  if (n >= HC.rankStorm) return 'STORM';
  if (n >= HC.rankBrutal) return 'BRUTAL';
  if (n >= HC.rankClean) return 'CLEAN';
  return '';
}

/**
 * H03 · the combo counter (DOM, 0 draw calls): "×N" with a pop on every hit, the rank word (CLEAN ×4, BRUTAL ×8,
 * STORM ×30) and a thin bar draining over the rhythm window. Desktop: right of centre. Phone: placed next to the
 * weapon cluster at a spot that overlaps none of the shown HUD buttons (FIRE, ALT, WEAPON, r1–r6, context), re-measured
 * twice a second while it shows. Text writes only on change.
 */
export class ComboHud {
  private readonly root: HTMLDivElement;
  private readonly num: HTMLSpanElement;
  private readonly rank: HTMLSpanElement;
  private readonly bar: HTMLElement;
  private shownN = -1;
  private shownRank = '';
  private on = false;
  private rec = false;
  private placeT = 0;
  private popT = 0;
  private lastBar = -1;

  constructor(private ctx: GameContext) {
    this.root = el('div', 'hero-combo');
    const n = el('span', 'hc-n');
    n.append(el('b', '', '×'));
    this.num = el('span', '', '0');
    n.append(this.num);
    this.rank = el('span', 'hc-rank off', '');
    const bar = el('span', 'hc-bar');
    this.bar = el('i', '');
    bar.append(this.bar);
    this.root.append(n, this.rank, bar);
    (document.getElementById('ui-root') ?? document.body).append(this.root);
  }

  /**
   * Per frame (real dt): `n` hits (0 = hidden), `windowK` 1 → 0 over the rhythm window (−1 = no bar), `show` false
   * fades it out.
   */
  update(realDt: number, show: boolean, n: number, windowK: number): void {
    const vis = show && n > 0 && this.ctx.game.state === 'driving';
    if (vis !== this.on) {
      this.on = vis;
      this.root.classList.toggle('on', vis);
      if (vis) this.placeT = 0;
    }
    const rec = !!this.ctx.ui.recMode;
    if (rec !== this.rec) {
      this.rec = rec;
      this.root.classList.toggle('rec', rec);
    }
    if (!vis) return;
    if (n !== this.shownN) {
      this.shownN = n;
      this.num.textContent = String(n);
      this.root.classList.remove('pop');
      // restart the pop animation (reflow only on a hit, a few times per second at most)
      void this.root.offsetWidth;
      this.root.classList.add('pop');
      this.popT = 0.2;
      const r = rankOf(n);
      if (r !== this.shownRank) {
        this.shownRank = r;
        this.rank.textContent = r;
        this.rank.className = `hc-rank${r ? '' : ' off'}${r === 'BRUTAL' ? ' brutal' : r === 'STORM' ? ' storm' : ''}`;
      }
    }
    if (this.popT > 0) {
      this.popT -= realDt;
      if (this.popT <= 0) this.root.classList.remove('pop');
    }
    const b = windowK < 0 ? 0 : Math.round(Math.max(0, Math.min(1, windowK)) * 40) / 40;
    if (b !== this.lastBar) {
      this.lastBar = b;
      this.bar.style.transform = `scaleX(${b})`;
    }
    this.placeT -= realDt;
    if (this.placeT <= 0) {
      this.placeT = 0.5;
      this.place();
    }
  }

  /** Phones: next to the weapon cluster, overlapping no shown HUD button. Desktop: the stylesheet's spot. */
  private place(): void {
    const ui = this.ctx.ui as unknown as { slotRect?: SlotRectFn };
    const touch = document.getElementById('ui-root')?.classList.contains('is-touch') ?? false;
    const st = this.root.style;
    if (!touch || !ui.slotRect) {
      st.left = st.top = st.right = st.bottom = '';
      return;
    }
    const fire = ui.slotRect('fire');
    if (!fire) return;
    const host = (this.root.parentElement ?? document.body).getBoundingClientRect();
    const rects: DOMRect[] = [];
    for (const s of AVOID) {
      const r = ui.slotRect(s);
      if (r && r.width > 0) rects.push(r);
    }
    const w = this.root.offsetWidth || 90;
    const h = this.root.offsetHeight || 70;
    const alt = ui.slotRect('alt');
    const top = Math.min(fire.top, alt?.top ?? fire.top);
    const left = Math.min(fire.left, alt?.left ?? fire.left);
    // candidates (viewport px, top-left corners): above the cluster, left of it at its top, left of FIRE, left of the
    // cluster's middle, high on the right edge
    const cands: [number, number][] = [
      [fire.right - w, top - h - 10],
      [left - w - 12, top],
      [left - w - 12, fire.top + fire.height * 0.5 - h * 0.5],
      [left - w - 12, top - h - 10],
      [window.innerWidth - w - 16, window.innerHeight * 0.28],
    ];
    for (const [x, y] of cands) {
      if (x < 8 || y < 56 || x + w > window.innerWidth - 4 || y + h > window.innerHeight - 4) continue;
      let hit = false;
      for (const r of rects) {
        if (x < r.right + 4 && x + w > r.left - 4 && y < r.bottom + 4 && y + h > r.top - 4) {
          hit = true;
          break;
        }
      }
      if (hit) continue;
      st.left = `${Math.round(x - host.left)}px`;
      st.top = `${Math.round(y - host.top)}px`;
      st.right = st.bottom = 'auto';
      return;
    }
  }

  dispose(): void {
    this.root.remove();
  }
}
