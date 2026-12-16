import type { GameContext } from '../../game/contracts';
import type { FeedSubject } from '../../camera/pip/Operator';
import type { PipRect } from '../../camera/pip/PipRenderer';
import { FEEDS } from './config';
import type { Corner, LiveFeeds } from './LiveFeeds';
import './livefeeds.css';

/**
 * T2-N02 · The feed's DOM: the inset's hit box + broadcast furniture (LIVE bug, headline, distance tag, timecode,
 * SIGNAL WEAK, a device hint), the BREAKING takeover (WE INTERRUPT THIS PROGRAMME slate, lower third, ticker), the
 * cut flash and the wall's quadrant labels. The picture itself is WebGL (PipRenderer). DOM writes only on change.
 * Gestures on the inset: click / tap = take · hold 0.5 s = swap · mouse drag = move to a corner · swipe = dismiss ·
 * right-click = dismiss.
 */
export class FeedView {
  private root: HTMLDivElement | null = null;
  private inset: HTMLDivElement | null = null;
  private titleEl: HTMLElement | null = null;
  private tagEl: HTMLElement | null = null;
  private tcEl: HTMLElement | null = null;
  private hintEl: HTMLElement | null = null;
  private weakEl: HTMLElement | null = null;
  private brk: HTMLDivElement | null = null;
  private flashEl: HTMLDivElement | null = null;
  private wallEls: HTMLDivElement[] = [];
  private cleanup: (() => void)[] = [];
  private shown = false;
  private hidden = true;
  private lx = -1e9;
  private ly = 0;
  private lw = 0;
  private lh = 0;
  private lbig = false;
  private lop = 20;
  private readonly wx = [-1, -1, -1, -1];
  private readonly wy = [-1, -1, -1, -1];
  private lastTc = -1;
  private lastLabel = '';
  private lastHint = '';
  private lastWeak = false;
  private hintT = 0;
  // gesture state
  private ptr = -1;
  private ptrType = '';
  private x0 = 0;
  private y0 = 0;
  private dx = 0;
  private dy = 0;
  private downT = 0;
  private moved = false;
  private longDone = false;
  private clock = 0;

  constructor(private readonly ctx: GameContext, private readonly feeds: LiveFeeds) {}

