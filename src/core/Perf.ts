import type * as THREE from 'three';
import { CONFIG } from '../config';
import type { Engine } from './Engine';
import type { EventBus, EventTimer } from './EventBus';
import type { GameEvents } from './events';
import { materialVariantStats, materialVariantsOf } from './materialVariants';
import { shadowDepthStats } from './shadowDepth';
import type { Physics } from './Physics';

/**
 * Z01 · `ctx.perf`: the measuring tape. Z02 · the hitch hunter. Owner: T1 (core).
 *
 *  - Off by default (zero cost: one boolean check per system call). On with `?perf`, `?perfhud`, `?debug`,
 *    `perf start` (gca command) or `ctx.perf.start()`.
 *  - Every frame (Engine.tick): real frame time, JS time (fixed + update + render submit), fixed steps, physics step,
 *    update, render submit, draw calls, triangles, in a 1200-frame ring of preallocated Float32Arrays.
 *  - Per owner ms in a 240-frame ring (one flat Float32Array, index table, no allocation per frame). Owners are timed
 *    EXCLUSIVELY (Z02): `enter(id)` / `leave()` nest (Game.guard → a system; EventBus → each handler's owner; Agent →
 *    a command's feature; ctx.tasks → the job's owner), so an explosion's cost lands on fx / audio / npcs, not on
 *    whoever emitted it. `begin(id)/end(id)` spans are inclusive sub-timings inside an owner.
 *  - Counters every 30 frames: rigid bodies, awake bodies, colliders, shader programs, geometries, textures, JS heap.
 *  - Z02 hitch records: a real frame interval > CONFIG.perf.hitchMs (phones hitchMobileMs) after the warm-up, and
 *    clearly slower than the running norm, gets a record (preallocated ring of 64) attributed to the tick that
 *    caused it (the rAF interval ending now measured the PREVIOUS tick's work): JS / render / physics ms, steps, top 3
 *    owners, program / geometry / texture / heap deltas over the interval, the last perf marks, a kind
 *    (shader · gc · physics · upload · render · browser · system) and a culprit line. Long Animation Frames (Chrome)
 *    add script attribution. `mark(label)` = a cheap labelled moment (explosions, origin shifts, commands…).
 */

export const PERF_FRAMES = 1200;
export const PERF_SYS_FRAMES = 240;
const MAX_SYS = 256;
const SAMPLE_EVERY = 30;
const SAMPLES = 96;
const HITCH_RING = 64;
const MARK_RING = 32;
const MARK_LABELS = 256;
const MARKS_PER_HITCH = 6;
const MARK_WINDOW_MS = 3000;
const MAX_DEPTH = 32;

export interface PerfStat {
  p50: number;
  p95: number;
  p99: number;
  max: number;
  avg: number;
}

export interface PerfSystemStat {
  name: string;
  /** ms per frame (fixed + postStep + update + uiUpdate summed inside the frame). */
  p50: number;
  p95: number;
  max: number;
  avg: number;
}

/** What a hitch was (Z02): first match wins in this order. */
export type PerfHitchKind = 'shader' | 'gc' | 'physics' | 'upload' | 'render' | 'browser' | 'system';

/** Long-Animation-Frame script attribution (Chrome 123+). */
export interface PerfHitchScript {
  fn: string;
  src: string;
  ms: number;
  invoker: string;
}

/** One frame over the hitch threshold with its attribution (Z02). `gca.perf().hitches` = newest first. */
export interface PerfHitch {
  /** perf frame number of the tick whose work made the slow interval. */
  frame: number;
  /** Seconds since page load at the end of the slow interval. */
  at: number;
  /** The real frame interval (ms). */
  ms: number;
  jsMs: number;
  renderMs: number;
  physicsMs: number;
  fixedSteps: number;
  /** Top 3 owners (system / feature / event-handler owner / task owner / command) by exclusive ms in that tick. */
  top: [string, number][];
  programsDelta: number;
  geometriesDelta: number;
  texturesDelta: number;
  /** JS heap change over the interval, MB (Chrome; negative = a GC ran). */
  heapDelta: number;
  /** The last ≤ 6 perf marks of the 3 s before it: "explosion -40ms". */
  marks: string[];
  kind: PerfHitchKind;
  /** One readable line: what to blame. */
  culprit: string;
  severe: boolean;
  /** Z02-b: the interval ran while the fade covered the screen completely (invisible: teleport / reset swap). */
  covered: boolean;
  /** The biggest inclusive span inside the tick (`perf.begin/end`), when one ran. */
  span?: [string, number];
  /** Shader hitches: the new programs (material name or type) and, once resolved, the owners using them. */
  programs?: string[];
  owners?: string[];
  /** Long Animation Frame attribution (Chrome): the LoAF's duration, its style + layout ms and the top scripts. */
  loafMs?: number;
  layoutMs?: number;
  scripts?: PerfHitchScript[];
}

/** One owner's share of a frame's draw calls (drawOwners). */
export interface PerfDrawOwner {
  owner: string;
  draws: number;
  tris: number;
  /** Of which in the shadow-map pass. */
  shadow: number;
}

export interface PerfCounters {
  bodies: number;
  bodiesMax: number;
  awake: number;
  awakeMax: number;
  colliders: number;
  programs: number;
  programsMax: number;
  geometries: number;
  textures: number;
  /** JS heap (MB, Chrome only, precise with --enable-precise-memory-info), null elsewhere. */
  heapMB: number | null;
  heapStartMB: number | null;
  heapMaxMB: number | null;
  heapGrowthMB: number | null;
  /** Z02-b: main-pass material variants live (families = materials drawn as more than one kind / pass). */
  matFamilies: number;
  matVariants: number;
  /** … of which transparent DoubleSide materials (three's double pass). */
  matDoublePass: number;
  /** Z02-c: … of which shadow-pass depth materials (custom / per-caster clones) and those whose casters mix alphaTest > 0. */
  matShadow: number;
  matAlphaMixed: number;
  /** Z02-c: shadow-pass substitutes of three's shared depth material (one per mesh kind × alphaTest > 0 seen). */
  shadowSubs: number;
}

export interface PerfRecent {
  frames: number;
  seconds: number;
  fps: number;
  p95FrameMs: number;
  maxFrameMs: number;
  over33: number;
  p95JsMs: number;
  p95Calls: number;
  maxCalls: number;
  maxTris: number;
}

