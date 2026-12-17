import './carcannon.css';

/**
 * Y01 · the cannon's DOM HUD: a brass control plate (ammo, arc, target, range, flight time, hints), the manual-aim
 * range ladder, and the big 3-2-1. Text is written only when it changes (the system calls set() at ~10 Hz).
 */
export class CannonHud {
  private root: HTMLDivElement | null = null;
  private title!: HTMLDivElement;
  private rows!: HTMLDivElement;
  private hint!: HTMLDivElement;
  private ladder!: HTMLDivElement;
  private mark!: HTMLDivElement;
  private ladderTxt!: HTMLDivElement;
  private big!: HTMLDivElement;
  private last = '';
  private lastHint = '';
  private lastBig = '';
  private lastTitle = '';

  private ensure(): boolean {
    if (this.root) return true;
    if (typeof document === 'undefined') return false;
    const host = document.getElementById('ui-root') ?? document.body;
    const r = document.createElement('div');
    r.className = 'cc-hud';
    r.style.display = 'none';
    r.innerHTML =
      '<div class="cc-plate"><div class="cc-title"></div><div class="cc-rows"></div><div class="cc-hint"></div></div>' +
      '<div class="cc-ladder"><div class="cc-scale"></div><div class="cc-mark"></div><div class="cc-ltxt"></div></div>' +
      '<div class="cc-big"></div>';
    host.appendChild(r);
    this.root = r;
    this.title = r.querySelector('.cc-title') as HTMLDivElement;
    this.rows = r.querySelector('.cc-rows') as HTMLDivElement;
    this.hint = r.querySelector('.cc-hint') as HTMLDivElement;
    this.ladder = r.querySelector('.cc-ladder') as HTMLDivElement;
    this.mark = r.querySelector('.cc-mark') as HTMLDivElement;
    this.ladderTxt = r.querySelector('.cc-ltxt') as HTMLDivElement;
    this.big = r.querySelector('.cc-big') as HTMLDivElement;
    const scale = r.querySelector('.cc-scale') as HTMLDivElement;
    for (const km of [15, 10, 5, 3, 2, 1, 0.5, 0.2]) {
      const t = document.createElement('div');
      t.className = 'cc-tick';
      t.style.bottom = `${ladderPos(km * 1000) * 100}%`;
      t.textContent = km >= 1 ? `${km} km` : `${km * 1000} m`;
      scale.appendChild(t);
    }
    return true;
  }

  show(on: boolean): void {
    if (!on && !this.root) return;
    if (!this.ensure()) return;
    const d = on ? '' : 'none';
    if (this.root!.style.display !== d) this.root!.style.display = d;
  }

  set(title: string, rows: string, hint: string): void {
    if (!this.ensure()) return;
    if (title !== this.lastTitle) this.title.textContent = this.lastTitle = title;
    if (rows !== this.last) this.rows.innerHTML = this.last = rows;
    if (hint !== this.lastHint) this.hint.textContent = this.lastHint = hint;
  }

  /** Manual-aim range ladder: range in m, or < 0 to hide. */
  ladderAt(range: number): void {
    if (!this.ensure()) return;
    const on = range >= 0;
    this.ladder.style.display = on ? '' : 'none';
    if (!on) return;
    this.mark.style.bottom = `${ladderPos(range) * 100}%`;
    const t = range >= 1000 ? `${(range / 1000).toFixed(1)} km` : `${Math.round(range)} m`;
    if (this.ladderTxt.textContent !== t) this.ladderTxt.textContent = t;
  }

  /** The 3-2-1 (or '' to hide). */
  countdown(s: string): void {
    if (!this.ensure() || s === this.lastBig) return;
    this.lastBig = s;
    this.big.textContent = s;
    this.big.classList.remove('cc-pop');
    if (s) {
      void this.big.offsetWidth;
      this.big.classList.add('cc-pop');
    }
  }

  dispose(): void {
    this.root?.remove();
    this.root = null;
  }
}

/** 0..1 on a log scale between 200 m and 15 km. */
function ladderPos(m: number): number {
  const a = Math.log(200), b = Math.log(15000);
  return Math.min(1, Math.max(0, (Math.log(Math.max(200, m)) - a) / (b - a)));
}
