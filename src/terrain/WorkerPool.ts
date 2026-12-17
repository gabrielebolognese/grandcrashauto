import { CONFIG } from '../config';
import { buildChunk } from './gen/chunk';
import { buildRing } from './gen/ring';
import { buildScatter } from './gen/scatter';
import { buildTile } from './gen/tile';
import { buildSeamBlock } from './gen/seam';
import { buildRiverBlock } from './gen/riverStrip';
import { giantsAround } from './giants/gen';
import { modsBake, modsBakeVersion, modsList, modsVersion } from './gen/mods';

/**
 * Pool of 2–4 terrain generation workers with a de-duplicated, re-prioritised job queue.
 * Callers `want(key, priority, msg)` every frame for what they still need; jobs not wanted for a few frames are dropped
 * before dispatch. Lower priority value = sooner. Falls back to (time-sliced) main-thread generation if workers fail.
 */

export type JobType = 'tile' | 'chunk' | 'scatter' | 'ring' | 'seam' | 'river' | 'giants';
export interface JobMsg {
  type: JobType;
  [k: string]: unknown;
}
interface Job {
  key: number;
  msg: JobMsg;
  priority: number;
  lastWanted: number;
}
/** `modV`: the runtime-modifier version (W06 Slice C, gen/mods.ts) the result was built with. */
export type ResultHandler = (type: JobType, key: number, data: any, ms: number, modV: number) => void;
/** Key namespaces (all numeric: no per-frame string allocations). */
export const KEY_CHUNK = 2 ** 46;
export const KEY_SCATTER = 2 ** 47;
export const KEY_RING = 2 ** 48;
/** W02 ring-border seam blocks: KEY_SEAM + border·1e6 + block. */
export const KEY_SEAM = 2 ** 49;
/** O01 river strip blocks: KEY_RIVER + (bi + 32768) · 65536 + (bj + 32768). */
export const KEY_RIVER = 2 ** 49 + 2 ** 47;
/** W04 giants around the camera: KEY_GIANTS + request counter. */
export const KEY_GIANTS = 2 ** 49 + 2 ** 48;
/** W03: every key above is < 2^50; the generation version (mod 4) rides on top (a forced biome = new jobs). */
export const KEY_GEN = 2 ** 50;
/** A job key tagged with a generation version. */
export const genKey = (key: number, gen: number): number => key + (gen & 3) * KEY_GEN;
/** The generation a result key belongs to: the newest version ≤ `current` with the same tag. */
export function genOf(key: number, current: number): number {
  const g4 = Math.floor(key / KEY_GEN) & 3;
  return current - ((current - g4) & 3);
}
/**
 * W03 reality wave: does something built with generation `gen` at ABSOLUTE (x, z) need regenerating now? Yes once
 * the wave front (CONFIG.terrain.biomes.forceWave) has passed it, or at once when no wave runs.
 */
export function needsRegen(gen: number, x: number, z: number): boolean {
  const B = CONFIG.terrain.biomes;
  if (gen === B.genVersion) return false;
  const W = B.forceWave;
  if (W.radius < 0) return true;
  const dx = x - W.cx;
  const dz = z - W.cz;
  return dx * dx + dz * dz < W.radius * W.radius;
}

const MAX_IN_FLIGHT = 3;

export class WorkerPool {
  private workers: { w: Worker; inFlight: number }[] = [];
  private queue = new Map<number, Job>();
  private inFlight = new Map<number, { key: number; type: JobType; worker: number; modV: number; msg: JobMsg; t: number }>();
  /** Z09 (T1): in-flight job ids whose results are thrown away on arrival (cancelled by a teleport). */
  private discard = new Set<number>();
  /**
   * Z09 (T1): priority added to every wanted job of a type (higher = later). A teleport pushes scatter behind the
   * terrain tiles while the warp covers the screen (colliders → coarse tiles → finer tiles → scatter).
   */
  readonly typeBias: Partial<Record<JobType, number>> = {};
  private inFlightKeys = new Set<number>();
  private nextId = 1;
  private frame = 0;
  private fallback = false;
  private oneOff = new Map<number, (data: unknown) => void>();
  stats = { done: 0, ms: 0, errors: 0, dropped: 0, cancelled: 0, skipped: 0 };

  constructor(private onResult: ResultHandler) {}

  get size(): number {
    return this.workers.length;
  }

  get busy(): boolean {
    return this.inFlight.size > 0 || this.queue.size > 0;
  }

  get pending(): number {
    return this.queue.size + this.inFlight.size;
  }

