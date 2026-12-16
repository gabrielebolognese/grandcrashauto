import { registry, type SpawnableDef } from '../../game/registry';
import './editor.css';

export type GizmoMode = 'move' | 'rotate' | 'scale';

export interface PaletteHost {
  readonly phone: boolean;
  arm(id: string | null): void;
  armed(): string | null;
  gizmo(m: GizmoMode): void;
  gizmoMode(): GizmoMode;
  snapCycle(): void;
  snapLabel(): string;
  alignToggle(): void;
  aligned(): boolean;
  undo(): void;
  redo(): void;
  duplicate(): void;
  remove(): void;
  group(): void;
  play(): void;
  close(): void;
  startAs(id: string): void;
  startPlayable(): string;
  layoutAction(a: 'save' | 'code' | 'load' | 'clear' | 'new'): void;
  status(): string;
}

/** Start-as choices (playable ids; missing ones are skipped). */
const STARTS: { id: string; icon: string; label: string }[] = [
  { id: 'car', icon: '🚗', label: 'Car' },
  { id: 'plane.viper', icon: '✈', label: 'Jet' },
  { id: 'hero.ki', icon: '⚡', label: 'Hero' },
  { id: 'foot', icon: '🚶', label: 'On foot' },
  { id: 'plane.jumbo', icon: '🛫', label: 'Jumbo' },
];

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/**
 * G06 · The palette (DOM): desktop = a left side panel, phone = a bottom sheet (➕). Everything registry.spawnables()
 * holds, by category, with a search; tools (✋ select, 🚩 start + start-as chips), gizmo modes, snap, undo / redo,
 * duplicate / delete, layout save / share / load / clear, ▶ PLAY. Plus the top status pill, the PLAY chip and the pad
 * crosshair. `.feat-editor[data-feature=editor]`; never backdrop-filter (it would sit over the canvas).
 */
export class Palette {
  readonly root: HTMLDivElement;
  private readonly panel: HTMLDivElement;
  private readonly search: HTMLInputElement;
  private readonly cats: HTMLDivElement;
  private readonly items: HTMLDivElement;
  private readonly statusEl: HTMLDivElement;
  private readonly playChip: HTMLButtonElement;
  readonly cross: HTMLDivElement;
  private readonly gizmoBtns = new Map<GizmoMode, HTMLButtonElement>();
  private readonly startBtns = new Map<string, HTMLButtonElement>();
  private snapBtn!: HTMLButtonElement;
  private alignBtn!: HTMLButtonElement;
  private selectBtn!: HTMLButtonElement;
  private startBtn!: HTMLButtonElement;
  private cat = 'All';
  private builtFor = -1;
  private open = false;
  private sheetOpen = false;
  private lastStatus = '';