export interface PerfSummary {
  enabled: boolean;
  /** Frames in the window and their real duration. */
  frames: number;
  seconds: number;
  fps: number;
  frameMs: PerfStat;
  jsMs: PerfStat;
  fixedMs: PerfStat;
  physicsMs: PerfStat;
  updateMs: PerfStat;
  renderMs: PerfStat;
  fixedSteps: PerfStat;
  calls: PerfStat;
  tris: PerfStat;
  /** Frames over 33 / 50 / 100 ms in the window, and the > 33 ms count scaled to 60 s. */
  over33: number;
  over50: number;
  over100: number;
  over33Per60s: number;
  /** Every system / feature / span seen in the last 240 frames, by p95 (highest first). */
  systems: PerfSystemStat[];
  counters: PerfCounters;
  /** Z02: hitch records of this window, newest first (≤ 64), and how many there were in total. */
  hitches: PerfHitch[];
  hitchCount: number;
  /** Z02: the last / worst floating-origin shift of the session (ms, core part + listeners). */
  originShift: { last: number; max: number; count: number };
  quality: string;
  mobile: boolean;
  gpu: string;
  renderScale: number;
  pixelRatio: number;
  /** Seconds since the last reset(). */
  sinceReset: number;
}

interface PerfEnv {
  quality: () => { level: string; mobile: boolean; gpu: string };
}

type HeapPerf = Performance & { memory?: { usedJSHeapSize: number } };

/** A preallocated hitch record (the ring reuses them; `hitches` hands out copies). */
class HitchRec {
  frame = 0;
  at = 0;
  ms = 0;
  jsMs = 0;
  renderMs = 0;
  physicsMs = 0;
  fixedSteps = 0;
  readonly topName: string[] = ['', '', ''];
  readonly topMs = new Float32Array(3);
  topN = 0;
  spanName = '';
  spanMs = 0;
  programsDelta = 0;
  geometriesDelta = 0;
  texturesDelta = 0;
  heapDelta = 0;
  readonly markId = new Int16Array(MARKS_PER_HITCH);
  readonly markAgo = new Float32Array(MARKS_PER_HITCH);
  markN = 0;
  kind: PerfHitchKind = 'system';
  severe = false;
  covered = false;
  /** Shader hitches only (allocated then): new programs' names + ids, owners resolved lazily on read. */
  programs: string[] | null = null;
  programIds: number[] | null = null;
  owners: string[] | null = null;
  loafMs = 0;
  layoutMs = 0;
  scripts: PerfHitchScript[] | null = null;
}

interface LoafScript {
  duration: number;
  invoker?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  sourceCharPosition?: number;
}
interface LoafEntry {
  startTime: number;
  duration: number;
  styleAndLayoutStart?: number;
  scripts?: LoafScript[];
}

export class Perf implements EventTimer {
  /** Recording on/off. Game / Engine check it before every measurement. */
  enabled: boolean;
  /**
   * Who runs right now (Game.guard while recording, every init, registered agent commands, spawns): objects added to
   * the scene / camera get it as `userData.perfOwner` (drawOwners); events subscribed now are timed under it (Z02).
   * Z03's `userData.owner` convention wins over it.
   */
  owner = '';
  /** Z02: while set, every object added straight to the scene / camera is pushed here (spawn / Become: compile it
   * before it shows, core/warm.ts compileBeforeShow). */
  capture: THREE.Object3D[] | null = null;
  private tagged = false;

  // frame ring
  readonly frameMs = new Float32Array(PERF_FRAMES);
  readonly jsMs = new Float32Array(PERF_FRAMES);
  readonly fixedMs = new Float32Array(PERF_FRAMES);
  readonly physicsMs = new Float32Array(PERF_FRAMES);
  readonly updateMs = new Float32Array(PERF_FRAMES);
  readonly renderMs = new Float32Array(PERF_FRAMES);
  readonly calls = new Float32Array(PERF_FRAMES);
  readonly tris = new Float32Array(PERF_FRAMES);
  readonly steps = new Float32Array(PERF_FRAMES);
  /** Z02-b: 1 = that interval ran under the full-screen fade (invisible stall), from `coveredFn` at both ends. */
  readonly covered = new Uint8Array(PERF_FRAMES);
  /** Z02-b: is the screen fully covered right now (Game: ctx.ui.fadeFull)? */
  coveredFn: (() => boolean) | null = null;
  private covPrev = false;
  private covThis = 0;
  /** Next write index and filled length of the frame ring. */
  head = 0;
  count = 0;
  /** Frames recorded since start (never wraps in practice). */
  frameNo = 0;

  // systems / spans
  private readonly names: string[] = [];
  private readonly index = new Map<string, number>();
  private readonly acc = new Float64Array(MAX_SYS);
  private readonly spanT0 = new Float64Array(MAX_SYS);
  private readonly isSpan = new Uint8Array(MAX_SYS);
  private readonly sysRing = new Float32Array(MAX_SYS * PERF_SYS_FRAMES);
  private sysHead = 0;
  private sysCount = 0;
  /** physics.step() ms accumulated over this frame's fixed steps. */
  private physAcc = 0;
  // exclusive owner stack (enter / leave)
  private cur = -1;
  private segT0 = 0;
  private depth = 0;
  private readonly stackId = new Int16Array(MAX_DEPTH);
  private readonly stackOwner: string[] = new Array<string>(MAX_DEPTH).fill('');

  // counters (every SAMPLE_EVERY frames)
  private readonly cBodies = new Float32Array(SAMPLES);
  private readonly cAwake = new Float32Array(SAMPLES);
  private readonly cColliders = new Float32Array(SAMPLES);
  private readonly cPrograms = new Float32Array(SAMPLES);
  private readonly cGeometries = new Float32Array(SAMPLES);
  private readonly cTextures = new Float32Array(SAMPLES);
  private readonly cHeap = new Float32Array(SAMPLES);
  private cHead = 0;
  private cCount = 0;
  private sampleTick = 0;
  private awakeN = 0;
  private readonly countAwake = (): void => {
    this.awakeN++;
  };
  private heapStart = -1;
  private resetAt = performance.now();

