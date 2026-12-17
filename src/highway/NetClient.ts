import { CONFIG } from '../config';
import { reportError } from '../core/debugOverlay';
import { narrowsCellCompute, primeNarrowsCell, type NarrowsCrossing } from './net/narrows';
import { primeSiteGateCell, siteGateCellCompute } from './net/siteGates';
import { causewayCellCompute, primeCausewayCell, type Causeway } from './net/causeways';
import { passCellCompute, primePassCell, type Pass } from './net/pass';
import type { SpurGate } from './net/spurs';
import { airportSiteAtCell, primeAirportCell, type AirportSite } from '../features/airports/gen';
import { peekRoute, storeRoute, type EdgeRoute } from './net/route';

/**
 * What the network worker computes per cell: W01 narrows crossings (R01-b), structure-site spur gates (R01-c) or (Z02)
 * an S02 airport lattice cell (9 km): country junctions keep off airport pads, and placing a cell costs 3–15 ms, so the
 * streamer has the worker place the cells around it before its jobs need them.
 */
export type NetCellKind = 'narrows' | 'sites' | 'airport' | 'causeways' | 'passes';

/**
 * R01-b · main-thread side of the road-network discovery worker (netWorker.ts): ≤ 2 cells in flight (Narrows cells
 * and, R01-c, site gate cells share the budget), each result primed into narrows.ts / siteGates.ts (then the
 * streamer's `known` queries see that cell). `ok` turns false when module workers are unavailable or the worker fails:
 * cells are then computed on the main thread, one per `fallbackGap` seconds (a hitch on shore cells, but the
 * crossings and spurs still appear). The worker closes after 45 s without work.
 */
export class NetClient {
  ok = true;
  private w: Worker | null = null;
  /** "<kind>:i_j" → performance.now() when posted */
  private pending = new Map<string, number>();
  /** Z02: airport cells in flight (their own budget of 2, beside narrows + sites) */
  private airportsInFlight = 0;
  private idle = 0;
  private timeouts = 0;
  /** T1 hook (HEALTH-446): last worker reply (ms): a queued request only times out while the worker is SILENT. */
  private lastReply = 0;
  private fallbackT = 0;
  readonly stats = { cells: 0, sites: 0, airports: 0, avgMs: 0, maxMs: 0, errors: 0, restarts: 0, mainThread: 0, routes: 0, routeReqs: 0, routeMaxMs: 0 };
  /** ASK-T1-mxrc7rbt: 'routes' requests in flight (id → performance.now() when posted) */
  private routeReqs = new Map<number, number>();
  private routeId = 0;

  constructor(private onCell: (kind: NetCellKind, i: number, j: number) => void) {}

  /** Narrows + site cells in flight (airport cells have their own budget). */
  get inFlight(): number {
    return this.pending.size - this.airportsInFlight;
  }

  isPending(kind: NetCellKind, i: number, j: number): boolean {
    return this.pending.has(`${kind}:${i}_${j}`);
  }

  private ensure(): Worker | null {
    if (this.w || !this.ok) return this.w;
    try {
      const w = new Worker(new URL('./netWorker.ts', import.meta.url), { type: 'module', name: 'roads-net' });
      w.onmessage = (e: MessageEvent) => this.handle(e.data);
      w.onerror = (e: ErrorEvent) => {
        reportError('[highways] network worker failed: Narrows / site gates on the main thread from now on', e.message);
        this.fail();
      };
      // the same config snapshot the terrain workers get (seed + world / terrain / highway sections)
      const C = CONFIG as unknown as Record<string, unknown>;
      const config = JSON.parse(JSON.stringify({ world: C.world, terrain: C.terrain, highway: C.highway ?? null }));
      w.postMessage({ type: 'init', seed: CONFIG.game.seed, config });
      this.w = w;
      this.stats.restarts++;
    } catch (err) {
      reportError('[highways] no network worker: Narrows / site gates on the main thread', err);
      this.ok = false;
      this.w = null;
    }
    return this.w;
  }