  constructor(private readonly host: PaletteHost) {
    this.root = el('div', 'feat-editor');
    this.root.dataset.feature = 'editor';
    this.statusEl = el('div', 'ed-status');
    this.panel = el('div', 'ed-panel');
    const head = el('div', 'ed-head');
    head.append(el('span', 'ed-title', '🏗️ World editor'));
    const play = el('button', 'ed-btn ed-playbtn', '▶ PLAY');
    play.title = 'PLAY (Enter / F): drive into what you built';
    play.onclick = () => host.play();
    const close = el('button', 'ed-btn ed-x', '✕');
    close.title = 'Close the editor (your build stays in the world)';
    close.onclick = () => host.close();
    head.append(play, close);
    this.search = el('input', 'ed-search');
    this.search.type = 'search';
    this.search.placeholder = 'Search everything you can place…';
    this.search.addEventListener('input', () => this.renderItems());
    this.search.addEventListener('keydown', (e) => {
      if (e.code === 'Escape' || e.code === 'Enter') {
        e.stopPropagation();
        this.search.blur();
        if (e.code === 'Enter') {
          const first = this.items.querySelector<HTMLButtonElement>('.ed-item');
          first?.click();
        }
      }
    });
    this.cats = el('div', 'ed-cats');
    const tools = el('div', 'ed-tools');
    this.selectBtn = el('button', 'ed-tool', '✋ Select');
    this.selectBtn.title = 'Select / move (Esc)';
    this.selectBtn.onclick = () => host.arm(null);
    this.startBtn = el('button', 'ed-tool', '🚩 Start here');
    this.startBtn.title = 'Where PLAY drops you (and as what)';
    this.startBtn.onclick = () => host.arm('editor.start');
    tools.append(this.selectBtn, this.startBtn);
    const starts = el('div', 'ed-starts');
    for (const s of STARTS) {
      const b = el('button', 'ed-chip', `${s.icon} ${s.label}`);
      b.onclick = () => host.startAs(s.id);
      this.startBtns.set(s.id, b);
      starts.append(b);
    }
    this.items = el('div', 'ed-items');
    const foot = el('div', 'ed-foot');
    const row1 = el('div', 'ed-row');
    for (const [m, t, k] of [['move', '↔ Move', '1'], ['rotate', '⟳ Rotate', '2'], ['scale', '⤢ Scale', '3']] as [GizmoMode, string, string][]) {
      const b = el('button', 'ed-btn', t);
      b.title = `${t.slice(2)} gizmo (${k})`;
      b.onclick = () => host.gizmo(m);
      this.gizmoBtns.set(m, b);
      row1.append(b);
    }
    this.snapBtn = el('button', 'ed-btn', '#');
    this.snapBtn.title = 'Grid snap (G cycles 1 · 5 · 0.5 m · off)';
    this.snapBtn.onclick = () => host.snapCycle();
    row1.append(this.snapBtn);
    this.alignBtn = el('button', 'ed-btn', '⟂');
    this.alignBtn.title = 'Align new objects to the ground slope';
    this.alignBtn.onclick = () => {
      host.alignToggle();
      this.sync();
    };
    row1.append(this.alignBtn);
    const row2 = el('div', 'ed-row');
    const mk = (t: string, title: string, fn: () => void) => {
      const b = el('button', 'ed-btn', t);
      b.title = title;
      b.onclick = fn;
      row2.append(b);
      return b;
    };
    mk('↶', 'Undo (Ctrl+Z)', () => host.undo());
    mk('↷', 'Redo (Ctrl+Shift+Z)', () => host.redo());
    mk('⧉', 'Duplicate (Ctrl+D)', () => host.duplicate());
    mk('🗑', 'Delete (Del)', () => host.remove());
    mk('⛓', 'Group / ungroup the selection (Ctrl+G)', () => host.group());
    const row3 = el('div', 'ed-row');
    const mk3 = (t: string, title: string, a: 'save' | 'code' | 'load' | 'clear' | 'new') => {
      const b = el('button', 'ed-btn ed-small', t);
      b.title = title;
      b.onclick = () => host.layoutAction(a);
      row3.append(b);
    };
    mk3('💾 Save', 'Save this layout (up to 20)', 'save');
    mk3('🔗 Code', 'Copy a share code (GL1-…)', 'code');
    mk3('📂 Load', 'Open a saved layout or paste a code', 'load');
    mk3('🧹 Clear', 'Remove everything placed', 'clear');
    foot.append(row1, row2, row3);
    this.panel.append(head, this.search, tools, starts, this.cats, this.items, foot);
    this.playChip = el('button', 'ed-playchip', '⏸ BUILD · rewind  ( ` )');
    this.playChip.title = 'Back to BUILD: everything snaps back (` or View+X)';
    this.playChip.onclick = () => host.play();
    this.cross = el('div', 'ed-cross');
    this.root.append(this.statusEl, this.panel, this.playChip, this.cross);
    this.root.classList.toggle('phone', host.phone);
    // keys typed in the panel never drive the camera / shortcuts
    this.panel.addEventListener('keydown', (e) => e.stopPropagation());
    this.panel.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
  }

  mount(): void {
    if (!this.root.parentElement) (document.getElementById('ui-root') ?? document.body).append(this.root);
  }

  /** BUILD (panel + status), PLAY (the ⏸ chip only), or off. */
  setMode(m: 'build' | 'play' | 'off'): void {
    this.open = m === 'build';
    this.root.classList.toggle('on', m !== 'off');
    this.root.classList.toggle('build', m === 'build');
    this.root.classList.toggle('play', m === 'play');
    if (m === 'build') {
      this.rebuildIfNeeded();
      this.sync();
    } else this.search.blur();
    if (m !== 'build') this.setSheet(false);
  }

  /** Phone: the bottom sheet (➕). */
  setSheet(on: boolean): void {
    this.sheetOpen = on;
    this.root.classList.toggle('sheet', on);
    if (!on) this.search.blur();
  }

  toggleSheet(): void {
    this.setSheet(!this.sheetOpen);
  }

  get sheet(): boolean {
    return this.sheetOpen;
  }

  focusSearch(): void {
    if (this.host.phone) this.setSheet(true);
    this.search.focus();
    this.search.select();
  }

  /** Is the pointer over our DOM (so canvas gestures ignore it). */
  owns(t: EventTarget | null): boolean {
    return !!t && t instanceof Node && this.root.contains(t);
  }

  showCross(on: boolean): void {
    this.cross.classList.toggle('on', on);
  }

  private rebuildIfNeeded(): void {
    if (this.builtFor === registry.version) return;
    this.builtFor = registry.version;
    const groups = new Map<string, number>();
    for (const s of registry.spawnables()) groups.set(s.group, (groups.get(s.group) ?? 0) + 1);
    this.cats.textContent = '';
    const names = ['All', ...[...groups.keys()].sort()];
    if (!names.includes(this.cat)) this.cat = 'All';
    for (const g of names) {
      const b = el('button', 'ed-chip', g);
      b.dataset.cat = g;
      b.onclick = () => {
        this.cat = g;
        for (const c of this.cats.children) (c as HTMLElement).classList.toggle('on', (c as HTMLElement).dataset.cat === g);
        this.renderItems();
      };
      b.classList.toggle('on', g === this.cat);
      this.cats.append(b);
    }
    this.renderItems();
  }