  // Z02 · hitch hunter
  private readonly rec: HitchRec[] = Array.from({ length: HITCH_RING }, () => new HitchRec());
  private recHead = 0;
  private recCount = 0;
  /** Hitch records since the last reset (the ring keeps the newest 64). */
  hitchCount = 0;
  /** performance.now() of the newest hitch record (PerfHud highlights it), -1 = none. */
  lastHitchAt = -1;
  private pushed = false;
  private loopStart = -1;
  private ema = 16.7;
  private mobile: boolean | null = null;
  private tsPrograms = 0;
  private tsGeos = 0;
  private tsTex = 0;
  private tsHeap = -1;
  private loaf: PerformanceObserver | null = null;
  private resolveNeeded = false;
  // marks
  private readonly markLabels: string[] = [];
  private readonly markIndex = new Map<string, number>();
  private readonly mkId = new Int16Array(MARK_RING);
  private readonly mkT = new Float64Array(MARK_RING);
  private mkHead = 0;
  private mkCount = 0;
  // origin shift stats (Origin reports them)
  private shiftLast = 0;
  private shiftMax = 0;
  private shiftCount = 0;

  // summary scratch (one sorted copy at a time)
  private readonly scratch = new Float32Array(PERF_FRAMES);

  constructor(
    private engine: Engine,
    private physics: Physics,
    private env: PerfEnv,
    enabled = false,
  ) {
    this.enabled = enabled;
    if (enabled) this.observeLoaf();
  }

  /** ?perf / ?perfhud / ?debug switch recording on from the first frame. */
  static fromUrl(search: string = typeof location !== 'undefined' ? location.search : ''): boolean {
    const p = new URLSearchParams(search);
    return p.has('perf') || p.has('perfhud') || p.has('debug');
  }

  start(): void {
    if (!this.enabled) this.reset();
    this.enabled = true;
    this.observeLoaf();
  }

  stop(): void {
    this.enabled = false;
  }

  /** New measurement window: empties the rings (frames, systems, counters) and the hitch list. */
  reset(): void {
    this.head = 0;
    this.count = 0;
    this.sysHead = 0;
    this.sysCount = 0;
    this.acc.fill(0);
    this.physAcc = 0;
    this.cHead = 0;
    this.cCount = 0;
    this.sampleTick = SAMPLE_EVERY - 1; // sample on the next frame
    this.heapStart = -1;
    this.recHead = 0;
    this.recCount = 0;
    this.hitchCount = 0;
    this.lastHitchAt = -1;
    this.resetAt = performance.now();
  }

  // ─────────────────────────────── recording (hot path) ───────────────────────────────
  /** Stable index of a system / span name (registered on first use). Over the cap everything goes to "other". */
  id(name: string): number {
    let i = this.index.get(name);
    if (i !== undefined) return i;
    if (this.names.length < MAX_SYS - 1) {
      i = this.names.length;
      this.names.push(name);
    } else {
      i = MAX_SYS - 1;
      if (this.names.length < MAX_SYS) this.names.push('other');
    }
    this.index.set(name, i);
    return i;
  }

  /** EventTimer: the owner id of whoever subscribes now (-1 = nobody known). */
  current(): number {
    return this.owner ? this.id(this.owner) : -1;
  }

  /** The name behind an id() index. */
  nameOf(id: number): string {
    return this.names[id] ?? '?';
  }

  /**
   * Z02: from now on time goes to owner `id` (exclusive: the owner that was running is paused) until leave().
   * Returns false (and does nothing) while recording is off: call leave() only when it returned true.
   */
  enter(id: number): boolean {
    if (!this.enabled || this.depth >= MAX_DEPTH) return false;
    const now = performance.now();
    if (this.cur >= 0) this.acc[this.cur] += now - this.segT0;
    this.stackId[this.depth] = this.cur;
    this.stackOwner[this.depth] = this.owner;
    this.depth++;
    this.cur = id;
    this.owner = this.names[id] ?? this.owner;
    this.segT0 = now;
    return true;
  }

  /** Z02: back to the owner that ran before the matching enter(). */
  leave(): void {
    if (this.depth <= 0) return;
    const now = performance.now();
    if (this.cur >= 0) this.acc[this.cur] += now - this.segT0;
    this.depth--;
    this.cur = this.stackId[this.depth];
    this.owner = this.stackOwner[this.depth];
    this.segT0 = now;
  }

  /** Run `fn` as `owner` (timed while recording, draw-call owner always). Allocates a closure: not per frame. */
  run<T>(owner: string, fn: () => T): T {
    const timed = this.enabled && this.enter(this.id(owner));
    const prev = this.owner;
    if (!timed) this.owner = owner;
    try {
      return fn();
    } finally {
      if (timed) this.leave();
      else this.owner = prev;
    }
  }

  /** Inclusive add of `now - t0` to `name` (Z01 API; Game itself uses enter / leave). */
  sys(name: string, t0: number): void {
    const i = this.index.get(name) ?? this.id(name);
    this.acc[i] += performance.now() - t0;
  }

  /** Span API for features (sub-timings inside a system): `const id = perf.id('terrain.upload')` once, then
   * `perf.begin(id); …; perf.end(id)` (both no-ops while disabled). Spans show up in `systems` like systems. */
  begin(id: number): void {
    if (this.enabled) {
      this.spanT0[id] = performance.now();
      this.isSpan[id] = 1;
    }
  }

  end(id: number): void {
    if (this.enabled) this.acc[id] += performance.now() - this.spanT0[id];
  }

  /** Game.fixed: one physics.step() took `now - t0`. */
  physicsStep(t0: number): void {
    this.physAcc += performance.now() - t0;
  }

  /** Z02 · a labelled moment (explosion, origin shift, become, spawn…): hitch records list the last ones before them.
   * Labels are interned (≤ 256 distinct, then "other"): pass stable strings, not ones with numbers in them. */
  mark(label: string): void {
    let id = this.markIndex.get(label);
    if (id === undefined) {
      if (this.markLabels.length < MARK_LABELS - 1) {
        id = this.markLabels.length;
        this.markLabels.push(label);
      } else {
        id = MARK_LABELS - 1;
        if (this.markLabels.length < MARK_LABELS) this.markLabels.push('other');
      }
      this.markIndex.set(label, id);
    }
    const h = this.mkHead;
    this.mkId[h] = id;
    this.mkT[h] = performance.now();
    this.mkHead = (h + 1) % MARK_RING;
    if (this.mkCount < MARK_RING) this.mkCount++;
  }

