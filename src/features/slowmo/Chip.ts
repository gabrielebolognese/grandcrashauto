import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { firstPad } from './pad';
import type { SlowMo } from './SlowMo';
import './slowmo.css';

/** blockInput owner while the pad drives the sheet. */
const BLOCK = 'slowmo.sheet';
/** Stick deflection that counts as a d-pad step in the pad sheet. */
const STICK = 0.55;

/**
 * The ⏱ slow-mo chip (HUD `chip` slot, top centre) + its long-press speed sheet. Tap = bullet time on/off;
 * long-press (or right-click) = the sheet: freeze, 5 / 10 / 25 / 50 %, auto slow-mo on/off, off. While time crawls the
 * chip shows the speed and its stopwatch beats with the heartbeat; frozen, it turns icy.
 * Pad (F08-b): holding SLOWMO opens the same sheet in pad mode: modal (gameplay input blocked, so the d-pad's own
 * meanings don't fire), d-pad ↑/↓ or the left stick scrub the speed live, A keeps it, B restores what ran before.
 */
export class Chip {
  private handle: HudButtonHandle | null = null;
  private sheet: HTMLDivElement | null = null;
  private titleEl: HTMLDivElement | null = null;
  private autoBtn: HTMLButtonElement | null = null;
  private speedBtns: HTMLButtonElement[] = [];
  private pollT = 0;
  private shown = '';
  private cleanups: (() => void)[] = [];
  // pad mode
  private padModal = false;
  private padArmed = false;
  private padDir = 0;
  private padRepeat = 0;
  private padA = false;
  private padB = false;
  private padRestore: { on: boolean; frozen: boolean; target: number } | null = null;

  constructor(
    private readonly ctx: GameContext,
    private readonly sm: SlowMo,
  ) {
    this.handle = ctx.ui.addButton({
      id: 'slowmo.chip',
      slot: 'chip',
      label: 'Slow-mo',
      icon: '⏱',
      modes: 'all',
      action: 'slowmo.toggle',
      onPress: () => this.sm.toggle(),
      onLongPress: () => this.openSheet(),
      longPressMs: sm.cfg.longPressMs,
      active: () => this.sm.on,
      priority: 5,
    });
  }

  init(): void {
    const el = this.handle?.el;
    if (!el) return;
    el.classList.add('slowmo-chip');
    // desktop: right-click opens the sheet too (the slot button already blocks the context menu)
    const ctxMenu = () => this.openSheet();
    el.addEventListener('contextmenu', ctxMenu);
    this.cleanups.push(() => el.removeEventListener('contextmenu', ctxMenu));
  }

  flash(): void {
    this.handle?.flash();
  }

  /** The pad drives the sheet right now (modal). */
  get padSheetOpen(): boolean {
    return this.padModal;
  }

  update(rdt: number): void {
    if (this.padModal) this.padNav(rdt);
    this.pollT -= rdt;
    if (this.pollT > 0) return;
    this.pollT = 0.2;
    const sm = this.sm;
    const st = `${sm.mode}|${sm.target}|${sm.auto}`;
    if (st === this.shown) return;
    this.shown = st;
    const el = this.handle?.el;
    if (el) {
      el.classList.toggle('on', sm.mode === 'crawl');
      el.classList.toggle('frozen', sm.mode === 'frozen');
      el.setAttribute('aria-pressed', sm.on ? 'true' : 'false');
    }
    this.handle?.setLabel(sm.mode === 'off' ? 'Slow-mo' : sm.mode === 'frozen' ? 'Frozen' : `${Math.round(sm.target * 100)} %`);
    this.handle?.setIcon(sm.mode === 'frozen' ? '🧊' : '⏱');
    this.syncSheet();
  }

