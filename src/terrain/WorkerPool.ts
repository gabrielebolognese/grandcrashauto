import { CONFIG } from '../config';
import { buildChunk } from './gen/chunk';
import { buildRing } from './gen/ring';
import { buildScatter } from './gen/scatter';
import { buildTile, tileSize } from './gen/tile'; // T5 hook (FR-0010): + tileSize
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
/** T1 hook (Z09-t): provisional collider chunks (natural ground, see gen/chunk.ts): KEY_PROV + chunk key (< 2^32). */
export const KEY_PROV = 2 ** 46 + 2 ** 45;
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

/**
 * T1 hook (Z09-k): worker lanes. 0 = shared (no lanes), 1 = FAR worker (giants / ring only: seconds to minutes at a new
 * place), 2 = tile worker (anything but far jobs), 3 = FAST lane (uncarved coarse tiles only, ≤ ~0.1 s each: free in
 * a few ms when a teleport's cover tiles arrive, while the tile workers grind first-touch carved tiles / chunks).
 */
function accepts(lane: number, m: JobMsg, spill = false): boolean {
  if (lane === 0) return true;
  const far = m.type === 'giants' || m.type === 'ring';
  if (lane === 1) return far;
  // Z09-l: the ring (0.1–1.4 s) spills onto a tile worker while the far worker grinds a long giants job (Z09-l GPU
  // run: one giants job ran ~200 s, the new place's horizon ring waited behind it = a void at the horizon)
  if (lane === 2) return !far || (spill && m.type === 'ring');
  // T1 hook (Z09-t): + the provisional collider chunks of an arrival (natural ground: as cheap as an uncarved tile)
  return (m.type === 'tile' && (m.level as number) > CONFIG.terrain.carveMaxLevel) || (m.type === 'chunk' && m.prov === 1);
}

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
  /** T1 hook (Z09-k): index of the far worker (giants / ring jobs only, one at a time), -1 = none (shared workers). */
  private farIdx = -1;
  /** T1 hook (Z09-k): index of the fast-lane worker (uncarved coarse tiles only), -1 = none. */
  private fastIdx = -1;
  stats = { done: 0, ms: 0, errors: 0, dropped: 0, cancelled: 0, skipped: 0, here: 0, respawned: 0 };
  /** T1 hook (Z09-l): frame an in-flight job's key was last wanted (want() on an in-flight key). */
  private wantedAt = new Map<number, number>();
  /** T1 hook (Z09-l): until this time (ms) a far job nobody wants any more respawns the far worker (teleports). */
  private farKillUntil = 0;
  /** T1 hook (Z09-l): the seed of start() (a respawned far worker gets it + the current config + modifiers). */
  private seed = 0;

  constructor(private onResult: ResultHandler) {}

  get size(): number {
    return this.workers.length - (this.farIdx >= 0 ? 1 : 0) - (this.fastIdx >= 0 ? 1 : 0);
  }

  get busy(): boolean {
    return this.inFlight.size > 0 || this.queue.size > 0;
  }

  get pending(): number {
    return this.queue.size + this.inFlight.size;
  }

  start(seed: number): void {
    if (this.workers.length || this.fallback) return;
    this.seed = seed;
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
      // T1 hook (Z09-k): + a fast lane for the uncarved coarse tiles (teleport cover; ≥ 8 cores), + a far worker for
      // the horizon jobs (giants / ring): neither ever waits behind a tile worker's long job
      const S = (CONFIG as { streaming?: { farWorker?: boolean; coverWorker?: boolean } }).streaming;
      const extra = (name: string): number => {
        const idx = this.workers.length;
        const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name });
        w.onmessage = (e) => this.handle(idx, e.data);
        w.onerror = (e) => {
          console.error('[terrain] worker error', e.message);
          this.stats.errors++;
        };
        w.postMessage({ type: 'init', seed, config });
        this.workers.push({ w, inFlight: 0 });
        return idx;
      };
      if (S?.coverWorker !== false && cfg <= 0 && hc >= 8) this.fastIdx = extra('terrain-fast');
      if (S?.farWorker !== false) this.farIdx = extra('terrain-far');
    } catch (err) {
      console.warn('[terrain] workers unavailable, generating on the main thread', err);
      for (const { w } of this.workers) w.terminate();
      this.workers = [];
      this.farIdx = -1;
      this.fastIdx = -1;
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

  /**
   * Allocation-free request for tile / chunk / scatter jobs (tile: a=level, b=tx, c=tz; others: a=cx, b=cz; chunk:
   * c = 1 → provisional, T1 hook Z09-t).
   */
  wantJob(key: number, priority: number, type: JobType, a: number, b: number, c = 0): void {
    if (this.inFlightKeys.has(key)) {
      this.wantedAt.set(key, this.frame);
      return;
    }
    const tb = this.typeBias[type];
    if (tb) priority += tb;
    const j = this.queue.get(key);
    if (j) {
      j.priority = priority;
      j.lastWanted = this.frame;
      return;
    }
    const msg: JobMsg = type === 'tile' ? { type, level: a, tx: b, tz: c } : c ? { type, cx: a, cz: b, prov: c } : { type, cx: a, cz: b };
    this.queue.set(key, { key, msg, priority, lastWanted: this.frame });
  }

  want(key: number, priority: number, make: () => JobMsg): void {
    if (this.inFlightKeys.has(key)) {
      this.wantedAt.set(key, this.frame);
      return;
    }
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
    for (const f of this.inFlight.values()) if (f.t < t && f.worker !== this.farIdx) t = f.t; // Z09-k: not the far worker
    return t === Infinity ? 0 : Math.round(performance.now() - t);
  }

  /** T1 hook (Z09-l): ms the fast-lane worker's current job has been running, 0 = idle / none. */
  get fastJobMs(): number {
    for (const f of this.inFlight.values()) if (f.worker === this.fastIdx) return Math.round(performance.now() - f.t);
    return 0;
  }

  /**
   * T1 hook (Z09-l): a teleport. For the next few seconds a far job (giants / ring of the place you left) that nobody
   * re-wants is killed with its worker (terminate + respawn): a job can't be interrupted, and a cold giants job ran
   * ~200 s in the Z09-l GPU run while the new place's ring and giants waited.
   */
  teleported(): void {
    this.farKillUntil = performance.now() + 6000;
  }

  /**
   * T1 hook (Z09-l): run one job on the main thread NOW (a teleport's emergency cover tile while every worker is
   * stuck in a first-touch job). A queued copy is dropped, an in-flight one cancelled (its result is discarded).
   */
  runHere(key: number, msg: JobMsg): void {
    this.queue.delete(key);
    if (this.inFlightKeys.has(key)) {
      for (const [id, f] of this.inFlight) {
        if (f.key !== key || this.discard.has(id)) continue;
        this.discard.add(id);
        this.workers[f.worker]?.w.postMessage({ type: 'cancel', ids: [id] });
      }
    }
    this.stats.here++;
    this.runLocal({ key, msg, priority: 0, lastWanted: this.frame });
  }

  /** Z09-l: kill the far worker's job nobody wants any more (see teleported()). */
  private checkFar(): void {
    if (this.farIdx < 0 || this.farKillUntil === 0) return;
    const now = performance.now();
    if (now > this.farKillUntil) {
      this.farKillUntil = 0;
      return;
    }
    let jid = -1;
    for (const [id, f] of this.inFlight) {
      if (f.worker !== this.farIdx) continue;
      if (now - f.t < 1500 || this.frame - (this.wantedAt.get(f.key) ?? -1e9) < 20) return;
      jid = id;
      break;
    }
    if (jid < 0) return;
    const f = this.inFlight.get(jid)!;
    this.inFlight.delete(jid);
    this.inFlightKeys.delete(f.key);
    this.wantedAt.delete(f.key);
    this.discard.delete(jid);
    const old = this.workers[this.farIdx];
    old.w.onmessage = null;
    old.w.terminate();
    const idx = this.farIdx;
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'terrain-far' });
    w.onmessage = (e) => this.handle(idx, e.data);
    w.onerror = (e) => {
      console.error('[terrain] worker error', e.message);
      this.stats.errors++;
    };
    const config = JSON.parse(JSON.stringify({ world: CONFIG.world, terrain: CONFIG.terrain, highway: (CONFIG as Record<string, unknown>).highway ?? null }));
    w.postMessage({ type: 'init', seed: this.seed, config });
    w.postMessage({ type: 'mods', version: modsVersion(), list: modsList(), bake: modsBake() });
    this.workers[idx] = { w, inFlight: 0 };
    this.stats.respawned++;
  }

  /** T1 hook (Z09-k): ms the far worker's current job (giants / ring) has been running, 0 = idle / none. */
  get farJobMs(): number {
    for (const f of this.inFlight.values()) if (f.worker === this.farIdx) return Math.round(performance.now() - f.t);
    return 0;
  }

  /**
   * T5 hook (FR-0010): jobs of a type still wanted: queued or in a worker (cancelled ones don't count). With r: only tiles /
   * chunks / plants within r m of the ABSOLUTE point.
   */
  pendingOf(type: JobType, ax = 0, az = 0, r = Infinity): number {
    let n = 0;
    for (const j of this.queue.values()) if (j.msg.type === type && this.within(j.msg, ax, az, r)) n++;
    for (const [id, f] of this.inFlight) if (f.type === type && !this.discard.has(id) && this.within(f.msg, ax, az, r)) n++;
    return n;
  }

  private within(m: JobMsg, ax: number, az: number, r: number): boolean {
    if (r === Infinity) return true;
    const tile = m.type === 'tile';
    const S = tile ? tileSize(m.level as number) : 128;
    const x = ((tile ? m.tx : m.cx) as number) * S, z = ((tile ? m.tz : m.cz) as number) * S;
    const dx = Math.max(x - ax, 0, ax - x - S), dz = Math.max(z - az, 0, az - z - S);
    return dx * dx + dz * dz <= r * r;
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
    this.checkFar(); // T1 hook (Z09-l)
    for (let wi = 0; wi < this.workers.length; wi++) this.refill(wi);
  }

  /** Keep a worker busy (also called right when it returns a result, independent of the frame rate). */
  private refill(wi: number): void {
    const wk = this.workers[wi];
    // Z09-k: the far worker takes only giants / ring and the fast lane only uncarved tiles, one at a time each (a
    // result refills at once; the newest request wins the next slot); the tile workers never take far jobs
    const lane = wi === this.farIdx ? 1 : wi === this.fastIdx ? 3 : this.farIdx >= 0 ? 2 : 0;
    // T1 hook (Z09-t): during a rush (maxInFlight > 0) the fast lane keeps `streaming.fastInFlight` short jobs posted: at
    // 6–8 fps one result → refill round trip waited for a frame boundary, so 9 cover tiles + 9 provisional collider
    // chunks one at a time took ~2 s of frames (the Z09-t run's remaining ground timeouts)
    const fastCap = lane === 3 && this.maxInFlight > 0 ? Math.max(1, CONFIG.streaming.fastInFlight ?? 1) : 1;
    const cap = lane === 1 ? 1 : lane === 3 ? fastCap : this.maxInFlight > 0 ? this.maxInFlight : MAX_IN_FLIGHT;
    // Z09-l: the far worker on a giants job for > 1.5 s → a tile worker may take the ring
    const spill = lane === 2 && this.farGiantsMs() > 1500;
    while (wk.inFlight < cap && this.queue.size) {
      const j = this.popBest(lane, spill);
      if (!j) break;
      const id = this.nextId++;
      this.inFlight.set(id, { key: j.key, type: j.msg.type, worker: wi, modV: modsVersion(), msg: j.msg, t: performance.now() });
      this.inFlightKeys.add(j.key);
      this.wantedAt.set(j.key, this.frame);
      wk.inFlight++;
      wk.w.postMessage({ ...j.msg, id });
    }
  }

  /** Z09-l: ms the far worker has been on a giants job (0 = none). */
  private farGiantsMs(): number {
    if (this.farIdx < 0) return 0;
    for (const f of this.inFlight.values()) if (f.worker === this.farIdx && f.type === 'giants') return performance.now() - f.t;
    return 0;
  }

  /** lane: see `accepts` (T1 hook, Z09-k; 0 = any job). */
  private popBest(lane = 0, spill = false): Job | null {
    let best: Job | null = null;
    for (const j of this.queue.values()) {
      if (lane !== 0 && !accepts(lane, j.msg, spill)) continue;
      if (!best || j.priority < best.priority) best = j;
    }
    if (best) this.queue.delete(best.key);
    return best;
  }

  /**
   * Z09-d (T1): the same job on EVERY worker, outside the queue, result thrown away: warms each worker's own caches
   * (a collider chunk at a teleport destination builds that region's corridor routes, 0.5–1.7 s on first touch).
   */
  warmAll(msg: JobMsg): void {
    // T1 hook (Z09-h): worker 0 stays free: an arrival right after the hover needs one worker for its cover tiles
    for (let i = this.workers.length > 1 ? 1 : 0; i < this.workers.length; i++) if (i !== this.farIdx && i !== this.fastIdx) void this.runOnce(msg, i);
  }

  /** One-off job outside the queue (debug / determinism checks). Resolves with the raw result. */
  runOnce(msg: JobMsg, worker = 0): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      if (!this.workers.length) {
        const m = msg as Record<string, number> & { type: JobType };
        const seed = CONFIG.game.seed;
        if (m.type === 'tile') resolve(buildTile(m.level, m.tx, m.tz, seed));
        else if (m.type === 'chunk') resolve(buildChunk(m.cx, m.cz, seed, m.prov === 1));
        else if (m.type === 'scatter') resolve(buildScatter(m.cx, m.cz, seed));
        else if (m.type === 'seam') resolve(buildSeamBlock(m.b, m.blk, seed));
        else if (m.type === 'river') resolve(buildRiverBlock(m.cx, m.cz, seed));
        else if (m.type === 'giants') resolve(giantsAround(m.cx, m.cz, m.radius, seed));
        else resolve(null);
        return;
      }
      this.oneOff.set(id, resolve);
      this.workers[worker % this.size].w.postMessage({ ...msg, id }); // Z09-k: size = the tile workers (lanes come last)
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
      this.wantedAt.delete(job.key);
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
    else if (m.type === 'chunk') data = buildChunk(m.cx, m.cz, seed, m.prov === 1);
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
    this.farIdx = -1;
    this.fastIdx = -1;
    this.queue.clear();
    this.inFlight.clear();
    this.inFlightKeys.clear();
    this.wantedAt.clear();
    this.discard.clear();
  }
}