  /** The last `n` marks, newest first: "label -ago ms" (debug readers; allocates). */
  marks(n = 12): string[] {
    const out: string[] = [];
    const now = performance.now();
    for (let k = 0; k < Math.min(n, this.mkCount); k++) {
      const i = (this.mkHead - 1 - k + MARK_RING * 2) % MARK_RING;
      out.push(`${this.markLabels[this.mkId[i]]} -${Math.round(now - this.mkT[i])}ms`);
    }
    return out;
  }

  /** Z02: Origin reports every shift's cost (ms: core part + listeners). */
  originShift(ms: number): void {
    this.shiftLast = ms;
    if (ms > this.shiftMax) this.shiftMax = ms;
    this.shiftCount++;
  }

  /** Z02 · auto-marks on the big moments (Game calls it once). */
  watch(events: EventBus<GameEvents>): void {
    events.on('explosion', () => this.mark('explosion'));
    events.on('planeExplosion', (e) => this.mark(`plane:${e.kind}`));
    events.on('modeChanged', (e) => this.mark(`mode:${e.mode}`));
    events.on('carReset', () => this.mark('carReset'));
    events.on('controlChanged', (e) => this.mark(`become:${e.id}`));
    events.on('stateChanged', (e) => this.mark(`state:${e.to}`));
  }

  /**
   * Engine.tick, first thing of a tick while recording: the rAF interval that just ended (`rawMs`) measured the
   * PREVIOUS tick's work (pushed by frame()), so a hitch is detected and attributed here, with the counter deltas over
   * that interval.
   */
  tickStart(rawMs: number): void {
    const now = performance.now();
    const info = this.engine.renderer.info;
    const programs = (info as { programs?: unknown[] | null }).programs?.length ?? 0;
    const geos = info.memory.geometries;
    const texs = info.memory.textures;
    const mem = (performance as HeapPerf).memory;
    const heap = mem ? mem.usedJSHeapSize : -1;
    const dProg = programs - this.tsPrograms;
    const dGeo = geos - this.tsGeos;
    const dTex = texs - this.tsTex;
    const dHeap = heap >= 0 && this.tsHeap >= 0 ? (heap - this.tsHeap) / 1048576 : 0;
    this.tsPrograms = programs;
    this.tsGeos = geos;
    this.tsTex = texs;
    this.tsHeap = heap;
    const covNow = this.coveredFn !== null && this.coveredFn();
    this.covThis = covNow && this.covPrev ? 1 : 0; // covered at both ends of the interval that just ended
    this.covPrev = covNow;
    const ok = this.pushed && this.count > 0;
    this.pushed = false;
    if (this.loopStart < 0) this.loopStart = now;
    if (!ok) return;
    if (this.mobile === null) this.mobile = this.env.quality().mobile;
    const cfg = CONFIG.perf;
    const thr = this.mobile ? cfg.hitchMobileMs : cfg.hitchMs;
    const hitch = rawMs > thr && rawMs - this.ema > thr * cfg.hitchRelative && now - this.loopStart > cfg.hitchWarmupS * 1000;
    this.ema += (Math.min(rawMs, this.ema + thr) - this.ema) * 0.05;
    if (hitch) this.record(rawMs, now, dProg, dGeo, dTex, dHeap, programs);
  }

  /** Engine.tick: push one frame (ms values) into the rings. */
  frame(frameMs: number, fixedMs: number, fixedSteps: number, updateMs: number, renderMs: number, calls: number, tris: number): void {
    const h = this.head;
    this.frameMs[h] = frameMs;
    this.fixedMs[h] = fixedMs;
    this.updateMs[h] = updateMs;
    this.renderMs[h] = renderMs;
    this.jsMs[h] = fixedMs + updateMs + renderMs;
    this.physicsMs[h] = this.physAcc;
    this.steps[h] = fixedSteps;
    this.calls[h] = calls;
    this.tris[h] = tris;
    this.covered[h] = this.covThis;
    this.physAcc = 0;
    this.head = (h + 1) % PERF_FRAMES;
    if (this.count < PERF_FRAMES) this.count++;
    this.frameNo++;
    this.pushed = true;
    // systems: this frame's accumulators → their rings (an owner still running across the frame edge — none in
    // practice — keeps accumulating from now)
    if (this.cur >= 0) {
      const now = performance.now();
      this.acc[this.cur] += now - this.segT0;
      this.segT0 = now;
    }
    const n = this.names.length;
    const base = this.sysHead * MAX_SYS;
    const ring = this.sysRing;
    const acc = this.acc;
    for (let i = 0; i < n; i++) {
      ring[base + i] = acc[i];
      acc[i] = 0;
    }
    this.sysHead = (this.sysHead + 1) % PERF_SYS_FRAMES;
    if (this.sysCount < PERF_SYS_FRAMES) this.sysCount++;
    if (++this.sampleTick >= SAMPLE_EVERY) {
      this.sampleTick = 0;
      this.sample();
    }
  }

