import type { GameContext } from '../../game/contracts';
import type { Rewinder } from '../../replay/rewind/Rewinder';
import './rewind.css';

/**
 * T2-N05 · Rewind HUD (DOM): a VHS time code at the top centre while rewinding (◀◀ REWIND, −03.4 s, ×2.0, a tape
 * bar of what's stored, "⏸ EDGE OF TIME" at the oldest moment), a "▶ PLAY · new timeline" card on the branch.
 * DOM writes only when a string changes.
 */
export class RewindView {
  private root: HTMLDivElement | null = null;
  private time: HTMLElement | null = null;
  private speed: HTMLElement | null = null;
  private bar: HTMLElement | null = null;
  private edgeEl: HTMLElement | null = null;
  private play: HTMLDivElement | null = null;
  private shown = false;
  private sTime = '';
  private sSpeed = '';
  private sBar = '';
  private edgeT = 0;
  private playT = 0;
  private textT = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const host = document.getElementById('ui-root') ?? document.body;
    const r = document.createElement('div');
    r.className = 'feat-rw';
    r.innerHTML =
      '<div class="rw-top"><span class="rw-rec">◀◀ REWIND</span><span class="rw-speed"></span></div>' +
      '<div class="rw-time">−00.0 s</div>' +
      '<div class="rw-bar"><i></i></div>' +
      '<div class="rw-edge">⏸ EDGE OF TIME</div>';
    host.appendChild(r);
    this.root = r;
    this.time = r.querySelector('.rw-time');
    this.speed = r.querySelector('.rw-speed');
    this.bar = r.querySelector('.rw-bar i');
    this.edgeEl = r.querySelector('.rw-edge');
    const p = document.createElement('div');
    p.className = 'feat-rw-play';
    p.innerHTML = '<b>▶ PLAY</b><span></span>';
    host.appendChild(p);
    this.play = p;
  }

  started(): void {
    this.playT = 0;
    this.play?.classList.remove('on');
  }

  edge(): void {
    this.edgeT = 1.2;
    this.ctx.events.emit('vibrate', { pattern: 30 });
  }

  branched(back: number): void {
    const p = this.play;
    if (!p) return;
    const s = p.querySelector('span');
    if (s) s.textContent = `new timeline · −${back.toFixed(1)} s`;
    p.classList.remove('on');
    void p.offsetWidth; // restart the animation
    p.classList.add('on');
    this.playT = 1.6;
  }

  update(rdt: number, rw: Rewinder): void {
    const r = this.root;
    if (!r) return;
    const on = rw.holding;
    if (on !== this.shown) {
      this.shown = on;
      r.classList.toggle('on', on);
    }
    if (this.playT > 0) {
      this.playT -= rdt;
      if (this.playT <= 0) this.play?.classList.remove('on');
    }
    if (!on) return;
    this.textT -= rdt;
    if (this.textT > 0 && !rw.atEdge && this.edgeT <= 0) return;
    this.textT = 0.05; // 20 Hz text (no per-frame strings)
    const back = rw.back;
    const t = `−${back < 10 ? '0' : ''}${back.toFixed(1)} s`;
    if (t !== this.sTime && this.time) this.time.textContent = this.sTime = t;
    const sp = rw.speed;
    const ss = Math.abs(sp) < 0.02 ? '❚❚' : sp < 0 ? `▶ ×${(-sp).toFixed(1)}` : `×${sp.toFixed(1)}`;
    if (ss !== this.sSpeed && this.speed) this.speed.textContent = this.sSpeed = ss;
    const stored = Math.max(0.01, rw.stored);
    const b = `${Math.round((1 - Math.min(1, back / stored)) * 100)}%`;
    if (b !== this.sBar && this.bar) this.bar.style.width = this.sBar = b;
    if (this.edgeT > 0 || rw.atEdge) {
      this.edgeT -= rdt;
      this.edgeEl?.classList.add('on');
    } else this.edgeEl?.classList.remove('on');
  }

  dispose(): void {
    this.root?.remove();
    this.play?.remove();
    this.root = null;
    this.play = null;
  }
}
