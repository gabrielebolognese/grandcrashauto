import { CONFIG } from '../config';
import { h, setVisible } from './dom';
import { icon } from './icons';

/**
 * Reset flash (spec §10): ~150 ms fade in → run the callbacks exactly once at full cover → hold → ~250 ms fade out.
 * Overlapping calls share the same cover. Timers (not transitionend) so it can't get stuck in a hidden tab.
 * Z02-b: the hold is adaptive: the cover stays up until the swapped scene renders smoothly (CONFIG.ui.fadeSettleFrames
 * frames in a row faster than max(fadeSettleMs, 1.8 × the fastest frame of the fade-in)), at least fadeHoldMinMs and
 * at most fadeHoldMaxMs, so arrival streaming (terrain, highways, structures) happens under cover, not on screen.
 */
export class Fader {
  readonly el: HTMLDivElement;
  private queue: (() => void)[] = [];
  private phase: 'idle' | 'in' | 'out' = 'idle';
  private timer = 0;
  private holding = false;
  /** Z02-b: when the fade-in is (all but) opaque (performance.now ms). */
  private fullAt = 0;
  private raf = 0;
  private lastT = 0;
  private holdStart = 0;
  private smooth = 0;
  /** Fastest frame interval seen during the fade-in (the device's normal pace). */
  private baseMs = 1e9;

  /** Z02: the screen is (being) covered: fading in, or holding at full cover before the reveal. */
  get covered(): boolean {
    return this.phase === 'in' || this.holding;
  }

  /** Z02-b: the screen is fully covered right now (the fade-in is opaque, or holding): a stall now is invisible. */
  get full(): boolean {
    return this.holding || (this.phase === 'in' && performance.now() >= this.fullAt);
  }

  constructor() {
    this.el = h('div', { class: 'fader', 'aria-hidden': 'true' }, h('div', { class: 'fader-burst' }));
  }

  fade(cb: () => void): void {
    this.queue.push(cb);
    if (this.phase === 'in') return;
    this.phase = 'in';
    window.clearTimeout(this.timer);
    const ms = CONFIG.ui.fadeInMs;
    this.el.style.transition = `opacity ${ms}ms ease-out`;
    this.el.classList.add('on');
    this.fullAt = performance.now() + ms * 0.8; // ease-out: ~97 % opaque by then
    this.baseMs = 1e9;
    this.lastT = 0;
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
    this.timer = window.setTimeout(() => this.atFull(), ms + 16);
  }

  private atFull(): void {
    const q = this.queue;
    this.queue = [];
    for (const f of q) {
      try {
        f();
      } catch (err) {
        console.error('[ui] fade callback threw', err);
      }
    }
    this.phase = 'out';
    this.holding = true;
    this.holdStart = performance.now();
    this.smooth = 0;
    // Hold so the swapped scene renders (and settles) before we reveal it; the timer is the hidden-tab fallback.
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.reveal(), CONFIG.ui.fadeHoldMaxMs + 100);
  }

  /** rAF while fading in (the normal frame pace) and while holding (has the new scene settled?). */
  private readonly tick = (t: number): void => {
    this.raf = 0;
    const dt = this.lastT > 0 ? t - this.lastT : 0;
    this.lastT = t;
    if (this.phase === 'in') {
      if (dt > 0 && dt < this.baseMs) this.baseMs = dt;
      this.raf = requestAnimationFrame(this.tick);
      return;
    }
    if (!this.holding) return;
    const u = CONFIG.ui;
    const settle = Math.max(u.fadeSettleMs, Math.min(this.baseMs, 100) * 1.8);
    this.smooth = dt > 0 && dt < settle ? this.smooth + 1 : 0;
    const held = performance.now() - this.holdStart;
    if ((held >= u.fadeHoldMinMs && this.smooth >= u.fadeSettleFrames) || held >= u.fadeHoldMaxMs) {
      this.reveal();
      return;
    }
    this.raf = requestAnimationFrame(this.tick);
  };

  private reveal(): void {
    if (!this.holding) return;
    this.holding = false;
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    window.clearTimeout(this.timer);
    const ms = CONFIG.ui.fadeOutMs;
    this.el.style.transition = `opacity ${ms}ms ease-in`;
    this.el.classList.remove('on');
    this.timer = window.setTimeout(() => {
      if (this.phase === 'out') this.phase = 'idle';
    }, ms);
  }
}

/** "Rotate your phone" overlay for portrait on touch devices. Blocks input; a tap tries fullscreen + landscape lock. */
export class RotateOverlay {
  readonly el: HTMLDivElement;
  shown = false;

  constructor(onTap: () => void) {
    this.el = h(
      'div',
      { class: 'rotate-overlay', 'aria-hidden': 'true', role: 'alert' },
      h('div', { class: 'ro-phone' }, h('div', { class: 'ro-screen' }, icon('wheel'))),
      h('div', { class: 'ro-title', text: 'Rotate your phone' }),
      h('div', { class: 'ro-sub', text: `${CONFIG.game.title} plays in landscape` }),
    );
    this.el.addEventListener('pointerup', (e) => {
      e.preventDefault();
      onTap();
    });
  }

  set(on: boolean): void {
    if (on === this.shown) return;
    this.shown = on;
    setVisible(this.el, on);
  }
}

/** Friendly fatal error (WebGL/physics failed). Reuses #fatal from index.html, restyled. */
export function showFatal(message: string): void {
  const boot = document.getElementById('boot');
  if (boot) boot.style.display = 'none';
  const el = document.getElementById('fatal');
  if (!el) return;
  el.classList.add('fatal-styled');
  const p = el.querySelector('p');
  if (p) p.textContent = message;
  if (!el.querySelector('.fatal-reload')) {
    const b = h('button', { class: 'btn btn-primary fatal-reload', type: 'button' }, icon('reset'), h('span', { class: 'btn-label', text: 'Reload' }));
    b.addEventListener('click', () => location.reload());
    el.append(b);
  }
  el.style.display = 'flex';
}