  /** Fill the next hitch record from the previous tick's ring entries (no allocation unless programs compiled). */
  private record(ms: number, now: number, dProg: number, dGeo: number, dTex: number, dHeap: number, programs: number): void {
    const r = this.rec[this.recHead];
    this.recHead = (this.recHead + 1) % HITCH_RING;
    if (this.recCount < HITCH_RING) this.recCount++;
    this.hitchCount++;
    this.lastHitchAt = now;
    const i = (this.head - 1 + PERF_FRAMES) % PERF_FRAMES;
    r.frame = this.frameNo;
    r.at = now;
    r.ms = ms;
    r.jsMs = this.jsMs[i];
    r.renderMs = this.renderMs[i];
    r.physicsMs = this.physicsMs[i];
    r.fixedSteps = this.steps[i];
    r.programsDelta = dProg;
    r.geometriesDelta = dGeo;
    r.texturesDelta = dTex;
    r.heapDelta = dHeap;
    // top 3 owners (exclusive) + the biggest span of that tick
    const base = ((this.sysHead - 1 + PERF_SYS_FRAMES) % PERF_SYS_FRAMES) * MAX_SYS;
    const n = this.names.length;
    r.topN = 0;
    r.topMs[0] = r.topMs[1] = r.topMs[2] = 0;
    r.spanName = '';
    r.spanMs = 0;
    for (let k = 0; k < n; k++) {
      const v = this.sysRing[base + k];
      if (v <= 0.05) continue;
      if (this.isSpan[k]) {
        if (v > r.spanMs) {
          r.spanMs = v;
          r.spanName = this.names[k];
        }
        continue;
      }
      let slot = r.topN < 3 ? r.topN : -1;
      if (slot < 0) {
        if (v <= r.topMs[2]) continue;
        slot = 2;
      } else r.topN++;
      // insertion into the sorted top 3
      while (slot > 0 && r.topMs[slot - 1] < v) {
        r.topMs[slot] = r.topMs[slot - 1];
        r.topName[slot] = r.topName[slot - 1];
        slot--;
      }
      r.topMs[slot] = v;
      r.topName[slot] = this.names[k];
    }
    // the marks of the 3 s before
    r.markN = 0;
    for (let k = 0; k < this.mkCount && r.markN < MARKS_PER_HITCH; k++) {
      const m = (this.mkHead - 1 - k + MARK_RING * 2) % MARK_RING;
      const ago = now - this.mkT[m];
      if (ago > MARK_WINDOW_MS) break;
      r.markId[r.markN] = this.mkId[m];
      r.markAgo[r.markN] = ago;
      r.markN++;
    }
    // classification (spec order): shader → GC → physics catch-up → uploads → render → outside JS → the top owner
    const cfg = CONFIG.perf;
    r.severe = ms > (this.mobile ? cfg.severeMobileMs : cfg.severeMs);
    r.covered = this.covThis === 1;
    r.programs = null;
    r.programIds = null;
    r.owners = null;
    r.loafMs = 0;
    r.layoutMs = 0;
    r.scripts = null;
    if (dProg > 0) {
      r.kind = 'shader';
      this.newPrograms(r, dProg, programs);
    } else if (dHeap < -1) r.kind = 'gc';
    else if (r.fixedSteps >= 3) r.kind = 'physics';
    else if ((dGeo > 0 || dTex > 0) && r.renderMs > r.jsMs * 0.5) r.kind = 'upload';
    else if (r.renderMs > r.jsMs * 0.6 && r.renderMs > ms * 0.4) r.kind = 'render';
    else if (r.jsMs < ms * 0.4) r.kind = 'browser';
    else r.kind = 'system';
  }

  /** Shader hitch: the names + ids of the programs created over the interval (the newest entries of info.programs). */
  private newPrograms(r: HitchRec, dProg: number, total: number): void {
    const list = (this.engine.renderer.info as { programs?: { id: number; name?: string; type?: string }[] | null }).programs;
    if (!list) return;
    const names: string[] = [];
    const ids: number[] = [];
    for (let k = Math.max(0, total - Math.min(dProg, 8)); k < total && k < list.length; k++) {
      const p = list[k];
      names.push(p.name || p.type || '?');
      ids.push(p.id);
    }
    r.programs = names;
    r.programIds = ids;
    this.resolveNeeded = true;
  }

