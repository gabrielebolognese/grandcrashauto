import type * as THREE from 'three';
import type { Engine } from './Engine';
import type { Physics } from './Physics';

/**
 * Z01 · `ctx.perf`: the measuring tape. Owner: T1 (core).
 *
 *  - Off by default (zero cost: one boolean check per system call). On with `?perf`, `?perfhud`, `?debug`,
 *    `perf start` (gca command) or `ctx.perf.start()`.
 *  - Every frame (Engine.tick): real frame time, JS time (fixed + update + render submit), fixed steps, physics step,
 *    update, render submit, draw calls, triangles, in a 1200-frame ring of preallocated Float32Arrays.
 *  - Per system / feature ms (Game.guard → `sys(name, t0)`) and `begin(id)/end(id)` spans in a 240-frame ring each
 *    (one flat Float32Array, index table, no allocation per frame).
 *  - Counters every 30 frames: rigid bodies, awake bodies, colliders, shader programs, geometries, textures, JS heap.
 *  - `summary()` = p50 / p95 / p99 numbers (sorted copy into one scratch array), per-system p95 table, counters, hitch
 *    counts. `reset()` starts a new measurement window (scripts/perf/suite.mjs: warm up, reset, measure, summary).
 *  - Z02 extends it (hitch records, marks): `hitches` is the list it fills.
 */

export const PERF_FRAMES = 1200;
export const PERF_SYS_FRAMES = 240;
const MAX_SYS = 160;
const SAMPLE_EVERY = 30;
const SAMPLES = 96;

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

/** Z02 fills these (hitch hunter): one record per frame over 33 ms with its attribution. */
export interface PerfHitch {
  frame: number;
  ms: number;
  jsMs: number;
  renderMs: number;
  physicsMs: number;
  fixedSteps: number;
  top: [string, number][];
  kind?: string;
  marks?: string[];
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
  hitches: PerfHitch[];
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

export class Perf {
  /** Recording on/off. Game / Engine check it before every measurement. */
  enabled: boolean;
  /**
   * Who runs right now (Game.guard while recording, every init, registered agent commands, spawns): objects added to
   * the scene / camera get it as `userData.perfOwner` (drawOwners). Z03's `userData.owner` convention wins over it.
   */
  owner = '';
  private tagged = false;
  /** Z02: hitch records (filled by the hitch hunter). */
  readonly hitches: PerfHitch[] = [];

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
  private readonly sysRing = new Float32Array(MAX_SYS * PERF_SYS_FRAMES);
  private sysHead = 0;
  private sysCount = 0;
  /** physics.step() ms accumulated over this frame's fixed steps. */
  private physAcc = 0;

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

  // summary scratch (one sorted copy at a time)
  private readonly scratch = new Float32Array(PERF_FRAMES);

  constructor(
    private engine: Engine,
    private physics: Physics,
    private env: PerfEnv,
    enabled = false,
  ) {
    this.enabled = enabled;
  }

  /** ?perf / ?perfhud / ?debug switch recording on from the first frame. */
  static fromUrl(search: string = typeof location !== 'undefined' ? location.search : ''): boolean {
    const p = new URLSearchParams(search);
    return p.has('perf') || p.has('perfhud') || p.has('debug');
  }

  start(): void {
    if (!this.enabled) this.reset();
    this.enabled = true;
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
    this.hitches.length = 0;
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

  /** Game.guard: add `now - t0` to the system's ms of this frame. */
  sys(name: string, t0: number): void {
    const i = this.index.get(name) ?? this.id(name);
    this.acc[i] += performance.now() - t0;
  }

  /** Span API for features (sub-timings inside a system): `const id = perf.id('terrain.upload')` once, then
   * `perf.begin(id); …; perf.end(id)` (both no-ops while disabled). Spans show up in `systems` like systems. */
  begin(id: number): void {
    if (this.enabled) this.spanT0[id] = performance.now();
  }

  end(id: number): void {
    if (this.enabled) this.acc[id] += performance.now() - this.spanT0[id];
  }

  /** Game.fixed: one physics.step() took `now - t0`. */
  physicsStep(t0: number): void {
    this.physAcc += performance.now() - t0;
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
    this.physAcc = 0;
    this.head = (h + 1) % PERF_FRAMES;
    if (this.count < PERF_FRAMES) this.count++;
    this.frameNo++;
    // systems: this frame's accumulators → their rings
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
  last(ring: Float32Array, back = 0): number {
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
      hitches: this.hitches.slice(),
      quality: q.level,
      mobile: q.mobile,
      gpu: q.gpu,
      renderScale: st.renderScale,
      pixelRatio: r2(st.pixelRatio),
      sinceReset: r1((performance.now() - this.resetAt) / 1000),
    };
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
    ];
    return lines.join('\n');
  }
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
