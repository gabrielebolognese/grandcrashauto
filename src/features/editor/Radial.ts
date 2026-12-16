/**
 * G06 · The pad radial palette: hold D-pad ↓ in BUILD. Eight slots per page around the screen centre, the stick
 * points at one (it stays picked when the stick springs back), LB / RB turn the page, releasing D-pad ↓ arms what is
 * picked (nothing picked = keep the current tool), B closes it untouched. Page 1 = ✋ Select, 🚩 Start, then the
 * recently used items; the next pages = every spawnable by category (the palette's groups), eight at a time.
 * DOM only (`.ed-radial` inside `.feat-editor`, pointer-events none): no draw calls.
 */

export interface RadialItem {
  /** '' = the select tool (nothing armed). */
  id: string;
  icon: string;
  name: string;
}

export interface RadialPage {
  title: string;
  items: RadialItem[];
}

const SLOTS = 8;

const el = (cls: string, text?: string): HTMLDivElement => {
  const d = document.createElement('div');
  d.className = cls;
  if (text !== undefined) d.textContent = text;
  return d;
};

export class Radial {
  readonly root: HTMLDivElement;
  private readonly slots: { box: HTMLDivElement; ic: HTMLDivElement; nm: HTMLDivElement }[] = [];
  private readonly titleEl: HTMLDivElement;
  private readonly subEl: HTMLDivElement;
  private readonly dotsEl: HTMLDivElement;
  private readonly needle: HTMLDivElement;
  private pages: RadialPage[] = [];
  private page = 0;
  private sel = -1;
  private armedId: string | null = null;
  open = false;

  constructor(parent: HTMLElement) {
    this.root = el('ed-radial');
    const ring = el('ed-rd-ring');
    this.needle = el('ed-rd-needle');
    ring.append(this.needle);
    for (let i = 0; i < SLOTS; i++) {
      const box = el('ed-rd-slot');
      const a = (i / SLOTS) * Math.PI * 2;
      box.style.setProperty('--x', `${(Math.sin(a) * 118).toFixed(1)}px`);
      box.style.setProperty('--y', `${(-Math.cos(a) * 118).toFixed(1)}px`);
      const ic = el('ed-rd-ic');
      const nm = el('ed-rd-nm');
      box.append(ic, nm);
      ring.append(box);
      this.slots.push({ box, ic, nm });
    }
    const mid = el('ed-rd-mid');
    this.titleEl = el('ed-rd-title');
    this.dotsEl = el('ed-rd-dots');
    this.subEl = el('ed-rd-sub', 'stick = point · release ↓ = pick');
    mid.append(this.titleEl, this.dotsEl, el('ed-rd-pages', '◀ LB · RB ▶'), this.subEl);
    ring.append(mid);
    this.root.append(ring);
    parent.append(this.root);
  }

  /** Open on `page` with what is armed now highlighted. */
  show(pages: RadialPage[], page: number, armed: string | null): void {
    this.pages = pages.length ? pages : [{ title: 'Nothing to place', items: [] }];
    this.page = Math.max(0, Math.min(this.pages.length - 1, page));
    this.armedId = armed;
    this.sel = -1;
    this.open = true;
    this.render();
    this.root.classList.add('on');
  }

  /** Stick vector (x right, y down, -1..1): a slot once it leaves the dead zone; the pick stays when it springs back. */
  point(x: number, y: number): void {
    if (!this.open) return;
    if (x * x + y * y < 0.36) return;
    let a = Math.atan2(x, -y); // 0 = up, clockwise
    if (a < 0) a += Math.PI * 2;
    const i = Math.round(a / ((Math.PI * 2) / SLOTS)) % SLOTS;
    const items = this.pages[this.page]?.items ?? [];
    if (i >= items.length || i === this.sel) return;
    this.sel = i;
    this.paintSel();
  }

  /** LB / RB: the previous / next page (wraps). */
  turn(d: number): void {
    if (!this.open || this.pages.length < 2) return;
    this.page = (this.page + d + this.pages.length) % this.pages.length;
    this.sel = -1;
    this.render();
  }

  get pageIndex(): number {
    return this.page;
  }

  /** Close; returns the picked item (null = nothing picked). */
  close(): RadialItem | null {
    if (!this.open) return null;
    this.open = false;
    this.root.classList.remove('on');
    const it = this.sel >= 0 ? (this.pages[this.page]?.items[this.sel] ?? null) : null;
    this.sel = -1;
    return it;
  }

  private render(): void {
    const pg = this.pages[this.page];
    this.titleEl.textContent = pg?.title ?? '';
    this.dotsEl.textContent = this.pages.length > 1 ? `${this.page + 1} / ${this.pages.length}` : '';
    for (let i = 0; i < SLOTS; i++) {
      const s = this.slots[i];
      const it = pg?.items[i];
      s.box.classList.toggle('empty', !it);
      s.box.classList.toggle('armed', !!it && (it.id === '' ? this.armedId === null : it.id === this.armedId));
      s.ic.textContent = it ? it.icon || '◆' : '';
      s.nm.textContent = it ? it.name : '';
    }
    this.paintSel();
  }

  private paintSel(): void {
    for (let i = 0; i < SLOTS; i++) this.slots[i].box.classList.toggle('sel', i === this.sel);
    this.needle.classList.toggle('on', this.sel >= 0);
    if (this.sel >= 0) this.needle.style.transform = `rotate(${(this.sel / SLOTS) * 360}deg)`;
    const it = this.sel >= 0 ? this.pages[this.page]?.items[this.sel] : null;
    this.subEl.textContent = it ? `release ↓ = ${it.name}` : 'stick = point · release ↓ = pick';
  }

  dispose(): void {
    this.root.remove();
  }
}