  /** Long Animation Frames (Chrome 123+): attach script attribution to the hitch record whose interval it covers. */
  private observeLoaf(): void {
    if (this.loaf || typeof PerformanceObserver === 'undefined') return;
    try {
      if (!PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')) return;
      this.loaf = new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as LoafEntry[]) this.attachLoaf(e);
      });
      this.loaf.observe({ type: 'long-animation-frame', buffered: false });
    } catch {
      this.loaf = null;
    }
  }

  private attachLoaf(e: LoafEntry): void {
    if (!this.enabled || !this.recCount) return;
    const end = e.startTime + e.duration;
    for (let k = 0; k < Math.min(this.recCount, 8); k++) {
      const r = this.rec[(this.recHead - 1 - k + HITCH_RING * 2) % HITCH_RING];
      // the hitch interval [at - ms, at] overlaps the long frame
      if (e.startTime > r.at + 4 || end < r.at - r.ms - 4) continue;
      if (r.loafMs >= e.duration) return;
      r.loafMs = Math.round(e.duration);
      r.layoutMs = e.styleAndLayoutStart && e.styleAndLayoutStart > 0 ? Math.max(0, Math.round(end - e.styleAndLayoutStart)) : 0;
      const scripts = (e.scripts ?? []).slice().sort((a, b) => b.duration - a.duration).slice(0, 3);
      r.scripts = scripts.map((s) => ({
        fn: s.sourceFunctionName || '(anonymous)',
        src: `${shortUrl(s.sourceURL ?? '')}${s.sourceCharPosition !== undefined && s.sourceCharPosition >= 0 ? ':' + s.sourceCharPosition : ''}`,
        ms: Math.round(s.duration),
        invoker: s.invoker ?? '',
      }));
      return;
    }
  }

  /** Shader records: which owners' objects use the new programs (one scene walk, on read, cached in the record). */
  private resolveOwners(): void {
    if (!this.resolveNeeded) return;
    this.resolveNeeded = false;
    const want = new Map<number, Set<string>>();
    for (let k = 0; k < this.recCount; k++) {
      const r = this.rec[k];
      if (r.programIds && !r.owners) for (const id of r.programIds) want.set(id, new Set());
    }
    if (!want.size) return;
    const props = this.engine.renderer.properties;
    this.engine.scene.traverse((o) => {
      const mat = (o as THREE.Mesh).material;
      if (!mat) return;
      for (const m of Array.isArray(mat) ? mat : [mat]) {
        const vs = materialVariantsOf(m); // Z02-b: the programs of its main-pass variants count too
        for (let i = -1; i < vs.length; i++) {
          const prog = (props.get(i < 0 ? m : vs[i]) as { currentProgram?: { id: number } }).currentProgram;
          const set = prog ? want.get(prog.id) : undefined;
          if (set && set.size < 4) set.add(ownerOf(o));
        }
      }
    });
    for (let k = 0; k < this.recCount; k++) {
      const r = this.rec[k];
      if (!r.programIds || r.owners) continue;
      const owners = new Set<string>();
      for (const id of r.programIds) for (const o of want.get(id) ?? []) owners.add(o);
      r.owners = owners.size ? [...owners] : ['(not in the scene)'];
    }
  }

  /** Z02 (PerfHud): the frame number of the k-th newest hitch record, -1 when there is none (no allocation). */
  hitchFrame(k: number): number {
    if (k >= this.recCount) return -1;
    return this.rec[(this.recHead - 1 - k + HITCH_RING * 2) % HITCH_RING].frame;
  }

  /** Z02: the newest hitch record (a copy) or null. */
  newestHitch(): PerfHitch | null {
    if (!this.recCount) return null;
    return this.copy(this.rec[(this.recHead - 1 + HITCH_RING) % HITCH_RING]);
  }

  /** Z02: the hitch records of this window, newest first (copies; allocates: debug readers, not per frame). */
  get hitches(): PerfHitch[] {
    this.resolveOwners();
    const out: PerfHitch[] = [];
    for (let k = 0; k < this.recCount; k++) out.push(this.copy(this.rec[(this.recHead - 1 - k + HITCH_RING * 2) % HITCH_RING]));
    return out;
  }

  private copy(r: HitchRec): PerfHitch {
    const top: [string, number][] = [];
    for (let k = 0; k < r.topN; k++) top.push([r.topName[k], r2(r.topMs[k])]);
    const marks: string[] = [];
    for (let k = 0; k < r.markN; k++) marks.push(`${this.markLabels[r.markId[k]] ?? '?'} -${Math.round(r.markAgo[k])}ms`);
    const h: PerfHitch = {
      frame: r.frame,
      at: r2(r.at / 1000),
      ms: r1(r.ms),
      jsMs: r1(r.jsMs),
      renderMs: r1(r.renderMs),
      physicsMs: r1(r.physicsMs),
      fixedSteps: r.fixedSteps,
      top,
      programsDelta: r.programsDelta,
      geometriesDelta: r.geometriesDelta,
      texturesDelta: r.texturesDelta,
      heapDelta: r1(r.heapDelta),
      marks,
      kind: r.kind,
      culprit: '',
      severe: r.severe,
      covered: r.covered,
    };
    if (r.spanName) h.span = [r.spanName, r2(r.spanMs)];
    if (r.programs) h.programs = r.programs.slice();
    if (r.owners) h.owners = r.owners.slice();
    if (r.loafMs) {
      h.loafMs = r.loafMs;
      h.layoutMs = r.layoutMs;
      if (r.scripts) h.scripts = r.scripts.map((s) => ({ ...s }));
    }
    h.culprit = culpritOf(h);
    return h;
  }

  /** Counters: bodies, awake bodies, colliders, programs, geometries, textures, heap (every 30 frames). */
  private sample(): void {
    const c = this.cHead;
    const w = this.physics.world;
    let bodies = 0;
    let colliders = 0;
    this.awakeN = 0;
    if (w) {
      try {
        bodies = w.bodies.len();
        colliders = w.colliders.len();
        w.islands.forEachActiveRigidBodyHandle(this.countAwake);
      } catch {
        /* world being rebuilt */
      }
    }
    const info = this.engine.renderer.info;
    const heap = (performance as HeapPerf).memory;
    const mb = heap ? heap.usedJSHeapSize / 1048576 : -1;
    if (this.heapStart < 0 && mb >= 0) this.heapStart = mb;
    this.cBodies[c] = bodies;
    this.cAwake[c] = this.awakeN;
    this.cColliders[c] = colliders;
    this.cPrograms[c] = (info as { programs?: unknown[] | null }).programs?.length ?? 0;
    this.cGeometries[c] = info.memory.geometries;
    this.cTextures[c] = info.memory.textures;
    this.cHeap[c] = mb;
    this.cHead = (c + 1) % SAMPLES;
    if (this.cCount < SAMPLES) this.cCount++;
  }

  // ─────────────────────────────── draw-call owners ───────────────────────────────
  /** Tag every object added straight to the scene or the camera with the owner running at that moment. */
  tagAdds(...parents: THREE.Object3D[]): void {
    if (this.tagged) return;
    this.tagged = true;
    const perf = this;
    for (const parent of parents) {
      const add = parent.add;
      parent.add = function (this: THREE.Object3D, ...objs: THREE.Object3D[]) {
        for (const o of objs) if (o && o.userData && o.userData.perfOwner === undefined) o.userData.perfOwner = perf.owner || 'untagged';
        const cap = perf.capture;
        if (cap) for (const o of objs) if (o && o.parent !== this) cap.push(o);
        return add.apply(this, objs);
      } as typeof parent.add;
    }
  }

  /**
   * ONE extra render (debug / perf scripts only, ~1 frame of cost) with renderer.renderBufferDirect wrapped: draw
   * calls and triangles per owner (main + shadow pass), most draws first. Z03's drawAudit grows from this.
   */
  drawOwners(): PerfDrawOwner[] {
    type RBD = (camera: unknown, scene: unknown, geometry: unknown, material: unknown, object: THREE.Object3D, group: unknown) => void;
    const r = this.engine.renderer as unknown as { renderBufferDirect: RBD; info: THREE.WebGLInfo };
    const orig = r.renderBufferDirect;
    const info = r.info.render;
    const map = new Map<string, PerfDrawOwner>();
    r.renderBufferDirect = function (this: unknown, camera: unknown, scene: unknown, geometry: unknown, material: unknown, object: THREE.Object3D, group: unknown) {
      const t0 = info.triangles;
      orig.call(this, camera, scene, geometry, material, object, group);
      const key = ownerOf(object);
      let e = map.get(key);
      if (!e) map.set(key, (e = { owner: key, draws: 0, tris: 0, shadow: 0 }));
      e.draws++;
      e.tris += info.triangles - t0;
      if (scene === null) e.shadow++;
    };
    try {
      this.engine.render(0);
    } finally {
      r.renderBufferDirect = orig;
    }
    return [...map.values()].sort((a, b) => b.draws - a.draws || b.tris - a.tris);
  }

  // ─────────────────────────────── reading ───────────────────────────────
  /** The value `back` frames ago (0 = last frame) of one of the frame rings. */
  last(ring: Float32Array | Uint8Array, back = 0): number {
    if (back >= this.count) return 0;
    return ring[(this.head - 1 - back + PERF_FRAMES * 2) % PERF_FRAMES];
  }

  private stat(ring: Float32Array): PerfStat {
    const n = this.count;
    if (!n) return { p50: 0, p95: 0, p99: 0, max: 0, avg: 0 };
    const s = this.scratch.subarray(0, n);
    s.set(n === PERF_FRAMES ? ring : ring.subarray(0, n)); // the ring fills from 0, so the first n are the window
    s.sort();
    let sum = 0;
    for (let i = 0; i < n; i++) sum += s[i];
    return { p50: r2(pct(s, 0.5)), p95: r2(pct(s, 0.95)), p99: r2(pct(s, 0.99)), max: r2(s[n - 1]), avg: r2(sum / n) };
  }

  /** Numbers of the last `n` frames (≤ the window) without resetting it: the bench's own result card. */
  recent(n: number): PerfRecent {
    const N = Math.max(0, Math.min(Math.floor(n), this.count));
    const out: PerfRecent = { frames: N, seconds: 0, fps: 0, p95FrameMs: 0, maxFrameMs: 0, over33: 0, p95JsMs: 0, p95Calls: 0, maxCalls: 0, maxTris: 0 };
    if (!N) return out;
    const s = this.scratch.subarray(0, N);
    const take = (ring: Float32Array) => {
      for (let i = 0; i < N; i++) s[i] = this.last(ring, i);
      s.sort();
      return s;
    };
    let secs = 0;
    for (let i = 0; i < N; i++) {
      const ms = this.last(this.frameMs, i);
      secs += ms / 1000;
      if (ms > 33.4) out.over33++;
      if (ms > out.maxFrameMs) out.maxFrameMs = ms;
      const c = this.last(this.calls, i);
      if (c > out.maxCalls) out.maxCalls = c;
      const t = this.last(this.tris, i);
      if (t > out.maxTris) out.maxTris = t;
    }
    out.seconds = r2(secs);
    out.fps = secs > 0 ? r1(N / secs) : 0;
    out.maxFrameMs = r1(out.maxFrameMs);
    out.p95FrameMs = r1(pct(take(this.frameMs), 0.95));
    out.p95JsMs = r2(pct(take(this.jsMs), 0.95));
    out.p95Calls = Math.round(pct(take(this.calls), 0.95));
    return out;
  }

  /** p50 / p95 / max / avg of every system registered with id() (last 240 frames; 0 = too cheap to see at the
   * browser's timer resolution), highest p95 first. */
  systemStats(): PerfSystemStat[] {
    const n = this.sysCount;
    const out: PerfSystemStat[] = [];
    if (!n) return out;
    const s = this.scratch.subarray(0, n);
    for (let i = 0; i < this.names.length; i++) {
      let sum = 0;
      for (let f = 0; f < n; f++) {
        const v = this.sysRing[f * MAX_SYS + i];
        s[f] = v;
        sum += v;
      }
      s.sort();
      out.push({ name: this.names[i], p50: r3(pct(s, 0.5)), p95: r3(pct(s, 0.95)), max: r3(s[n - 1]), avg: r3(sum / n) });
    }
    out.sort((a, b) => b.p95 - a.p95 || b.avg - a.avg);
    return out;
  }

  counters(): PerfCounters {
    const n = this.cCount;
    const lastI = (this.cHead - 1 + SAMPLES) % SAMPLES;
    const max = (a: Float32Array) => {
      let m = 0;
      for (let i = 0; i < n; i++) if (a[i] > m) m = a[i];
      return m;
    };
    const heapNow = n ? this.cHeap[lastI] : -1;
    let heapMax = -1;
    for (let i = 0; i < n; i++) if (this.cHeap[i] > heapMax) heapMax = this.cHeap[i];
    const has = heapNow >= 0;
    return {
      bodies: n ? this.cBodies[lastI] : 0,
      bodiesMax: max(this.cBodies),
      awake: n ? this.cAwake[lastI] : 0,
      awakeMax: max(this.cAwake),
      colliders: n ? this.cColliders[lastI] : 0,
      programs: n ? this.cPrograms[lastI] : 0,
      programsMax: max(this.cPrograms),
      geometries: n ? this.cGeometries[lastI] : 0,
      textures: n ? this.cTextures[lastI] : 0,
      heapMB: has ? r1(heapNow) : null,
      heapStartMB: has && this.heapStart >= 0 ? r1(this.heapStart) : null,
      heapMaxMB: has ? r1(heapMax) : null,
      heapGrowthMB: has && this.heapStart >= 0 ? r1(heapNow - this.heapStart) : null,
      matFamilies: materialVariantStats.families,
      matVariants: materialVariantStats.variants,
      matDoublePass: materialVariantStats.doublePass,
      matShadow: materialVariantStats.shadowFamilies,
      matAlphaMixed: materialVariantStats.alphaMixed,
      shadowSubs: shadowDepthStats.substitutes,
    };
  }

  /** The whole measurement window as numbers (gca.perf(), scripts/perf/suite.mjs). Allocates: never per frame. */
  summary(): PerfSummary {
    const n = this.count;
    let secs = 0;
    let over33 = 0;
    let over50 = 0;
    let over100 = 0;
    for (let i = 0; i < n; i++) {
      const ms = this.frameMs[i];
      secs += ms / 1000;
      if (ms > 33.4) over33++;
      if (ms > 50) over50++;
      if (ms > 100) over100++;
    }
    const q = this.env.quality();
    const st = this.engine.stats;
    return {
      enabled: this.enabled,
      frames: n,
      seconds: r2(secs),
      fps: secs > 0 ? r1(n / secs) : 0,
      frameMs: this.stat(this.frameMs),
      jsMs: this.stat(this.jsMs),
      fixedMs: this.stat(this.fixedMs),
      physicsMs: this.stat(this.physicsMs),
      updateMs: this.stat(this.updateMs),
      renderMs: this.stat(this.renderMs),
      fixedSteps: this.stat(this.steps),
      calls: this.stat(this.calls),
      tris: this.stat(this.tris),
      over33,
      over50,
      over100,
      over33Per60s: secs > 0 ? r1((over33 * 60) / secs) : 0,
      systems: this.systemStats(),
      counters: this.counters(),
      hitches: this.hitches,
      hitchCount: this.hitchCount,
      originShift: { last: r2(this.shiftLast), max: r2(this.shiftMax), count: this.shiftCount },
      quality: q.level,
      mobile: q.mobile,
      gpu: q.gpu,
      renderScale: st.renderScale,
      pixelRatio: r2(st.pixelRatio),
      sinceReset: r1((performance.now() - this.resetAt) / 1000),
    };
  }

  /** The newest hitch records as table lines (the `perf hitches` command, the debug panel). */
  hitchLines(n = 20): string[] {
    const list = this.hitches.slice(0, n);
    if (!list.length) return [this.enabled ? 'no hitches in this window' : 'perf off ("perf start")'];
    return list.map((h) => hitchLine(h));
  }

  /** A few readable lines (the `perf` command, the debug panel). */
  text(top = 8): string {
    if (!this.count) return this.enabled ? 'perf: recording, no frames yet' : 'perf: off ("perf start" or ?perf)';
    const s = this.summary();
    const c = s.counters;
    const lines = [
      `perf ${s.enabled ? 'on' : 'off'} · ${s.frames} frames / ${s.seconds} s · ${s.fps} fps · q ${s.quality}${s.mobile ? ' (mobile)' : ''}`,
      `frame p50 ${s.frameMs.p50} p95 ${s.frameMs.p95} max ${s.frameMs.max} ms · >33 ms ${s.over33} (${s.over33Per60s}/min) · >50 ms ${s.over50}`,
      `js p95 ${s.jsMs.p95} ms (fixed ${s.fixedMs.p95} · physics ${s.physicsMs.p95} · update ${s.updateMs.p95} · render ${s.renderMs.p95}) · steps p95 ${s.fixedSteps.p95}`,
      `calls p95 ${Math.round(s.calls.p95)} max ${Math.round(s.calls.max)} · tris p95 ${(s.tris.p95 / 1000).toFixed(0)}k max ${(s.tris.max / 1000).toFixed(0)}k`,
      `bodies ${c.bodies} (awake ${c.awake}, max ${c.awakeMax}) · colliders ${c.colliders} · programs ${c.programs} · geo ${c.geometries} · tex ${c.textures}${c.heapMB !== null ? ` · heap ${c.heapMB} MB (Δ ${c.heapGrowthMB ?? '?'})` : ''}`,
      `top systems p95 ms: ${s.systems.slice(0, top).map((x) => `${x.name} ${x.p95}`).join(' · ') || '-'}`,
      `hitches ${s.hitchCount}${s.hitches.length ? ` (severe ${s.hitches.filter((h) => h.severe).length}) · last: ${s.hitches[0].ms} ms ${s.hitches[0].culprit}` : ''}${s.originShift.count ? ` · origin shift last ${s.originShift.last} max ${s.originShift.max} ms` : ''}`,
    ];
    return lines.join('\n');
  }
}

