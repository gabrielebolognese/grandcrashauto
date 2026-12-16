import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { Metro, Skyline, TowerCell } from './gen';

/**
 * B27-b · main-thread side of the neon metropolis cell worker (cellWorker.ts). Cell batches (≤ 2 in flight) come back
 * as TowerCells (the caller re-attaches its Metro), skyline summaries one at a time. `ok` turns false when module
 * workers are unavailable or the worker fails / stops answering: NeonCity then generates on the main thread (sliced)
 * as before; the request callbacks get null so the caller falls back for that batch. The worker closes after 45 s idle.
 */
export class CellClient {
  ok = true;
  private w: Worker | null = null;
  private seq = 1;
  private cellReq = new Map<number, { t: number; metro: Metro; done: (cells: (TowerCell | null)[] | null) => void }>();
  private skyReq = new Map<number, { t: number; done: (sky: Skyline | null) => void }>();
  private idle = 0;
  private timeouts = 0;
  readonly stats = { cells: 0, batches: 0, skylines: 0, avgMs: 0, maxMs: 0, errors: 0 };

  get cellsInFlight(): number {
    return this.cellReq.size;
  }

  get skyInFlight(): number {
    return this.skyReq.size;
  }

  private ensure(): Worker | null {
    if (this.w || !this.ok) return this.w;
    try {
      const w = new Worker(new URL('./cellWorker.ts', import.meta.url), { type: 'module', name: 'neoncity-cells' });
      w.onmessage = (e: MessageEvent) => this.handle(e.data);
      w.onerror = (e: ErrorEvent) => {
        reportError('[neoncity] cell worker failed: generating on the main thread from now on', e.message);
        this.fail();
      };
      const C = CONFIG as unknown as Record<string, unknown>;
      const config = JSON.parse(JSON.stringify({ world: C.world, terrain: C.terrain, highway: C.highway ?? null }));
      w.postMessage({ type: 'init', seed: CONFIG.game.seed, config });
      this.w = w;
    } catch (err) {
      reportError('[neoncity] no cell worker: generating on the main thread', err);
      this.ok = false;
      this.w = null;
    }
    return this.w;
  }

  /** Post a batch of cells ([cx, cz, …]); false = unavailable / busy (generate them yourself or retry later). */
  requestCells(m: Metro, cells: number[], done: (cells: (TowerCell | null)[] | null) => void): boolean {
    if (this.cellReq.size >= 2) return false;
    const w = this.ensure();
    if (!w) return false;
    const id = this.seq++;
    this.cellReq.set(id, { t: performance.now(), metro: m, done });
    this.idle = 0;
    try {
      w.postMessage({ type: 'cells', id, seed: CONFIG.game.seed, force: CONFIG.terrain.rings.force, k: m.k, i: m.i, j: m.j, cells });
    } catch (err) {
      this.cellReq.delete(id);
      reportError('[neoncity] cell request failed', err);
      this.fail();
      return false;
    }
    return true;
  }

  /** Post a skyline summary request; false = unavailable / one already in flight. */
  requestSkyline(m: Metro, perCell: number, done: (sky: Skyline | null) => void): boolean {
    if (this.skyReq.size >= 1) return false;
    const w = this.ensure();
    if (!w) return false;
    const id = this.seq++;
    this.skyReq.set(id, { t: performance.now(), done });
    this.idle = 0;
    try {
      w.postMessage({ type: 'skyline', id, seed: CONFIG.game.seed, force: CONFIG.terrain.rings.force, k: m.k, i: m.i, j: m.j, perCell });
    } catch (err) {
      this.skyReq.delete(id);
      reportError('[neoncity] skyline request failed', err);
      this.fail();
      return false;
    }
    return true;
  }

  private handle(m: { type: string; id: number; seed: number; metroKey: string; cells?: (TowerCell | null)[]; sky?: Skyline | null; error: string; ms: number }): void {
    if (!m) return;
    const okSeed = m.seed === CONFIG.game.seed;
    if (m.error && this.stats.errors++ < 3) reportError(`[neoncity] cell worker: ${m.error}`);
    const n = this.stats.batches + this.stats.skylines + 1;
    this.stats.avgMs += (m.ms - this.stats.avgMs) / n;
    if (m.ms > this.stats.maxMs) this.stats.maxMs = m.ms;
    if (m.type === 'cells') {
      const r = this.cellReq.get(m.id);
      if (!r) return;
      this.cellReq.delete(m.id);
      this.stats.batches++;
      if (!okSeed || m.metroKey !== r.metro.key || !m.cells) {
        r.done(null);
        return;
      }
      for (const c of m.cells) if (c) (c as { metro: Metro }).metro = r.metro;
      this.stats.cells += m.cells.length;
      r.done(m.cells);
      return;
    }
    if (m.type === 'skyline') {
      const r = this.skyReq.get(m.id);
      if (!r) return;
      this.skyReq.delete(m.id);
      this.stats.skylines++;
      r.done(okSeed && m.sky ? m.sky : null);
    }
  }

  /** Per frame (real dt): requests stuck > 15 s fail over to the caller; close the worker when idle. */
  update(realDt: number): void {
    if (!this.w) return;
    if (this.cellReq.size || this.skyReq.size) {
      const now = performance.now();
      for (const [id, r] of this.cellReq)
        if (now - r.t > 15000) {
          this.cellReq.delete(id);
          r.done(null);
          this.timeouts++;
        }
      for (const [id, r] of this.skyReq)
        if (now - r.t > 30000) {
          this.skyReq.delete(id);
          r.done(null);
          this.timeouts++;
        }
      if (this.timeouts >= 3) {
        reportError('[neoncity] cell worker stopped answering: generating on the main thread');
        this.fail();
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
    const c = [...this.cellReq.values()];
    const s = [...this.skyReq.values()];
    this.cellReq.clear();
    this.skyReq.clear();
    for (const r of c) r.done(null);
    for (const r of s) r.done(null);
  }

  dispose(): void {
    this.w?.terminate();
    this.w = null;
    this.cellReq.clear();
    this.skyReq.clear();
  }
}