  /** Ask for a cell; false when busy (2 in flight / main-thread fallback cooling down). */
  request(kind: NetCellKind, i: number, j: number): boolean {
    if (!this.ok) {
      // no worker: compute here, rarely
      if (this.fallbackT > 0) return false;
      this.fallbackT = 0.6;
      try {
        if (kind === 'narrows') narrowsCellCompute(i, j);
        else if (kind === 'sites') siteGateCellCompute(i, j);
        else if (kind === 'causeways') causewayCellCompute(i, j);
        else if (kind === 'passes') passCellCompute(i, j);
        else airportSiteAtCell(i, j);
        this.stats.mainThread++;
      } catch (err) {
        if (this.stats.errors++ < 3) reportError(`[highways] ${kind} cell ${i}_${j} failed`, err);
        if (kind === 'narrows') primeNarrowsCell(i, j, [], CONFIG.game.seed);
        else if (kind === 'sites') primeSiteGateCell(i, j, [], CONFIG.game.seed);
        else if (kind === 'causeways') primeCausewayCell(i, j, null, CONFIG.game.seed);
        else if (kind === 'passes') primePassCell(i, j, [], CONFIG.game.seed);
        else primeAirportCell(i, j, null, CONFIG.game.seed);
      }
      this.onCell(kind, i, j);
      return true;
    }
    const air = kind === 'airport';
    if (air ? this.airportsInFlight >= 2 : this.pending.size - this.airportsInFlight >= 2) return false;
    const k = `${kind}:${i}_${j}`;
    if (this.pending.has(k)) return true;
    const w = this.ensure();
    if (!w) return false;
    this.pending.set(k, performance.now());
    if (air) this.airportsInFlight++;
    this.idle = 0;
    try {
      w.postMessage({ type: kind, i, j, seed: CONFIG.game.seed });
    } catch (err) {
      reportError('[highways] network worker request failed', err);
      this.fail();
      return false;
    }
    return true;
  }

  /**
   * ASK-T1-mxrc7rbt (Z09-o): route every highway + country edge that can meet the ABSOLUTE rect in the worker; each
   * route lands in route.ts's cache as it arrives (the main thread's corridor / road queries then find it there).
   * Returns the request id (`routesPending(id)`), or 0 when there is no worker.
   */
  requestRoutes(minX: number, minZ: number, maxX: number, maxZ: number): number {
    if (!this.ok) return 0;
    const w = this.ensure();
    if (!w) return 0;
    const id = ++this.routeId;
    this.routeReqs.set(id, performance.now());
    this.idle = 0;
    try {
      w.postMessage({ type: 'routes', id, rect: [minX, minZ, maxX, maxZ], seed: CONFIG.game.seed });
    } catch (err) {
      reportError('[highways] network worker route request failed', err);
      this.fail();
      return 0;
    }
    this.stats.routeReqs++;
    return id;
  }

  routesPending(id: number): boolean {
    return this.routeReqs.has(id);
  }

  private handleRoute(m: { type: string; id: number; key?: string; route?: EdgeRoute | null; seed: number; ms?: number }): void {
    this.lastReply = performance.now();
    this.timeouts = 0;
    if (m.type === 'routesDone') {
      const t = this.routeReqs.get(m.id);
      if (t !== undefined && performance.now() - t > this.stats.routeMaxMs) this.stats.routeMaxMs = performance.now() - t;
      this.routeReqs.delete(m.id);
      return;
    }
    if (m.seed !== CONFIG.game.seed || !m.key) return;
    // (the main thread may have routed it meanwhile: keep its copy, the streamer may hold it)
    if (peekRoute(m.key) !== undefined) return;
    storeRoute(m.key, m.route ?? null);
    this.stats.routes++;
  }

