import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { AirportModel } from '../../world/gen/airport';
import type { AirportGeo } from '../../world/render/airportGeo';
import { primeAirportCell, type AirportSite } from './gen';

/**
 * S02-b · main-thread side of the airport placement worker (placeWorker.ts). ≤ 2 cells in flight; each result is
 * primed into gen.ts's memo (the terrain pad hook and airportSiteById reuse it) and handed to `onSite`. `ok` turns
 * false when module workers are unavailable or the worker fails: AirportSystem then places on the main thread as
 * before. The worker closes after 45 s without work and comes back on the next request.
 * S02 perf: ≤ 1 airport BUILD in flight (site model + mesh arrays, `onBuilt`); a build that fails or takes > 20 s
 * comes back as null and AirportSystem builds that airport on the main thread (sliced).
 */
export class PlaceClient {
  ok = true;
  private w: Worker | null = null;
  /** "i_j" → performance.now() when posted. */
  private pending = new Map<string, number>();
  /** Site id → performance.now() when its build was posted. */
  private builds = new Map<string, number>();
  private idle = 0;
  private timeouts = 0;
  /** T1 hook (HEALTH-446): last worker reply (ms): a queued request only times out while the worker is SILENT. */
  private lastReply = 0;
  readonly stats = { placed: 0, avgMs: 0, maxMs: 0, errors: 0, restarts: 0, built: 0, buildAvgMs: 0, buildMaxMs: 0 };

  constructor(
    private onSite: (i: number, j: number, site: AirportSite | null) => void,
    private onBuilt?: (id: string, model: AirportModel | null, geo: AirportGeo | null) => void,
  ) {}

  get inFlight(): number {
    return this.pending.size;
  }

  get buildsInFlight(): number {
    return this.builds.size;
  }

  isPending(key: string): boolean {
    return this.pending.has(key);
  }

  isBuilding(id: string): boolean {
    return this.builds.has(id);
  }

  private ensure(): Worker | null {
    if (this.w || !this.ok) return this.w;
    try {
      const w = new Worker(new URL('./placeWorker.ts', import.meta.url), { type: 'module', name: 'airports-place' });
      w.onmessage = (e: MessageEvent) => this.handle(e.data);
      w.onerror = (e: ErrorEvent) => {
        reportError('[airports] placement worker failed: placing on the main thread from now on', e.message);
        this.fail();
      };
      // the same config snapshot the terrain workers get (seed + world / terrain / highway sections)
      const C = CONFIG as unknown as Record<string, unknown>;
      const config = JSON.parse(JSON.stringify({ world: C.world, terrain: C.terrain, highway: C.highway ?? null }));
      w.postMessage({ type: 'init', seed: CONFIG.game.seed, config });
      this.w = w;
      this.stats.restarts++;
    } catch (err) {
      reportError('[airports] no placement worker: placing on the main thread', err);
      this.ok = false;
      this.w = null;
    }
    return this.w;
  }

  /** Post a cell to the worker; false when it is unavailable or 2 cells are already in flight. */
  request(i: number, j: number): boolean {
    if (this.pending.size >= 2) return false;
    const w = this.ensure();
    if (!w) return false;
    const k = `${i}_${j}`;
    if (this.pending.has(k)) return true;
    this.pending.set(k, performance.now());
    this.idle = 0;
    try {
      w.postMessage({ type: 'cell', i, j, seed: CONFIG.game.seed });
    } catch (err) {
      reportError('[airports] placement request failed', err);
      this.fail();
      return false;
    }
    return true;
  }

  /** Post an airport build (model + meshes); false when unavailable or another build is in flight. */
  requestBuild(site: AirportSite): boolean {
    if (this.builds.has(site.id)) return true;
    if (this.builds.size >= 1) return false;
    const w = this.ensure();
    if (!w) return false;
    this.builds.set(site.id, performance.now());
    this.idle = 0;
    try {
      w.postMessage({ type: 'build', id: site.id, seed: CONFIG.game.seed, site });
    } catch (err) {
      reportError('[airports] build request failed', err);
      this.builds.delete(site.id);
      return false;
    }
    return true;
  }

  private handle(m: { type?: string; i: number; j: number; seed: number; site: AirportSite | null; error?: string; ms: number; id?: string; model?: AirportModel | null; geo?: AirportGeo | null }): void {
    this.lastReply = performance.now();
    this.timeouts = 0; // T1 hook (HEALTH-726): answering again = not stuck
    if (!m) return;
    if (m.type === 'build') {
      const id = m.id ?? '';
      if (!this.builds.delete(id)) return; // timed out meanwhile (built on the main thread)
      const okSeed = m.seed === CONFIG.game.seed;
      if (m.error && this.stats.errors++ < 3) reportError(`[airports] building ${id} failed in the worker (main thread instead)`, m.error);
      if (okSeed && m.model && m.geo) {
        const n = ++this.stats.built;
        this.stats.buildAvgMs += (m.ms - this.stats.buildAvgMs) / n;
        if (m.ms > this.stats.buildMaxMs) this.stats.buildMaxMs = m.ms;
      }
      this.onBuilt?.(id, okSeed ? (m.model ?? null) : null, okSeed ? (m.geo ?? null) : null);
      return;
    }
    if (m.type !== 'cell') return;
    this.pending.delete(`${m.i}_${m.j}`);
    if (m.seed !== CONFIG.game.seed) return; // another world meanwhile: the scan asks again
    let site = m.site;
    if (m.error) {
      // same as a main-thread throw: that cell has no airport (and the scan doesn't ask forever)
      if (this.stats.errors++ < 3) reportError(`[airports] placing cell ${m.i}_${m.j} failed in the worker`, m.error);
      site = null;
    }
    site = primeAirportCell(m.i, m.j, site, m.seed);
    const n = ++this.stats.placed;
    this.stats.avgMs += (m.ms - this.stats.avgMs) / n;
    if (m.ms > this.stats.maxMs) this.stats.maxMs = m.ms;
    this.onSite(m.i, m.j, site);
  }

  /** Per frame (real dt): drop requests stuck > 12 s (the scan re-queues them), close the worker when idle. */
  update(realDt: number): void {
    if (!this.w) return;
    if (this.builds.size) {
      const now = performance.now();
      for (const [id, t] of this.builds)
        if (now - t > 20000) {
          this.builds.delete(id);
          this.onBuilt?.(id, null, null);
        }
    }
    if (this.pending.size) {
      const now = performance.now();
      let expired = false;
      for (const [k, t] of this.pending)
        if (now - Math.max(t, this.lastReply) > 12000) { // T1 hook (HEALTH-446): slow but answering ≠ stuck
          this.pending.delete(k);
          expired = true;
        }
      // T1 hook (HEALTH-726): one silent window = one timeout (not one per queued cell); a reply resets the count
      if (expired && ++this.timeouts >= 3) {
        reportError('[airports] placement worker stopped answering: placing on the main thread');
        this.fail();
      }
      return;
    }
    if (this.builds.size) return;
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
    const ids = [...this.builds.keys()];
    this.builds.clear();
    for (const id of ids) this.onBuilt?.(id, null, null);
  }

  dispose(): void {
    this.w?.terminate();
    this.w = null;
    this.pending.clear();
    this.builds.clear();
  }
}