  start(seed: number): void {
    if (this.workers.length || this.fallback) return;
    const cfg = CONFIG.terrain.workers;
    const hc = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    // leave cores for the main thread / audio / physics (smooth frames beat faster streaming)
    const n = cfg > 0 ? cfg : Math.max(2, Math.min(3, Math.floor(hc / 2)));
    const config = JSON.parse(JSON.stringify({ world: CONFIG.world, terrain: CONFIG.terrain, highway: (CONFIG as Record<string, unknown>).highway ?? null }));
    try {
      for (let i = 0; i < n; i++) {
        const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: `terrain-${i}` });
        const idx = i;
        w.onmessage = (e) => this.handle(idx, e.data);
        w.onerror = (e) => {
          console.error('[terrain] worker error', e.message);
          this.stats.errors++;
        };
        w.postMessage({ type: 'init', seed, config });
        this.workers.push({ w, inFlight: 0 });
      }
    } catch (err) {
      console.warn('[terrain] workers unavailable, generating on the main thread', err);
      for (const { w } of this.workers) w.terminate();
      this.workers = [];
      this.fallback = true;
    }
  }

  /**
   * W03: send the current CONFIG.terrain to every worker (a forced biome, live def tuning). Workers apply it before
   * any job posted after this call; earlier jobs finish with the old config (their keys carry the old generation).
   */
  reconfigure(): void {
    if (!this.workers.length) return;
    const terrain = JSON.parse(JSON.stringify(CONFIG.terrain));
    for (const { w } of this.workers) w.postMessage({ type: 'config', terrain });
  }

  /** Allocation-free request for tile / chunk / scatter jobs (tile: a=level, b=tx, c=tz; others: a=cx, b=cz). */
  wantJob(key: number, priority: number, type: JobType, a: number, b: number, c = 0): void {
    if (this.inFlightKeys.has(key)) return;
    const tb = this.typeBias[type];
    if (tb) priority += tb;
    const j = this.queue.get(key);
    if (j) {
      j.priority = priority;
      j.lastWanted = this.frame;
      return;
    }
    const msg: JobMsg = type === 'tile' ? { type, level: a, tx: b, tz: c } : { type, cx: a, cz: b };
    this.queue.set(key, { key, msg, priority, lastWanted: this.frame });
  }

  want(key: number, priority: number, make: () => JobMsg): void {
    if (this.inFlightKeys.has(key)) return;
    const j = this.queue.get(key);
    if (j) {
      j.priority = priority;
      j.lastWanted = this.frame;
      return;
    }
    this.queue.set(key, { key, msg: make(), priority, lastWanted: this.frame });
  }

  /**
   * T1 hook (Z09-h): jobs dispatched per worker (0 = MAX_IN_FLIGHT). A worker runs its messages in order, so during a
   * teleport rush 1 keeps a −3e6 cover tile from waiting behind two first-touch collider chunks (1+ s each); results
   * refill the worker on arrival (frame-rate independent), so the throughput cost is one message round trip.
   */
  maxInFlight = 0;

  /**
   * Z09 (T1): drop every queued job whose message matches (a teleport: work for the place you left), and mark the
   * matching in-flight ones so their results are discarded when they come back. Returns the jobs cancelled.
   */
  cancelWhere(pred: (msg: JobMsg) => boolean): number {
    let n = 0;
    for (const [k, j] of this.queue) {
      if (!pred(j.msg)) continue;
      this.queue.delete(k);
      n++;
    }
    let ids: number[][] | null = null;
    for (const [id, f] of this.inFlight) {
      if (this.discard.has(id) || !pred(f.msg)) continue;
      this.discard.add(id);
      n++;
      // T1 hook (Z09-j): tell the worker, it skips the ones it hasn't started (worker.ts local queue)
      ids ??= this.workers.map(() => []);
      ids[f.worker]?.push(id);
    }
    if (ids) for (let wi = 0; wi < ids.length; wi++) if (ids[wi].length) this.workers[wi].w.postMessage({ type: 'cancel', ids: ids[wi] });
    this.stats.cancelled += n;
    return n;
  }

  /** T1 hook (Z09-j): ms since the oldest in-flight job was posted (a worker stuck on a long first-touch job). */
  get oldestInFlightMs(): number {
    let t = Infinity;
    for (const f of this.inFlight.values()) if (f.t < t) t = f.t;
    return t === Infinity ? 0 : Math.round(performance.now() - t);
  }

  isPending(key: number): boolean {
    return this.queue.has(key) || this.inFlightKeys.has(key);
  }

  /** Dispatch queued jobs to idle workers (call once per frame). */
  pump(budgetMs = 2): void {
    this.frame++;
    // drop jobs nobody asked for recently
    for (const [k, j] of this.queue) {
      if (this.frame - j.lastWanted > 4) {
        this.queue.delete(k);
        this.stats.dropped++;
      }
    }
    if (this.fallback) {
      const t0 = performance.now();
      while (this.queue.size && performance.now() - t0 < budgetMs) {
        const j = this.popBest();
        if (!j) break;
        this.runLocal(j);
      }
      return;
    }
    for (let wi = 0; wi < this.workers.length; wi++) this.refill(wi);
  }

  /** Keep a worker busy (also called right when it returns a result, independent of the frame rate). */
  private refill(wi: number): void {
    const wk = this.workers[wi];
    const cap = this.maxInFlight > 0 ? this.maxInFlight : MAX_IN_FLIGHT;
    while (wk.inFlight < cap && this.queue.size) {
      const j = this.popBest();
      if (!j) break;
      const id = this.nextId++;
      this.inFlight.set(id, { key: j.key, type: j.msg.type, worker: wi, modV: modsVersion(), msg: j.msg, t: performance.now() });
      this.inFlightKeys.add(j.key);
      wk.inFlight++;
      wk.w.postMessage({ ...j.msg, id });
    }
  }

  private popBest(): Job | null {
    let best: Job | null = null;
    for (const j of this.queue.values()) if (!best || j.priority < best.priority) best = j;
    if (best) this.queue.delete(best.key);
    return best;
  }

  /**
   * Z09-d (T1): the same job on EVERY worker, outside the queue, result thrown away: warms each worker's own caches
   * (a collider chunk at a teleport destination builds that region's corridor routes, 0.5–1.7 s on first touch).
   */
  warmAll(msg: JobMsg): void {
    // T1 hook (Z09-h): worker 0 stays free: an arrival right after the hover needs one worker for its cover tiles
    for (let i = this.workers.length > 1 ? 1 : 0; i < this.workers.length; i++) void this.runOnce(msg, i);
  }

  /** One-off job outside the queue (debug / determinism checks). Resolves with the raw result. */
  runOnce(msg: JobMsg, worker = 0): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      if (!this.workers.length) {
        const m = msg as Record<string, number> & { type: JobType };
        const seed = CONFIG.game.seed;
        if (m.type === 'tile') resolve(buildTile(m.level, m.tx, m.tz, seed));
        else if (m.type === 'chunk') resolve(buildChunk(m.cx, m.cz, seed));
        else if (m.type === 'scatter') resolve(buildScatter(m.cx, m.cz, seed));
        else if (m.type === 'seam') resolve(buildSeamBlock(m.b, m.blk, seed));
        else if (m.type === 'river') resolve(buildRiverBlock(m.cx, m.cz, seed));
        else if (m.type === 'giants') resolve(giantsAround(m.cx, m.cz, m.radius, seed));
        else resolve(null);
        return;
      }
      this.oneOff.set(id, resolve);
      this.workers[worker % this.workers.length].w.postMessage({ ...msg, id });
    });
  }

  private handle(wi: number, m: { type: string; id: number; ms?: number; data?: unknown; message?: string }): void {
    const one = this.oneOff.get(m.id);
    if (one) {
      this.oneOff.delete(m.id);
      one(m.data ?? null);
      return;
    }
    const job = this.inFlight.get(m.id);
    if (job) {
      this.inFlight.delete(m.id);
      this.inFlightKeys.delete(job.key);
      this.workers[wi].inFlight = Math.max(0, this.workers[wi].inFlight - 1);
    }
    // Z09 (T1): a cancelled job's result (the place a teleport left): the worker is free again, the data goes
    const dropped = (this.discard.size > 0 && this.discard.delete(m.id)) || m.type === 'skip';
    if (m.type === 'skip') this.stats.skipped++; // T1 hook (Z09-j): cancelled before the worker started it
    if (m.type === 'error') {
      this.stats.errors++;
      if (this.stats.errors < 5) console.error('[terrain] worker job failed', m.message);
      return;
    }
    if (!job) return;
    this.refill(wi);
    if (dropped) return;
    this.stats.done++;
    this.stats.ms += m.ms ?? 0;
    try {
      this.onResult(job.type, job.key, m.data, m.ms ?? 0, job.modV);
    } catch (err) {
      console.error('[terrain] result handler failed', err);
    }
  }

  private runLocal(j: Job): void {
    const m = j.msg as Record<string, number> & { type: JobType };
    const seed = CONFIG.game.seed;
    const t0 = performance.now();
    let data: unknown = null;
    if (m.type === 'tile') data = buildTile(m.level, m.tx, m.tz, seed);
    else if (m.type === 'chunk') data = buildChunk(m.cx, m.cz, seed);
    else if (m.type === 'scatter') data = buildScatter(m.cx, m.cz, seed);
    else if (m.type === 'ring') data = buildRing(m.cx, m.cz, m.rIn, m.rMid, m.rOut, m.segments, m.rings, m.outerRings, seed);
    else if (m.type === 'seam') data = buildSeamBlock(m.b, m.blk, seed);
    else if (m.type === 'river') data = buildRiverBlock(m.cx, m.cz, seed);
    else if (m.type === 'giants') data = giantsAround(m.cx, m.cz, m.radius, seed);
    this.stats.done++;
    this.onResult(m.type, j.key, data, performance.now() - t0, modsVersion());
  }

  /** W06 Slice C: send the runtime modifiers to every worker (jobs posted after this are built with them). */
  private bakeSent = 0;
  broadcastMods(): void {
    if (!this.workers.length) return; // main-thread fallback: the module state is already current
    // W06: the settled bake travels only when it changed (up to a few MB)
    const bv = modsBakeVersion();
    const msg = { type: 'mods', version: modsVersion(), list: modsList(), bake: bv !== this.bakeSent ? modsBake() : undefined };
    this.bakeSent = bv;
    for (const { w } of this.workers) w.postMessage(msg);
  }

  dispose(): void {
    for (const { w } of this.workers) w.terminate();
    this.workers = [];
    this.queue.clear();
    this.inFlight.clear();
    this.inFlightKeys.clear();
    this.discard.clear();
  }
}