  private handle(m: { type?: string; i: number; j: number; seed: number; list: unknown; error?: string; ms: number }): void {
    if (m && (m.type === 'route' || m.type === 'routesDone')) {
      this.handleRoute(m as unknown as { type: string; id: number; key?: string; route?: EdgeRoute | null; seed: number });
      return;
    }
    if (!m || (m.type !== 'narrows' && m.type !== 'sites' && m.type !== 'airport' && m.type !== 'causeways' && m.type !== 'passes')) return;
    const kind: NetCellKind = m.type;
    this.lastReply = performance.now();
    this.timeouts = 0; // T1 hook (HEALTH-726): answering again = not stuck
    if (this.pending.delete(`${kind}:${m.i}_${m.j}`) && kind === 'airport') this.airportsInFlight--;
    if (m.seed !== CONFIG.game.seed) return; // another world meanwhile: the streamer asks again
    if (kind === 'airport') {
      // (an error: placed on the main thread when a job needs it, as before)
      if (m.error) {
        if (this.stats.errors++ < 3) reportError(`[highways] airport cell ${m.i}_${m.j} failed in the worker`, m.error);
      } else primeAirportCell(m.i, m.j, (m.list as AirportSite | null) ?? null, m.seed);
      this.stats.airports++;
      return; // the waiting jobs poll airportCellKnown: no re-plan needed
    }
    if (kind === 'causeways') {
      // ASK-T3 (O02): one island cell → its causeway or null (an error: no causeway there this session)
      if (m.error && this.stats.errors++ < 3) reportError(`[highways] causeway cell ${m.i}_${m.j} failed in the worker`, m.error);
      primeCausewayCell(m.i, m.j, m.error ? null : ((m.list as Causeway | null) ?? null), m.seed);
      this.onCell(kind, m.i, m.j);
      return;
    }
    let list = m.list;
    if (m.error) {
      if (this.stats.errors++ < 3) reportError(`[highways] ${kind} cell ${m.i}_${m.j} failed in the worker`, m.error);
      list = [];
    }
    const arr = Array.isArray(list) ? list : [];
    if (kind === 'narrows') primeNarrowsCell(m.i, m.j, arr as NarrowsCrossing[], m.seed);
    else if (kind === 'passes') primePassCell(m.i, m.j, arr as Pass[], m.seed); // T5-N09
    else {
      primeSiteGateCell(m.i, m.j, arr as SpurGate[], m.seed);
      this.stats.sites += arr.length;
    }
    const n = ++this.stats.cells;
    this.stats.avgMs += (m.ms - this.stats.avgMs) / n;
    if (m.ms > this.stats.maxMs) this.stats.maxMs = m.ms;
    this.onCell(kind, m.i, m.j);
  }

  /** Per frame (real dt): drop requests stuck > 12 s (the streamer asks again), close the worker when idle. */
  update(realDt: number): void {
    if (this.fallbackT > 0) this.fallbackT -= realDt;
    if (!this.w) return;
    if (this.routeReqs.size) {
      // ASK-T1-mxrc7rbt: a route request outlives a busy worker for 20 s at most (the streamer routes it itself then)
      const now = performance.now();
      for (const [id, t] of this.routeReqs) if (now - Math.max(t, this.lastReply) > 20000) this.routeReqs.delete(id);
      this.idle = 0;
      if (!this.pending.size) return;
    }
    if (this.pending.size) {
      const now = performance.now();
      let expired = false;
      for (const [k, t] of this.pending)
        // T1 hook (HEALTH-446): a busy worker on a saturated CPU answers its queue slowly but steadily: not a hang
        if (now - Math.max(t, this.lastReply) > 12000) {
          this.pending.delete(k);
          if (k.startsWith('airport:')) this.airportsInFlight--;
          expired = true;
        }
      // T1 hook (HEALTH-726): one silent 12 s window = ONE timeout (it used to expire all 4 queued cells at once and
      // kill the worker on a starved CPU); a reply resets the count, so only ~36 s of total silence falls back
      if (expired && ++this.timeouts >= 3) {
        reportError('[highways] network worker stopped answering: Narrows / site gates on the main thread');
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
    this.pending.clear();
    this.routeReqs.clear();
    this.airportsInFlight = 0;
  }

  dispose(): void {
    this.w?.terminate();
    this.w = null;
    this.pending.clear();
    this.routeReqs.clear();
    this.airportsInFlight = 0;
  }
}
