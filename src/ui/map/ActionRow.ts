import type { GameContext } from '../../game/contracts';
import { mapActions, type MapActionDef, type MapActionView, type MapTarget, type MapTargetKind } from './actions';

/** Same breakpoint as map.css's phone layout. */
const PHONE = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(max-height: 500px), (max-width: 760px)') : null;

/**
 * U02 slice B · a row of registered map-action buttons for one target (the place / pin card, the sky plane card).
 * Rebuilds its DOM only when the visible set or a label changes. One action is focused (F / pad RB run it, pad
 * D-pad ↑/↓ move it; default = the first `primary` one), marked with a key badge. Phones show at most `phoneMax`
 * buttons (the last slot becomes "More").
 */
export class ActionRow {
  readonly target: MapTarget;
  /** Show the pad's button (RB) on the focused one instead of F. */
  padHint = false;
  private views: MapActionView[] = [];
  /** The views that have a button right now (focus cycles these). */
  private shown: MapActionDef[] = [];
  private btns: HTMLButtonElement[] = [];
  private sig = '';
  private focusId: string | null = null;
  private more = false;

  constructor(
    readonly host: HTMLElement,
    kind: MapTargetKind,
    private ctx: GameContext,
    private phoneMax: number,
    private onRun: (d: MapActionDef) => void,
  ) {
    this.target = { kind, ax: 0, az: 0, name: '' };
  }

  /** Visible actions after the last refresh. */
  get size(): number {
    return this.views.length;
  }

  /** The ids on the card now (agent state). */
  ids(): string[] {
    return this.views.map((v) => v.def.id);
  }

  /** A new target: focus back on its primary action, overflow collapsed. */
  reset(): void {
    this.focusId = null;
    this.more = false;
    this.sig = '';
  }

  /** Re-evaluate the actions for the target (rebuilds the DOM only when something changed). */
  refresh(force = false): void {
    mapActions.forTarget(this.target, this.ctx, this.views);
    let sig = `${this.more ? 1 : 0}${PHONE?.matches ? 1 : 0}${this.padHint ? 1 : 0}`;
    for (const v of this.views) sig += `|${v.def.id}:${v.label}`;
    if (!force && sig === this.sig) return;
    this.sig = sig;
    this.build();
  }

  /** Remove every button (the host is reused by another view, e.g. the sky card's turret pick). */
  clear(): void {
    this.host.textContent = '';
    this.btns.length = 0;
    this.shown.length = 0;
    this.sig = '';
  }

  private build(): void {
    this.clear();
    const all = this.views;
    const max = PHONE?.matches && !this.more ? Math.max(2, this.phoneMax) : Infinity;
    const cut = all.length > max ? max - 1 : all.length;
    for (let i = 0; i < cut; i++) {
      const def = all[i].def;
      const label = all[i].label;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn nm-act btn-${def.tone ?? 'ghost'}`;
      b.textContent = label.startsWith(def.icon) ? label : `${def.icon} ${label}`;
      if (def.doc) b.title = def.doc;
      b.dataset.act = def.id;
      const k = document.createElement('kbd');
      k.className = 'nm-act-k';
      k.textContent = this.padHint ? 'RB' : 'F';
      b.append(k);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this.focusId = def.id;
        this.onRun(def);
      });
      this.host.append(b);
      this.btns.push(b);
      this.shown.push(def);
    }
    if (cut < all.length) {
      const m = document.createElement('button');
      m.type = 'button';
      m.className = 'btn nm-act nm-act-more btn-ghost';
      m.textContent = `More · ${all.length - cut}`;
      m.addEventListener('click', (e) => {
        e.stopPropagation();
        this.more = true;
        this.refresh(true);
      });
      this.host.append(m);
    }
    this.markFocus();
  }

  private focusIndex(): number {
    const s = this.shown;
    if (!s.length) return -1;
    if (this.focusId) {
      for (let i = 0; i < s.length; i++) if (s[i].id === this.focusId) return i;
    }
    for (let i = 0; i < s.length; i++) if (s[i].primary) return i;
    return 0;
  }

  private markFocus(): void {
    const fi = this.focusIndex();
    for (let i = 0; i < this.btns.length; i++) this.btns[i].classList.toggle('focus', i === fi);
  }

  /** Pad D-pad ↑/↓: move the focus (past the last visible one on a phone = show the rest). */
  step(d: number): void {
    const s = this.shown;
    if (!s.length) return;
    const i = this.focusIndex();
    if (d > 0 && i === s.length - 1 && this.views.length > s.length) {
      this.more = true;
      this.focusId = this.views[s.length]?.def.id ?? null;
      this.refresh(true);
      return;
    }
    const n = (((i + d) % s.length) + s.length) % s.length;
    this.focusId = s[n].id;
    this.markFocus();
  }

  /** F / pad RB: run the focused action. False when there is none. */
  runFocused(): boolean {
    const i = this.focusIndex();
    if (i < 0) return false;
    this.onRun(this.shown[i]);
    return true;
  }
}