/** One readable line per hitch: "84 ms SHADER shader ×2 MeshStandardMaterial (fx) · js 12 r 70 · marks explosion -40ms". */
export function hitchLine(h: PerfHitch): string {
  const d = [h.programsDelta ? `prog +${h.programsDelta}` : '', h.geometriesDelta ? `geo ${sign(h.geometriesDelta)}` : '', h.texturesDelta ? `tex ${sign(h.texturesDelta)}` : '', Math.abs(h.heapDelta) >= 0.5 ? `heap ${sign(h.heapDelta)} MB` : ''].filter(Boolean).join(' ');
  return `${String(h.ms).padStart(5)} ms ${h.severe ? '!' : ' '} ${h.kind.toUpperCase().padEnd(7)} ${h.culprit} · js ${h.jsMs} r ${h.renderMs} ph ${h.physicsMs}×${h.fixedSteps}${d ? ' · ' + d : ''}${h.marks.length ? ' · ' + h.marks.slice(0, 3).join(', ') : ''}${h.covered ? ' · behind the fade' : ''}`;
}

/** The culprit line of a record (by kind). */
function culpritOf(h: PerfHitch): string {
  const top = h.top[0];
  const topText = top ? `${top[0]} ${Math.round(top[1])} ms` : 'nothing timed';
  switch (h.kind) {
    case 'shader':
      return `shader ×${h.programsDelta}${h.programs?.length ? ' ' + uniq(h.programs).slice(0, 3).join(', ') : ''}${h.owners?.length ? ` (${h.owners.join(', ')})` : ''}`;
    case 'gc':
      return `GC ${h.heapDelta} MB${top ? ` (busiest: ${topText})` : ''}`;
    case 'physics': {
      // the busiest owner that is not the physics step itself (its ms are already in the line)
      const o = h.top.find((t) => t[0] !== 'physics');
      return `physics catch-up ×${h.fixedSteps} steps (physics ${Math.round(h.physicsMs)} ms${o ? `, then ${o[0]} ${Math.round(o[1])} ms` : ''})`;
    }
    case 'upload':
      return `GPU upload${h.geometriesDelta > 0 ? ` +${h.geometriesDelta} geo` : ''}${h.texturesDelta > 0 ? ` +${h.texturesDelta} tex` : ''} (render ${Math.round(h.renderMs)} ms)`;
    case 'render':
      return `render ${Math.round(h.renderMs)} ms${h.span ? ` (${h.span[0]} ${Math.round(h.span[1])} ms)` : ''}`;
    case 'browser': {
      const s = h.scripts?.[0];
      return `outside the game loop ${Math.round(h.ms - h.jsMs)} ms${h.layoutMs ? ` · layout ${h.layoutMs} ms` : ''}${s ? ` · ${s.fn} ${s.ms} ms` : ' (GC / GPU / browser)'}`;
    }
    default:
      return `${topText}${h.span ? ` (${h.span[0]} ${Math.round(h.span[1])} ms)` : ''}`;
  }
}

