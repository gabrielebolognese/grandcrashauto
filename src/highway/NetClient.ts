import { CONFIG } from '../config';
import { reportError } from '../core/debugOverlay';
import { narrowsCellCompute, primeNarrowsCell, type NarrowsCrossing } from './net/narrows';

/**
 * R01-b · main-thread side of the road-network discovery worker (netWorker.ts): ≤ 2 Narrows cells in flight, each
 * result primed into narrows.ts (then the streamer's `known` queries see that cell's crossings). `ok` turns false when
 * module workers are unavailable or the worker fails: cells are then computed on the main thread, one per `fallbackGap`
 * seconds (a hitch on shore cells, but the crossings still appear). The worker closes after 45 s without work.
 */
export class NetClient {
  ok = true;
  private w: Worker | null = null;
  /** "i_j" → performance.now() when posted */
  private pending = new Map<string, number>();
  private idle = 0;
  private timeouts = 0;
  private fallbackT = 0;
  readonly stats = { cells: 0, avgMs: 0, maxMs: 0, errors: 0, restarts: 0, mainThread: 0 };

  constructor(private onCell: (i: number, j: number) => void) {}

  get inFlight(): number {
    return this.pending.size;
  }

  isPending(i: number, j: number): boolean {
    return this.pending.has(`${i}_${j}`);
  }

  private ensure(): Worker | null {
    if (this.w || !this.ok) return this.w;
    try {
      const w = new Worker(new URL('./netWorker.ts', import.meta.url), { type: 'module', name: 'roads-net' });
      w.onmessage = (e: MessageEvent) => this.handle(e.data);
      w.onerror = (e: ErrorEvent) => {
        reportError('[highways] network worker failed: Narrows on the main thread from now on', e.message);
        this.fail();
      };
      // the same config snapshot the terrain workers get (seed + world / terrain / highway sections)
      const C = CONFIG as unknown as Record<string, unknown>;
      const config = JSON.parse(JSON.stringify({ world: C.world, terrain: C.terrain, highway: C.highway ?? null }));
      w.postMessage({ type: 'init', seed: CONFIG.game.seed, config });
      this.w = w;
      this.stats.restarts++;
    } catch (err) {
      reportError('[highways] no network worker: Narrows on the main thread', err);
      this.ok = false;
      this.w = null;
    }
    return this.w;
  }

  /** Ask for a Narrows cell; false when busy (2 in flight / main-thread fallback cooling down). */
  request(i: number, j: number): boolean {
    if (!this.ok) {
      // no worker: compute here, rarely
      if (this.fallbackT > 0) return false;
      this.fallbackT = 0.6;
      try {
        narrowsCellCompute(i, j);
        this.stats.mainThread++;
      } catch (err) {
        if (this.stats.errors++ < 3) reportError(`[highways] Narrows cell ${i}_${j} failed`, err);
        primeNarrowsCell(i, j, [], CONFIG.game.seed);
      }
      this.onCell(i, j);
      return true;
    }
    if (this.pending.size >= 2) return false;
    const w = this.ensure();
    if (!w) return false;
    const k = `${i}_${j}`;
    if (this.pending.has(k)) return true;
    this.pending.set(k, performance.now());
    this.idle = 0;
    try {
      w.postMessage({ type: 'narrows', i, j, seed: CONFIG.game.seed });
    } catch (err) {
      reportError('[highways] network worker request failed', err);
      this.fail();
      return false;
    }
    return true;
  }

  private handle(m: { type?: string; i: number; j: number; seed: number; list: NarrowsCrossing[]; error?: string; ms: number }): void {
    if (!m || m.type !== 'narrows') return;
    this.pending.delete(`${m.i}_${m.j}`);
    if (m.seed !== CONFIG.game.seed) return; // another world meanwhile: the streamer asks again
    let list = m.list;
    if (m.error) {
      if (this.stats.errors++ < 3) reportError(`[highways] Narrows cell ${m.i}_${m.j} failed in the worker`, m.error);
      list = [];
    }
    primeNarrowsCell(m.i, m.j, Array.isArray(list) ? list : [], m.seed);
    const n = ++this.stats.cells;
    this.stats.avgMs += (m.ms - this.stats.avgMs) / n;
    if (m.ms > this.stats.maxMs) this.stats.maxMs = m.ms;
    this.onCell(m.i, m.j);
  }

  /** Per frame (real dt): drop requests stuck > 12 s (the streamer asks again), close the worker when idle. */
  update(realDt: number): void {
    if (this.fallbackT > 0) this.fallbackT -= realDt;
    if (!this.w) return;
    if (this.pending.size) {
      const now = performance.now();
      for (const [k, t] of this.pending)
        if (now - t > 12000) {
          this.pending.delete(k);
          if (++this.timeouts >= 3) {
            reportError('[highways] network worker stopped answering: Narrows on the main thread');
            this.fail();
            return;
          }
        }
      return;
    }
    this.idle += realDt;
    if (this.idle > 45) {
      this.w.terminate();
      this.w = null;
      this.idle = 0;
    }
  }

  private fail(): void {
    this.ok = false;
    this.w?.terminate();
    this.w = null;
    this.pending.clear();
  }

  dispose(): void {
    this.w?.terminate();
    this.w = null;
    this.pending.clear();
  }
}
