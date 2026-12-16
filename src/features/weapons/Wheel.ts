import type { GameContext } from '../../game/contracts';
import { WCFG } from './config';
import type { Weapons } from './Weapons';
import { len2 } from '../../core/math';

const PER_PAGE = 8;

function div(cls: string, text?: string): HTMLDivElement {
  const e = document.createElement('div');
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/**
 * The weapon wheel: hold Z (PC), hold WHEEL / D-pad ↓ (pad), long-press the WEAPON chip (phone). 8 sectors per page
 * fan out around the cursor / thumb while the world slows to 30 % (not when the agent or the film recorder drives);
 * point at a sector (mouse, right stick, thumb), release to equip. Esc / right click cancels; [ ] / LB RB flip pages.
 */
export class WeaponWheel {
  open = false;
  private el: HTMLDivElement;
  private ring: HTMLDivElement;
  private mid: HTMLDivElement;
  private midName: HTMLElement;
  private midBlurb: HTMLElement;
  private midPage: HTMLElement;
  private secs: { el: HTMLDivElement; ic: HTMLSpanElement; nm: HTMLSpanElement; x: number; y: number }[] = [];
  private page = 0;
  private hot = -1;
  private cx = 0;
  private cy = 0;
  private source: 'key' | 'pad' | 'touch' | null = null;
  private mx = 0;
  private my = 0;
  private keyWas = false;
  private padWas = false;
  private padT = 0;
  private padPage = [false, false];
  private slowed = false;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext, private w: Weapons) {
    this.el = div('wpn-wheel');
    this.el.append(div('wpn-wheel-shade'));
    this.ring = div('wpn-wheel-ring');
    for (let k = 0; k < PER_PAGE; k++) {
      const s = div('wpn-wheel-sec');
      const ic = document.createElement('span');
      ic.className = 'ic';
      const nm = document.createElement('span');
      nm.className = 'nm';
      s.append(ic, nm);
      this.ring.append(s);
      this.secs.push({ el: s, ic, nm, x: 0, y: 0 });
    }
    this.mid = div('wpn-wheel-mid');
    this.midName = document.createElement('b');
    this.midBlurb = document.createElement('span');
    this.midPage = document.createElement('em');
    this.mid.append(this.midName, this.midBlurb, this.midPage);
    this.ring.append(this.mid);
    this.el.append(this.ring);
    (document.getElementById('ui-root') ?? document.body).append(this.el);
    const mm = (e: PointerEvent) => {
      this.mx = e.clientX;
      this.my = e.clientY;
    };
    const kd = (e: KeyboardEvent) => {
      if (!this.open) return;
      if (e.code === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.close(false);
      } else if (e.code === 'BracketLeft' || e.code === 'BracketRight') {
        e.preventDefault();
        e.stopPropagation();
        this.flip(e.code === 'BracketRight' ? 1 : -1);
      }
    };
    const pd = (e: PointerEvent) => {
      if (this.open && e.pointerType === 'mouse' && e.button === 2) this.close(false);
    };
    window.addEventListener('pointermove', mm, { passive: true });
    window.addEventListener('keydown', kd, true);
    window.addEventListener('pointerdown', pd, true);
    this.offs.push(
      () => window.removeEventListener('pointermove', mm),
      () => window.removeEventListener('keydown', kd, true),
      () => window.removeEventListener('pointerdown', pd, true),
    );
  }

  /** Open centred at (x, y) CSS px. Returns false when there is nothing to pick. */
  openAt(x: number, y: number, source: 'key' | 'pad' | 'touch'): boolean {
    const L = this.w.loadout;
    if (!L || !L.slots.length || !this.w.armed) return false;
    this.open = true;
    this.source = source;
    // keep the ring inside the screen
    const R = this.radius();
    const W = window.innerWidth, H = window.innerHeight;
    const m = R + 50;
    this.cx = Math.min(W - m, Math.max(m, x));
    this.cy = Math.min(H - m, Math.max(m, y));
    this.el.style.setProperty('--wx', `${this.cx}px`);
    this.el.style.setProperty('--wy', `${this.cy}px`);
    this.page = Math.floor(L.current / PER_PAGE);
    this.hot = -1;
    this.mx = x;
    this.my = y;
    this.fill();
    this.el.classList.add('open');
    return true;
  }

  /**
   * Phone: long-press on the WEAPON chip → the wheel centred on the thumb (the chip's centre); slide onto a sector,
   * lift to equip (the chip keeps the pointer capture, its moves bubble to window).
   */
  openTouch(anchor: HTMLElement | null): void {
    const r = anchor?.getBoundingClientRect();
    const x = r ? r.left + r.width / 2 : window.innerWidth / 2;
    const y = r ? r.top + r.height / 2 : window.innerHeight / 2;
    if (!this.openAt(x, y, 'touch')) return;
    const move = (e: PointerEvent) => this.point(e.clientX, e.clientY);
    const up = (e: PointerEvent) => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      if (this.source === 'touch') this.close(e.type === 'pointerup');
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
  }

  /** Touch / external pointer position while open. */
  point(x: number, y: number): void {
    this.mx = x;
    this.my = y;
    this.pickFrom(x - this.cx, y - this.cy, 26);
  }

  close(equip: boolean): void {
    if (!this.open) return;
    const L = this.w.loadout;
    if (equip && L && this.hot >= 0) {
      const s = L.slots[this.page * PER_PAGE + this.hot];
      if (s) this.w.select(s.def.id);
    }
    this.open = false;
    this.source = null;
    this.el.classList.remove('open');
    this.unslow();
  }

  flip(d: number): void {
    const L = this.w.loadout;
    if (!L) return;
    const pages = Math.max(1, Math.ceil(L.slots.length / PER_PAGE));
    this.page = (this.page + d + pages) % pages;
    this.hot = -1;
    this.fill();
  }

  update(realDt: number, armed: boolean): void {
    const { ctx } = this;
    if (!armed) {
      if (this.open) this.close(false);
      this.keyWas = false;
      this.padWas = false;
      return;
    }
    // keyboard: hold Z (TODO(Z00): read the 'weapon.wheel' action's source once Input exposes it)
    const key = ctx.input.isKeyDown('KeyZ');
    if (key && !this.keyWas && !this.open) this.openAt(window.innerWidth / 2, window.innerHeight / 2, 'key');
    if (!key && this.keyWas && this.open && this.source === 'key') this.close(true);
    this.keyWas = key;
    // gamepad: WHEEL (D-pad ↓, TODO(U01)) tap = next, hold = wheel; right stick picks; LB/RB flip pages
    const pads = navigator.getGamepads?.() ?? [];
    let gp: Gamepad | null = null;
    for (const g of pads) if (g && g.connected) { gp = g; break; }
    const down = !!gp?.buttons[13]?.pressed;
    if (down) {
      this.padT += realDt;
      if (this.padT > 0.25 && !this.open) this.openAt(window.innerWidth / 2, window.innerHeight / 2, 'pad');
    } else if (this.padWas) {
      if (this.open && this.source === 'pad') this.close(true);
      else if (this.padT <= 0.25) this.w.cycle(1, 'pad'); // X05: the designator's strike types
      this.padT = 0;
    }
    this.padWas = down;
    if (!this.open) return;
    if (this.source === 'pad' && gp) {
      const ax = gp.axes[2] ?? 0, ay = gp.axes[3] ?? 0;
      if (len2(ax, ay) > 0.5) this.pickFrom(ax, ay, 0);
      for (const [i, b] of [[0, 4], [1, 5]] as const) {
        const p = !!gp.buttons[b]?.pressed;
        if (p && !this.padPage[i]) this.flip(i ? 1 : -1);
        this.padPage[i] = p;
      }
    } else if (this.source === 'key') this.pickFrom(this.mx - this.cx, this.my - this.cy, 28);
    // the world slows while you choose (not for the agent / the film recorder)
    const slow = !ctx.agent && !ctx.engine.filming;
    if (slow !== this.slowed) {
      this.slowed = slow;
      ctx.game.holdTimeScale('weapons.wheel', slow ? WCFG.wheelSlowMo : null);
    }
  }

  private unslow(): void {
    if (!this.slowed) return;
    this.slowed = false;
    this.ctx.game.holdTimeScale('weapons.wheel', null);
  }

  private radius(): number {
    return window.innerHeight < 420 ? Math.min(120, window.innerHeight * 0.32) : Math.min(150, window.innerHeight * 0.34);
  }

  /** Highlight the sector in direction (dx, dy) if it is farther than dead px from the centre. */
  private pickFrom(dx: number, dy: number, dead: number): void {
    if (len2(dx, dy) < dead) return;
    const a = Math.atan2(dy, dx); // 0 = right, clockwise in screen space
    let k = Math.round((a + Math.PI / 2) / (Math.PI / 4));
    k = ((k % PER_PAGE) + PER_PAGE) % PER_PAGE;
    const L = this.w.loadout;
    if (!L || !L.slots[this.page * PER_PAGE + k]) return;
    if (k === this.hot) return;
    if (this.hot >= 0) this.secs[this.hot].el.classList.remove('hot');
    this.hot = k;
    this.secs[k].el.classList.add('hot');
    this.midText();
    this.ctx.events.emit('vibrate', { pattern: 8 });
  }

  private fill(): void {
    const L = this.w.loadout;
    if (!L) return;
    const R = this.radius();
    for (let k = 0; k < PER_PAGE; k++) {
      const s = this.secs[k];
      const slot = L.slots[this.page * PER_PAGE + k];
      const a = -Math.PI / 2 + (k * Math.PI * 2) / PER_PAGE;
      s.el.style.setProperty('--x', `${(Math.cos(a) * R).toFixed(1)}px`);
      s.el.style.setProperty('--y', `${(Math.sin(a) * R).toFixed(1)}px`);
      s.el.classList.toggle('empty', !slot);
      s.el.classList.toggle('cur', !!slot && this.page * PER_PAGE + k === L.current);
      s.el.classList.remove('hot');
      s.ic.textContent = slot ? slot.def.icon : '';
      s.nm.textContent = slot ? slot.def.name : '';
    }
    this.midText();
  }

  private midText(): void {
    const L = this.w.loadout;
    if (!L) return;
    const idx = this.hot >= 0 ? this.page * PER_PAGE + this.hot : L.current;
    const d = L.slots[idx]?.def;
    this.midName.textContent = d ? `${d.icon} ${d.name}` : '';
    this.midBlurb.textContent = d?.blurb ?? '';
    const pages = Math.ceil(L.slots.length / PER_PAGE);
    this.midPage.textContent = pages > 1 ? `PAGE ${this.page + 1}/${pages} · [ ] / LB RB` : this.source === 'touch' ? 'SLIDE · LIFT TO EQUIP' : 'POINT · RELEASE TO EQUIP';
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.el.remove();
    this.unslow();
  }
}