  private renderItems(): void {
    const q = this.search.value.trim().toLowerCase();
    const list: SpawnableDef[] = [];
    for (const s of registry.spawnables()) {
      if (q) {
        if (!(s.id.toLowerCase().includes(q) || s.name.toLowerCase().includes(q) || s.group.toLowerCase().includes(q))) continue;
      } else if (this.cat !== 'All' && s.group !== this.cat) continue;
      list.push(s);
    }
    list.sort((a, b) => (a.group < b.group ? -1 : a.group > b.group ? 1 : a.name < b.name ? -1 : 1));
    this.items.textContent = '';
    let g = '';
    for (const s of list) {
      if (s.group !== g && (q || this.cat === 'All')) {
        g = s.group;
        this.items.append(el('div', 'ed-group', g));
      }
      const b = el('button', 'ed-item');
      b.dataset.id = s.id;
      b.title = `${s.name}\n${s.id}`;
      b.append(el('span', 'ed-ic', s.icon || '◆'), el('span', 'ed-nm', s.name));
      b.onclick = () => {
        this.host.arm(this.host.armed() === s.id ? null : s.id);
        if (this.host.phone) this.setSheet(false);
      };
      this.items.append(b);
    }
    if (!list.length) this.items.append(el('div', 'ed-empty', 'Nothing matches'));
    this.sync();
  }

  /** 📂: the saved layouts in the item list (tap = open, ✕ = delete) + a box to paste a code. */
  showSaved(
    list: { i: number; name: string; n: number; flat: string }[],
    open: (i: number) => void,
    paste: (code: string) => void,
    remove: (i: number) => void,
  ): void {
    if (this.host.phone) this.setSheet(true);
    this.items.textContent = '';
    this.items.append(el('div', 'ed-group', '📂 Saved layouts'));
    const box = el('input', 'ed-search ed-paste');
    box.placeholder = 'Paste a layout code or link (GL1-…)';
    box.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.code === 'Enter' && box.value.trim()) paste(box.value.trim());
      if (e.code === 'Escape') this.renderItems();
    });
    box.addEventListener('paste', () => setTimeout(() => box.value.trim() && paste(box.value.trim()), 0));
    const wrap = el('div', 'ed-pastewrap');
    wrap.append(box);
    this.items.append(wrap);
    if (!list.length) this.items.append(el('div', 'ed-empty', 'Nothing saved yet: 💾 Save keeps up to 20'));
    for (const x of list) {
      const b = el('button', 'ed-item ed-saved');
      b.append(el('span', 'ed-ic', x.flat ? '⬜' : '🗺️'), el('span', 'ed-nm', `${x.name} · ${x.n}`));
      b.onclick = () => {
        open(x.i);
        if (this.host.phone) this.setSheet(false);
      };
      const del = el('span', 'ed-del', '✕');
      del.title = 'Delete';
      del.onclick = (e) => {
        e.stopPropagation();
        remove(x.i);
        b.remove();
      };
      b.append(del);
      this.items.append(b);
    }
    const back = el('button', 'ed-btn ed-back', '← Back to the palette');
    back.onclick = () => this.renderItems();
    this.items.append(back);
  }

  /** Reflect the host state (cheap: classes only). */
  sync(): void {
    const armed = this.host.armed();
    for (const c of this.items.children) {
      const e = c as HTMLElement;
      if (e.dataset.id) e.classList.toggle('on', e.dataset.id === armed);
    }
    this.selectBtn.classList.toggle('on', armed === null);
    this.startBtn.classList.toggle('on', armed === 'editor.start');
    const gm = this.host.gizmoMode();
    for (const [m, b] of this.gizmoBtns) b.classList.toggle('on', m === gm);
    this.snapBtn.textContent = `# ${this.host.snapLabel()}`;
    this.alignBtn.classList.toggle('on', this.host.aligned());
    const sp = this.host.startPlayable();
    for (const [id, b] of this.startBtns) {
      b.classList.toggle('on', id === sp);
      b.style.display = id === 'car' || id === 'foot' || registry.playable(id) ? '' : 'none';
    }
  }

  /** Status line (4 Hz from the host). */
  tickStatus(): void {
    if (!this.open && !this.root.classList.contains('play')) return;
    const s = this.host.status();
    if (s === this.lastStatus) return;
    this.lastStatus = s;
    this.statusEl.textContent = s;
  }

  get isOpen(): boolean {
    return this.open;
  }

  dispose(): void {
    this.root.remove();
  }
}
