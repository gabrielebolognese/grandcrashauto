import type { DirectorFreq, DirectorMode } from '../../camera/director/Director';
import type { GameContext, HudButtonHandle } from '../../game/contracts';

/** What the chip drives (DirectorFeature). */
export interface DirectorControls {
  readonly mode: DirectorMode;
  readonly freq: DirectorFreq;
  readonly slowmo: boolean;
  readonly shot: string | null;
  toggle(): void;
  setMode(m: DirectorMode, toast?: boolean): void;
  setFreq(f: DirectorFreq): void;
  setSlowmo(on: boolean): void;
}

/**
 * The 🎬 chip (HUD `chip` slot, top bar): tap = director on / off, long-press (or right-click) = the settings sheet:
 * off / on / auto replay, frequency low / normal / high, impact slow-mo on / off. The icon rolls while a shot runs.
 */
export class DirectorChip {
  private handle: HudButtonHandle | null = null;
  private sheet: HTMLDivElement | null = null;
  private modeBtns: HTMLButtonElement[] = [];
  private freqBtns: HTMLButtonElement[] = [];
  private slowBtn: HTMLButtonElement | null = null;
  private pollT = 0;
  private shown = '';
  private cleanups: (() => void)[] = [];

  constructor(
    private readonly ctx: GameContext,
    private readonly d: DirectorControls,
    longPressMs: number,
  ) {
    this.handle = ctx.ui.addButton({
      id: 'director.chip',
      slot: 'chip',
      label: 'Director',
      icon: '🎬',
      modes: 'all',
      action: 'director.toggle',
      onPress: () => this.d.toggle(),
      onLongPress: () => this.openSheet(),
      longPressMs,
      active: () => this.d.mode !== 'off',
      priority: 4,
    });
  }

  init(): void {
    const el = this.handle?.el;
    if (!el) return;
    el.classList.add('director-chip');
    const ctxMenu = () => this.openSheet();
    el.addEventListener('contextmenu', ctxMenu);
    this.cleanups.push(() => el.removeEventListener('contextmenu', ctxMenu));
  }

  flash(): void {
    this.handle?.flash();
  }

  update(rdt: number): void {
    this.pollT -= rdt;
    if (this.pollT > 0) return;
    this.pollT = 0.2;
    const d = this.d;
    const st = `${d.mode}|${d.freq}|${d.slowmo}|${d.shot ? 1 : 0}`;
    if (st === this.shown) return;
    this.shown = st;
    const el = this.handle?.el;
    if (el) {
      el.classList.toggle('rolling', !!d.shot);
      el.classList.toggle('off', d.mode === 'off');
      el.setAttribute('aria-pressed', d.mode !== 'off' ? 'true' : 'false');
    }
    this.handle?.setLabel(d.mode === 'off' ? 'Director off' : d.mode === 'auto' ? 'Director +replay' : 'Director');
    this.syncSheet();
  }

  private buildSheet(): HTMLDivElement {
    const root = document.getElementById('ui-root') ?? document.body;
    const sheet = document.createElement('div');
    sheet.className = 'director-sheet touch-ctl';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-label', 'Director camera');
    const mk = (text: string, cls: string, fn: () => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.textContent = text;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        fn();
        this.pollT = 0;
        this.shown = '';
        this.syncSheet();
      });
      return b;
    };
    const row = (...btns: HTMLButtonElement[]) => {
      const r = document.createElement('div');
      r.className = 'ds-row';
      r.append(...btns);
      return r;
    };
    const label = (text: string, cls: string) => {
      const t = document.createElement('div');
      t.className = cls;
      t.textContent = text;
      return t;
    };
    const modes: [DirectorMode, string][] = [['off', 'Off'], ['on', '🎬 On'], ['auto', 'On + replay']];
    this.modeBtns = modes.map(([m, t]) => {
      const b = mk(t, 'ds-mode', () => this.d.setMode(m, true));
      b.dataset.v = m;
      return b;
    });
    const freqs: [DirectorFreq, string][] = [['low', 'Rarely'], ['normal', 'Normal'], ['high', 'Often']];
    this.freqBtns = freqs.map(([f, t]) => {
      const b = mk(t, 'ds-freq', () => this.d.setFreq(f));
      b.dataset.v = f;
      return b;
    });
    this.slowBtn = mk('', 'ds-slow', () => this.d.setSlowmo(!this.d.slowmo));
    sheet.append(
      label('Director camera', 'ds-title'),
      row(...this.modeBtns),
      label('How often it takes over', 'ds-sub'),
      row(...this.freqBtns),
      row(this.slowBtn),
    );
    sheet.addEventListener('pointerdown', (e) => e.stopPropagation());
    root.append(sheet);
    const outside = (e: PointerEvent) => {
      if (!this.sheet?.classList.contains('open')) return;
      const t = e.target as Node | null;
      if (t && (this.sheet.contains(t) || this.handle?.el.contains(t))) return;
      this.closeSheet();
    };
    window.addEventListener('pointerdown', outside, true);
    this.cleanups.push(() => {
      window.removeEventListener('pointerdown', outside, true);
      sheet.remove();
    });
    return sheet;
  }

  private syncSheet(): void {
    if (!this.sheet) return;
    const d = this.d;
    for (const b of this.modeBtns) b.classList.toggle('cur', b.dataset.v === d.mode);
    for (const b of this.freqBtns) b.classList.toggle('cur', b.dataset.v === d.freq);
    if (this.slowBtn) {
      this.slowBtn.textContent = `Impact slow-mo: ${d.slowmo ? 'ON' : 'OFF'}`;
      this.slowBtn.classList.toggle('cur', d.slowmo);
    }
  }

  openSheet(): void {
    if (this.ctx.game.state !== 'driving') return;
    if (!this.sheet) this.sheet = this.buildSheet();
    const sheet = this.sheet;
    const r = this.handle?.el.getBoundingClientRect();
    const w = Math.min(330, window.innerWidth - 16);
    const hasChip = !!r && r.width > 0;
    const x = hasChip ? Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8) : (window.innerWidth - w) / 2;
    sheet.style.left = `${x}px`;
    sheet.style.top = `${hasChip ? r.bottom + 10 : 70}px`;
    sheet.style.width = `${w}px`;
    this.syncSheet();
    sheet.classList.add('open');
  }

  closeSheet(): void {
    this.sheet?.classList.remove('open');
  }

  dispose(): void {
    this.closeSheet();
    for (const c of this.cleanups) c();
    this.cleanups = [];
    this.handle?.remove();
    this.handle = null;
    this.sheet = null;
  }
}