  // ─────────────────────────────── speed sheet ───────────────────────────────
  private buildSheet(): HTMLDivElement {
    const root = document.getElementById('ui-root') ?? document.body;
    const sheet = document.createElement('div');
    sheet.className = 'slowmo-sheet touch-ctl';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-label', 'Slow-mo speed');
    const title = document.createElement('div');
    title.className = 'sms-title';
    title.textContent = 'Bullet time';
    this.titleEl = title;
    const row = document.createElement('div');
    row.className = 'sms-row';
    const presets = [...this.sm.cfg.presets].sort((a, b) => a - b);
    this.speedBtns = presets.map((s) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sms-speed';
      b.textContent = s <= 0 ? '🧊 Freeze' : `${Math.round(s * 100)} %`;
      b.dataset.s = String(s);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (s <= 0) this.sm.freeze();
        else this.sm.setSpeed(s, true);
        this.closeSheet();
      });
      row.append(b);
      return b;
    });
    const foot = document.createElement('div');
    foot.className = 'sms-foot';
    const auto = document.createElement('button');
    auto.type = 'button';
    auto.className = 'sms-auto';
    auto.addEventListener('click', (e) => {
      e.stopPropagation();
      this.sm.setAuto(!this.sm.auto);
      this.syncSheet();
    });
    const off = document.createElement('button');
    off.type = 'button';
    off.className = 'sms-off';
    off.textContent = 'Off';
    off.addEventListener('click', (e) => {
      e.stopPropagation();
      this.sm.stop();
      this.closeSheet();
    });
    foot.append(auto, off);
    this.autoBtn = auto;
    const hint = document.createElement('div');
    hint.className = 'sms-hint';
    hint.textContent = '✚ ↑ faster · ↓ slower · Ⓐ keep · Ⓑ cancel';
    sheet.append(title, row, foot, hint);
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
    const sm = this.sm;
    if (this.titleEl) this.titleEl.textContent = sm.mode === 'off' ? 'Bullet time' : sm.mode === 'frozen' ? 'Bullet time · frozen' : `Bullet time · ${Math.round(sm.target * 100)} %`;
    for (const b of this.speedBtns) {
      const s = Number(b.dataset.s);
      const cur = sm.mode === 'frozen' ? s === 0 : sm.mode === 'crawl' && Math.abs(s - sm.target) < 0.004;
      b.classList.toggle('cur', cur);
    }
    if (this.autoBtn) {
      this.autoBtn.textContent = `Auto slow-mo: ${sm.auto ? 'ON' : 'OFF'}`;
      this.autoBtn.classList.toggle('cur', sm.auto);
    }
  }

  /** Open the speed sheet under the chip. `pad`: the pad drives it (modal; bullet time starts if it was off). */
  openSheet(pad = false): void {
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
    if (pad && !this.padModal) {
      const sm = this.sm;
      this.padRestore = { on: sm.on, frozen: sm.frozen, target: sm.target };
      this.padModal = true;
      this.padArmed = false; // the SLOWMO chord is usually still held: wait for a clean pad
      this.padDir = 0;
      this.ctx.game.blockInput(BLOCK, true);
      if (!sm.on) sm.start();
    }
    sheet.classList.toggle('pad', this.padModal);
    this.pollT = 0;
    this.syncSheet();
    sheet.classList.add('open');
  }

  closeSheet(): void {
    this.sheet?.classList.remove('open');
    if (!this.padModal) return;
    this.padModal = false;
    this.padRestore = null;
    this.sheet?.classList.remove('pad');
    this.ctx.game.blockInput(BLOCK, false);
  }

  /** B on the pad sheet: close it and go back to what ran before it opened. */
  private cancelSheet(): void {
    const r = this.padRestore;
    this.closeSheet();
    if (r) this.sm.restore(r);
  }

  /** Pad mode: d-pad ↑/↓ (← / → and the left stick too) scrub the speed live, A keeps it, B cancels. */
  private padNav(rdt: number): void {
    const gp = firstPad();
    if (!gp || this.ctx.game.state !== 'driving' || this.ctx.replay.active) {
      this.closeSheet(); // never leave gameplay input blocked behind a sheet nobody can drive
      return;
    }
    const b = gp.buttons;
    const sx = gp.axes[0] ?? 0;
    const sy = gp.axes[1] ?? 0;
    const up = !!b[12]?.pressed || !!b[15]?.pressed || sy < -STICK || sx > STICK;
    const down = !!b[13]?.pressed || !!b[14]?.pressed || sy > STICK || sx < -STICK;
    const dir = up && !down ? 1 : down && !up ? -1 : 0;
    const a = !!b[0]?.pressed;
    const bb = !!b[1]?.pressed;
    if (!this.padArmed) {
      if (dir === 0 && !a && !bb) this.padArmed = true;
    } else {
      if (dir !== 0 && (dir !== this.padDir || (this.padRepeat -= rdt) <= 0)) {
        this.padRepeat = dir !== this.padDir ? 0.42 : 0.2; // first step, then auto-repeat while held
        this.sm.stepPreset(dir, false);
        this.pollT = 0; // show it now
      }
      if (a && !this.padA) this.closeSheet();
      else if (bb && !this.padB) this.cancelSheet();
    }
    this.padDir = dir;
    this.padA = a;
    this.padB = bb;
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