function uniq(a: string[]): string[] {
  return [...new Set(a)];
}

function sign(v: number): string {
  return v > 0 ? `+${v}` : String(v);
}

function shortUrl(u: string): string {
  const q = u.split('?')[0];
  return q.slice(q.lastIndexOf('/') + 1) || q;
}

/** userData.owner (Z03) or perfOwner of the nearest tagged ancestor; untagged = the top-level object's name / type. */
function ownerOf(o: THREE.Object3D | null): string {
  let x = o;
  let below: THREE.Object3D | null = null;
  while (x) {
    const u = x.userData;
    if (u) {
      if (typeof u.owner === 'string' && u.owner) return u.owner;
      if (typeof u.perfOwner === 'string' && u.perfOwner !== 'untagged') return u.perfOwner;
    }
    if ((x as THREE.Scene).isScene) {
      const t = below ?? x;
      const geo = (o as THREE.Mesh | null)?.geometry?.type ?? '';
      return `untagged:${t.name || t.type}${geo ? '/' + geo : ''}`;
    }
    below = x;
    x = x.parent;
  }
  return 'postfx'; // full-screen passes and other meshes outside the scene graph
}

function pct(sorted: Float32Array, q: number): number {
  const n = sorted.length;
  if (!n) return 0;
  return sorted[Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1))];
}
const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;