  init(): void {
    const root = document.createElement('div');
    root.className = 'lf-root';
    root.innerHTML =
      '<div class="lf-inset"><div class="lf-bug"><i></i>LIVE</div><div class="lf-tc">00:00</div>' +
      '<div class="lf-weak">SIGNAL WEAK</div><div class="lf-you">YOU</div>' +
      '<div class="lf-low"><b class="lf-title"></b><span class="lf-tag"></span></div><div class="lf-hint"></div></div>' +
      '<div class="lf-break"><div class="lf-slate">WE INTERRUPT THIS PROGRAMME</div>' +
      '<div class="lf-third"><div class="lf-bk"><i></i>BREAKING</div><div class="lf-hl"></div></div>' +
      '<div class="lf-ticker"><span></span></div></div>' +
      '<div class="lf-flash"></div>';
    for (let i = 0; i < 4; i++) {
      const w = document.createElement('div');
      w.className = 'lf-wl';
      root.appendChild(w);
      this.wallEls.push(w);
    }
    document.body.appendChild(root);
    this.root = root;
    this.inset = root.querySelector('.lf-inset');
    this.titleEl = root.querySelector('.lf-title');
    this.tagEl = root.querySelector('.lf-tag');
    this.tcEl = root.querySelector('.lf-tc');
    this.hintEl = root.querySelector('.lf-hint');
    this.weakEl = root.querySelector('.lf-weak');
    this.brk = root.querySelector('.lf-break');
    this.flashEl = root.querySelector('.lf-flash');
    const el = this.inset!;
    const down = (e: PointerEvent) => {
      if (e.button === 2) return;
      e.preventDefault();
      e.stopPropagation();
      this.ptr = e.pointerId;
      this.ptrType = e.pointerType;
      this.x0 = e.clientX;
      this.y0 = e.clientY;
      this.dx = this.dy = 0;
      this.downT = this.clock;
      this.moved = false;
      this.longDone = false;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== this.ptr) return;
      this.dx = e.clientX - this.x0;
      this.dy = e.clientY - this.y0;
      if (!this.moved && this.dx * this.dx + this.dy * this.dy > 14 * 14) this.moved = true;
      if (this.moved && this.ptrType === 'mouse') el.classList.add('drag');
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== this.ptr) return;
      e.stopPropagation();
      this.ptr = -1;
      el.classList.remove('drag');
      if (this.longDone) return;
      if (this.moved) {
        if (this.ptrType === 'mouse') {
          // drop on the nearest corner
          const c: Corner = `${e.clientY < window.innerHeight / 2 ? 't' : 'b'}${e.clientX < window.innerWidth / 2 ? 'l' : 'r'}` as Corner;
          this.feeds.setting('corner', c);
        } else if (Math.abs(this.dx) > 40 || Math.abs(this.dy) > 40) this.feeds.toast(this.feeds.dismiss());
        this.dx = this.dy = 0;
        return;
      }
      this.feeds.toast(this.feeds.take());
    };
    const cancel = (e: PointerEvent) => {
      if (e.pointerId !== this.ptr) return;
      this.ptr = -1;
      this.dx = this.dy = 0;
      el.classList.remove('drag');
    };
    const ctxMenu = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      this.feeds.toast(this.feeds.dismiss());
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', cancel);
    el.addEventListener('contextmenu', ctxMenu);
    this.cleanup.push(() => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', cancel);
      el.removeEventListener('contextmenu', ctxMenu);
    });
  }

  update(dt: number): void {
    this.clock += dt;
    // long-press = swap
    if (this.ptr >= 0 && !this.moved && !this.longDone && this.clock - this.downT >= FEEDS.holdSwap) {
      this.longDone = true;
      this.feeds.toast(this.feeds.swap());
    }
    const s = this.feeds.current;
    if (!s || !this.shown) return;
    const t = Math.floor(this.clock - s.born);
    if (t !== this.lastTc && this.tcEl) {
      this.lastTc = t;
      this.tcEl.textContent = `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
    }
    if (s.label !== this.lastLabel && this.tagEl) {
      this.lastLabel = s.label;
      this.tagEl.textContent = s.label;
    }
    this.hintT -= dt;
    if (this.hintT <= 0) {
      this.hintT = 0.5;
      const dev = this.ctx.input.lastDevice;
      const h = this.feeds.swapped
        ? dev === 'gamepad' ? '🎮 DIRECTOR · swap back' : dev === 'touch' ? 'hold · swap back' : "hold ' · swap back"
        : dev === 'gamepad' ? '🎮 DIRECTOR take · hold swap' : dev === 'touch' ? 'tap take · hold swap · swipe away' : "' or click: take · hold: swap";
      if (h !== this.lastHint && this.hintEl) {
        this.lastHint = h;
        this.hintEl.textContent = h;
      }
      this.root?.classList.toggle('lf-swapped', this.feeds.swapped);
    }
  }

  showSubject(s: FeedSubject | null): void {
    this.shown = !!s;
    this.root?.classList.toggle('lf-on', !!s);
    if (!s) return;
    if (this.titleEl) this.titleEl.textContent = s.title;
    this.lastLabel = '';
    this.lastTc = -1;
    this.hintT = 0;
  }

  /** Rect of the inset this frame (null = hidden), BREAKING amount, slide amount. */
  layoutInset(r: PipRect | null, bk: number, slide: number, weak: boolean): void {
    const el = this.inset;
    if (!el) return;
    if (!r || this.feeds.taking) {
      if (!this.hidden) {
        this.hidden = true;
        this.lx = -1e9;
        el.style.visibility = 'hidden';
      }
      return;
    }
    const drag = this.ptr >= 0 && this.moved && this.ptrType === 'mouse';
    const x = Math.round(r.x + (drag ? this.dx : 0));
    const y = Math.round(r.y + (drag ? this.dy : 0));
    const w = Math.round(r.w);
    const h = Math.round(r.h);
    const big = bk > 0.02;
    const op = slide < 1 ? Math.round(Math.max(0, slide * 1.5 - 0.2) * 20) : 20;
    if (this.hidden || x !== this.lx || y !== this.ly || w !== this.lw || h !== this.lh || big !== this.lbig || op !== this.lop) {
      this.hidden = false;
      this.lx = x;
      this.ly = y;
      this.lw = w;
      this.lh = h;
      this.lbig = big;
      this.lop = op;
      el.style.visibility = 'visible';
      el.style.transform = `translate(${x}px, ${y}px)`;
      el.style.width = `${w}px`;
      el.style.height = `${h}px`;
      el.classList.toggle('lf-big', big);
      el.style.opacity = op < 20 ? String(op / 20) : '';
    }
    if (weak !== this.lastWeak) {
      this.lastWeak = weak;
      this.weakEl?.classList.toggle('on', weak);
    }
  }

  breaking(on: boolean, s?: FeedSubject, ticker?: string): void {
    const b = this.brk;
    if (!b) return;
    if (on && s) {
      const hl = b.querySelector('.lf-hl');
      if (hl) hl.textContent = `${titleCase(s.title)} · ${s.label}`;
      const tk = b.querySelector('.lf-ticker span');
      if (tk) tk.textContent = `${ticker ? `${ticker} · ` : ''}LIVE COVERAGE CONTINUES · STAY CLEAR OF THE AREA · ${s.title} · ${s.label} · `;
      b.classList.remove('on');
      void b.offsetWidth; // restart the CSS animations
      b.classList.add('on');
    } else b.classList.remove('on');
  }

  flash(): void {
    const f = this.flashEl;
    if (!f) return;
    f.classList.remove('on');
    void f.offsetWidth;
    f.classList.add('on');
  }

  wall(on: boolean): void {
    this.root?.classList.toggle('lf-wall', on);
    if (!on) for (const w of this.wallEls) w.style.display = 'none';
  }

  layoutWall(sw: number, sh: number, n: number): void {
    const phone = n === 1;
    const hw = sw / 2;
    const hh = phone ? sh : sh / 2;
    for (let i = 0; i < 4; i++) {
      const w = this.wallEls[i];
      const show = i <= n;
      const want = show ? 'block' : 'none';
      if (w.style.display !== want) w.style.display = want;
      if (!show) continue;
      const x = Math.round((i % 2) * hw + 10);
      const y = Math.round(Math.floor(i / 2) * (phone ? sh : hh) + (i < 2 ? 58 : 10));
      if (x !== this.wx[i] || y !== this.wy[i]) {
        this.wx[i] = x;
        this.wy[i] = y;
        w.style.transform = `translate(${x}px, ${y}px)`;
      }
      if (i === 0 && w.textContent !== '● YOU · MAIN') w.textContent = '● YOU · MAIN';
    }
  }

  wallLabels(subjects: readonly FeedSubject[], n: number): void {
    for (let i = 0; i < n; i++) {
      const w = this.wallEls[i + 1];
      const s = subjects[i];
      const t = `● ${s.title} · ${s.label}`;
      if (w && w.textContent !== t) w.textContent = t;
    }
  }

  dispose(): void {
    for (const c of this.cleanup) c();
    this.cleanup = [];
    this.root?.remove();
    this.root = null;
  }
}

function titleCase(s: string): string {
  return s.charAt(0) + s.slice(1).toLowerCase();
}
