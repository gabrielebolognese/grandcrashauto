import './perf.css';
import type { GameContext } from '../../game/contracts';

/**
 * Z01 · `?perfhud` (or the `perf show` command): a tiny live perf graph for phones and recordings. Owner: T1.
 * One 160×44 canvas under the ☰ GOD button (never over a U01 slot; pointer-events none), redrawn at 4 Hz from
 * ctx.perf's frame ring: 1 px per frame (green < 17 ms, butter < 33 ms, red = hitch tick), guide lines at 16.7 and
 * 33.3 ms, and two lines of numbers (fps · p95 frame ms · JS ms / draw calls · triangles · quality).
 * No DOM churn: the canvas is the only element; text is drawn into it.
 */

const W = 160;
const H = 44;
const TEXT_H = 19;
const GRAPH_MS = 50;

export class PerfHud {
  readonly el: HTMLCanvasElement;
  private g: CanvasRenderingContext2D | null;
  private timer = 0;
  private shown = false;
  private readonly scratch = new Float32Array(W);
  private dpr = 1;

  constructor(private ctx: GameContext) {
    const c = document.createElement('canvas');
    c.className = 'perf-hud';
    c.setAttribute('aria-hidden', 'true');
    this.el = c;
    this.g = c.getContext('2d', { alpha: true });
    this.resize();
    (document.getElementById('ui-root') ?? document.body).append(c);
    c.hidden = true;
  }

  get visible(): boolean {
    return this.shown;
  }

  show(on: boolean): void {
    if (on === this.shown) return;
    this.shown = on;
    this.el.hidden = !on;
    if (on) {
      this.resize();
      this.draw();
      this.timer = window.setInterval(() => this.draw(), 250);
    } else {
      window.clearInterval(this.timer);
      this.timer = 0;
    }
  }

  dispose(): void {
    this.show(false);
    this.el.remove();
  }

  private resize(): void {
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    if (dpr === this.dpr && this.el.width === W * dpr) return;
    this.dpr = dpr;
    this.el.width = W * dpr;
    this.el.height = H * dpr;
  }

  private draw(): void {
    const g = this.g;
    if (!g) return;
    if ((window.devicePixelRatio || 1) !== this.dpr) this.resize();
    const p = this.ctx.perf;
    const d = this.dpr;
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, W, H);
    g.fillStyle = 'rgba(16, 20, 36, 0.72)';
    g.fillRect(0, 0, W, H);
    const n = Math.min(W, p.count);
    // graph: newest frame at the right edge
    const gh = H - TEXT_H - 2;
    const gy = H - 1;
    const y16 = gy - (16.7 / GRAPH_MS) * gh;
    const y33 = gy - (33.3 / GRAPH_MS) * gh;
    let sum = 0;
    let js = 0;
    for (let i = 0; i < n; i++) {
      const ms = p.last(p.frameMs, i);
      this.scratch[i] = ms;
      sum += ms;
      js += p.last(p.jsMs, i);
      const x = W - 1 - i;
      const hitch = ms > 33.4;
      const bh = hitch ? gh : Math.max(1, Math.min(gh, (ms / GRAPH_MS) * gh));
      g.fillStyle = hitch ? '#ff5d4d' : ms > 17.5 ? '#ffe39a' : '#9ee0c8';
      g.fillRect(x, gy - bh, 1, bh);
    }
    // Z02: hitch records → a coral tick above the bar of the slow interval (pushed one frame after the record)
    g.fillStyle = '#ff7a6b';
    for (let k = 0; k < 64; k++) {
      const f = p.hitchFrame(k);
      if (f < 0) break;
      const back = p.frameNo - (f + 1);
      if (back >= n) break;
      if (back < 0) continue;
      g.fillRect(W - 2 - back, gy - gh - 2, 3, 3);
    }
    g.fillStyle = 'rgba(255, 255, 255, 0.35)';
    g.fillRect(0, Math.round(y16), W, 1);
    g.fillStyle = 'rgba(255, 122, 107, 0.55)';
    g.fillRect(0, Math.round(y33), W, 1);
    // numbers
    g.font = '700 9px ui-monospace, Menlo, Consolas, monospace';
    g.textBaseline = 'top';
    g.fillStyle = '#fff4e0';
    if (!p.enabled) {
      g.fillText('perf off · "perf start"', 4, 3);
      return;
    }
    if (!n) {
      g.fillText('perf: waiting for frames', 4, 3);
      return;
    }
    const s = this.scratch.subarray(0, n);
    s.sort();
    const p95 = s[Math.min(n - 1, Math.ceil(0.95 * n) - 1)];
    const avg = sum / n;
    const fps = avg > 0 ? 1000 / avg : 0;
    const calls = p.last(p.calls);
    const tris = p.last(p.tris);
    g.fillText(`${fps.toFixed(0).padStart(3)} fps  p95 ${p95.toFixed(1)}  js ${(js / n).toFixed(1)}`, 4, 2);
    // Z02: for 4 s after a hitch the second line names it (the list: "perf hitches" / ?debug Perf section)
    if (p.lastHitchAt > 0 && performance.now() - p.lastHitchAt < 4000) {
      const hh = p.newestHitch();
      if (hh) {
        g.fillStyle = '#ff9d8f';
        g.fillText(`${Math.round(hh.ms)}ms ${hh.kind} ${hh.culprit}`.slice(0, 31), 4, 11);
        return;
      }
    }
    g.fillStyle = calls > 150 && this.ctx.quality.isMobile ? '#ffb1a6' : '#cfe6f0';
    const gov = this.ctx.quality.governor; // Z10: governor step + bound + the last knob moved, e.g. "Q−3g far"
    const q = gov.step < 0 ? ` Q${gov.step}${gov.bound[0]} ${gov.lastGroup}` : '';
    g.fillText(`${Math.round(calls)} dc  ${(tris / 1000).toFixed(0)}k tri  ${this.ctx.quality.level[0]}${q}`, 4, 11);
  }
}
