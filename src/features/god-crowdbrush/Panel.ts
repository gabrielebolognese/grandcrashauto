import { BEHAVIOURS, LOOKS, SHAPES, type Behaviour, type LookMode, type Shape } from './types';
import './crowdbrush.css';

export interface PanelHandlers {
  shape(s: Shape): void;
  beh(b: Behaviour): void;
  look(l: LookMode): void;
  count(n: number): void;
  word(w: string): void;
  undo(): void;
  redo(): void;
  poke(): void;
  clear(): void;
  done(): void;
}

export interface PanelState {
  shape: Shape;
  beh: Behaviour;
  look: LookMode;
  count: number;
  word: string;
  painted: number;
  cap: number;
  /** People the stroke in progress / under the cursor would place. */
  preview: number;
  size: string;
  hint: string;
  bad: boolean;
}

/**
 * G05 · The brush's DOM (under #ui-root, `data-feature="crowdbrush"`, CSS scoped to `.feat-cbrush`). PC: a bottom bar
 * with every control + the key line. Phone: a bottom sheet with exactly 6 controls (shape chips · count slider (the
 * word field in text mode) · behaviour chips · look chips · UNDO · DONE); chip rows scroll sideways.
 */
export class BrushPanel {
  readonly el: HTMLDivElement;
  readonly word: HTMLInputElement;
  private readonly slider: HTMLInputElement;
  private readonly nOut: HTMLElement;
  private readonly stat: HTMLElement;
  private readonly hint: HTMLElement;
  private readonly size: HTMLElement;
  private readonly chips = new Map<string, HTMLButtonElement>();
  private last = '';

  constructor(private readonly h: PanelHandlers, phone: boolean, min: number, max: number) {
    const el = document.createElement('div');
    el.className = `feat-cbrush${phone ? ' phone' : ''}`;
    el.dataset.feature = 'crowdbrush';
    el.innerHTML = `
      <div class="cb-head"><b>🖌 Crowd brush</b><span class="cb-stat"></span><span class="cb-size"></span></div>
      <div class="cb-row cb-shapes"></div>
      <div class="cb-row cb-count"><span class="cb-lbl">People</span><input class="cb-slider" type="range" step="5"><b class="cb-n"></b><input class="cb-word" maxlength="14" spellcheck="false" autocomplete="off" placeholder="TYPE A WORD"></div>
      <div class="cb-row cb-behs"></div>
      <div class="cb-row cb-looks"></div>
      <div class="cb-btns">
        <button class="cb-undo" type="button">↶ Undo</button>
        <button class="cb-redo pc" type="button">↷ Redo</button>
        <button class="cb-poke pc" type="button">🁢 Poke</button>
        <button class="cb-clear pc" type="button">🧹 Clear all</button>
        <button class="cb-done" type="button">✓ Done</button>
      </div>
      <div class="cb-hint pc"></div>`;
    this.el = el;
    const q = <T extends HTMLElement>(s: string) => el.querySelector(s) as T;
    this.slider = q<HTMLInputElement>('.cb-slider');
    this.slider.min = String(min);
    this.slider.max = String(max);
    this.word = q<HTMLInputElement>('.cb-word');
    this.nOut = q('.cb-n');
    this.stat = q('.cb-stat');
    this.hint = q('.cb-hint');
    this.size = q('.cb-size');
    const chipRow = (sel: string, items: readonly { id: string; icon: string; label: string; key?: string }[], prefix: string, on: (id: string) => void) => {
      const row = q(sel);
      for (const it of items) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'cb-chip';
        b.innerHTML = `<span class="cb-ic">${it.icon}</span>${it.label}${it.key && !phone ? `<kbd>${it.key}</kbd>` : ''}`;
        b.addEventListener('click', () => on(it.id));
        row.appendChild(b);
        this.chips.set(`${prefix}:${it.id}`, b);
      }
    };
    chipRow('.cb-shapes', SHAPES, 's', (id) => h.shape(id as Shape));
    chipRow('.cb-behs', BEHAVIOURS, 'b', (id) => h.beh(id as Behaviour));
    chipRow('.cb-looks', LOOKS, 'l', (id) => h.look(id as LookMode));
    this.slider.addEventListener('input', () => h.count(Number(this.slider.value)));
    this.word.addEventListener('input', () => h.word(this.word.value));
    this.word.addEventListener('keydown', (e) => {
      if (e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.word.blur();
      }
      e.stopPropagation(); // typing never reaches the brush keys
    });
    q('.cb-undo').addEventListener('click', () => h.undo());
    q('.cb-redo').addEventListener('click', () => h.redo());
    q('.cb-poke').addEventListener('click', () => h.poke());
    q('.cb-clear').addEventListener('click', () => h.clear());
    q('.cb-done').addEventListener('click', () => h.done());
    // the canvas under the panel never sees its pointer events
    for (const t of ['pointerdown', 'pointermove', 'pointerup', 'wheel']) el.addEventListener(t, (e) => e.stopPropagation());
    (document.getElementById('ui-root') ?? document.body).appendChild(el);
  }

  show(on: boolean): void {
    this.el.classList.toggle('on', on);
    if (!on) this.word.blur();
  }

  get typing(): boolean {
    return document.activeElement === this.word;
  }

  sync(s: PanelState): void {
    const key = `${s.shape}|${s.beh}|${s.look}|${s.count}|${s.word}|${s.painted}|${s.cap}|${s.preview}|${s.size}|${s.hint}|${s.bad}`;
    if (key === this.last) return;
    this.last = key;
    for (const [k, b] of this.chips) {
      const [p, id] = k.split(':');
      b.classList.toggle('sel', (p === 's' && id === s.shape) || (p === 'b' && id === s.beh) || (p === 'l' && id === s.look));
    }
    this.el.classList.toggle('text', s.shape === 'text');
    if (document.activeElement !== this.slider) this.slider.value = String(s.count);
    if (!this.typing && this.word.value !== s.word) this.word.value = s.word;
    this.nOut.textContent = s.preview > 0 ? `${s.preview}` : `${s.count}`;
    this.stat.textContent = `${s.painted} / ${s.cap} painted`;
    this.stat.classList.toggle('full', s.painted >= s.cap);
    this.size.textContent = s.size;
    this.hint.textContent = s.hint;
    this.el.classList.toggle('bad', s.bad);
  }

  focusWord(): void {
    this.word.focus();
    this.word.select();
  }

  dispose(): void {
    this.el.remove();
  }
}
