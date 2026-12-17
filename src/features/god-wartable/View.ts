import { ORDER_ICON, ORDER_KINDS, ORDER_LABEL, type OrderKind } from './Orders';
import './wartable.css';

/**
 * T2-N18 · the table's DOM (outside #ui-root, which folds away while the table is up): title + hint, the "⚔ 37"
 * selection chip (tap = deselect), the order bar (6 orders + Sync + leave; the phone's order sheet), the IMPACT IN
 * countdown, the box-select rectangle, the pad crosshair and a hover tip. DOM writes only on change.
 */
export interface ViewHandlers {
  order(kind: OrderKind): void;
  sync(): void;
  leave(): void;
  deselect(): void;
}

export class View {
  readonly root: HTMLDivElement;
  private hint: HTMLDivElement;
  private cd: HTMLDivElement;
  private count: HTMLButtonElement;
  private sheet: HTMLDivElement;
  private box: HTMLDivElement;
  private cross: HTMLDivElement;
  private tip: HTMLDivElement;
  private btns = new Map<OrderKind, HTMLButtonElement>();
  private syncBtn: HTMLButtonElement;
  private last = { count: -1, cd: '', hot: false, sheet: '', tip: '', sync: -1, hotKind: '' as string, on: false, cross: false };

  constructor(h: ViewHandlers) {
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent: HTMLElement, text = ''): HTMLElementTagNameMap[K] => {
      const e = document.createElement(tag);
      e.className = cls;
      if (text) e.textContent = text;
      parent.appendChild(e);
      return e;
    };
    const root = (this.root = document.createElement('div'));
    root.className = 'wt-root keep';
    const top = el('div', 'wt-top', root);
    el('div', 'wt-title', top, '⚔ WAR TABLE');
    this.hint = el('div', 'wt-hint', top);
    this.cd = el('div', 'wt-cd', root);
    this.count = el('button', 'wt-count', root);
    this.count.addEventListener('click', () => h.deselect());
    this.sheet = el('div', 'wt-sheet', root);
    const bar = el('div', 'wt-bar', root);
    const btn = (icon: string, label: string, cls: string, fn: () => void): HTMLButtonElement => {
      const b = el('button', `wt-btn ${cls}`, bar);
      el('span', 'ic', b, icon);
      el('span', 'lb', b, label);
      b.addEventListener('pointerdown', (e) => e.stopPropagation());
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        fn();
      });
      return b;
    };
    ORDER_KINDS.forEach((k, i) => this.btns.set(k, btn(ORDER_ICON[k], `${i + 1} ${ORDER_LABEL[k]}`, '', () => h.order(k))));
    this.syncBtn = btn('⏱', 'Y Sync', '', () => h.sync());
    btn('✕', 'End', 'leave', () => h.leave());
    this.box = el('div', 'wt-box', root);
    this.cross = el('div', 'wt-cross', root);
    this.tip = el('div', 'wt-tip', root);
    document.body.appendChild(root);
  }

  show(on: boolean, hint: string): void {
    if (on === this.last.on) return;
    this.last.on = on;
    this.root.classList.toggle('on', on);
    this.hint.textContent = hint;
    if (!on) this.boxOff();
  }

  setCount(n: number, orderable: number): void {
    if (n === this.last.count) return;
    this.last.count = n;
    this.count.classList.toggle('on', n > 0);
    this.count.textContent = `⚔ ${n} unit${n === 1 ? '' : 's'}${orderable < n ? ` (${n - orderable} ⦸)` : ''}`;
    for (const b of this.btns.values()) b.classList.toggle('dim', n === 0);
  }

  setSync(on: boolean): void {
    const v = on ? 1 : 0;
    if (v === this.last.sync) return;
    this.last.sync = v;
    this.syncBtn.classList.toggle('on', on);
  }

  /** Highlight one order button (pad radial / the phone sheet), '' = none. */
  setHot(kind: string): void {
    if (kind === this.last.hotKind) return;
    this.last.hotKind = kind;
    for (const [k, b] of this.btns) b.classList.toggle('hot', k === kind);
  }

  setCountdown(text: string, hot: boolean): void {
    if (text !== this.last.cd) {
      this.last.cd = text;
      this.cd.textContent = text;
      this.cd.classList.toggle('on', !!text);
    }
    if (hot !== this.last.hot) {
      this.last.hot = hot;
      this.cd.classList.toggle('hot', hot);
    }
  }

  setSheet(text: string): void {
    if (text === this.last.sheet) return;
    this.last.sheet = text;
    this.sheet.textContent = text;
    this.sheet.classList.toggle('on', !!text);
  }

  setCross(on: boolean): void {
    if (on === this.last.cross) return;
    this.last.cross = on;
    this.cross.classList.toggle('on', on);
  }

  setTip(text: string, x: number, y: number): void {
    if (text !== this.last.tip) {
      this.last.tip = text;
      this.tip.textContent = text;
      this.tip.classList.toggle('on', !!text);
    }
    if (text) {
      this.tip.style.left = `${x | 0}px`;
      this.tip.style.top = `${y | 0}px`;
    }
  }

  setBox(x0: number, y0: number, x1: number, y1: number): void {
    const s = this.box.style;
    s.left = `${Math.min(x0, x1)}px`;
    s.top = `${Math.min(y0, y1)}px`;
    s.width = `${Math.abs(x1 - x0)}px`;
    s.height = `${Math.abs(y1 - y0)}px`;
    this.box.classList.add('on');
  }

  boxOff(): void {
    this.box.classList.remove('on');
  }

  /** Is this DOM target one of the table's own controls? */
  owns(t: EventTarget | null): boolean {
    return t instanceof Node && this.root.contains(t) && t !== this.root;
  }

  dispose(): void {
    this.root.remove();
  }
}
