import type * as THREE from 'three';
import { gpuMemory } from '../core/gpuMemory';
import { leakWatch, type LeakSurvivor } from '../core/leakWatch';
import type { GameContext } from './contracts';
import { registerAgentCommand, registerAgentState, registry } from './registry';

/**
 * Z08 · Memory snapshots: the numbers that must plateau while playing for an hour (heap after gc, GPU objects,
 * Rapier bodies / colliders / WASM memory, scene objects, event handlers, DOM nodes, frozen bodies, registry sizes,
 * leakWatch survivors). Read by the debug panel "Memory" section, the `mem` command and scripts/perf/leak.mjs
 * (`window.__game.ctx` → `memorySnapshot` via `ctx.memory`). Everything is computed on request: no per-frame cost.
 * Owner: T1.
 */

export interface MemSnapshot {
  /** Game time (s). */
  at: number;
  /** JS heap in use (MB; Chrome, precise with --enable-precise-memory-info; exact only right after gc()). */
  heapMB: number | null;
  /** Estimated GPU memory (MB, core/gpuMemory). */
  gpuMB: number | null;
  /** Rapier's WebAssembly memory (MB; never shrinks: bodies / colliders are the proxy). */
  wasmMB: number | null;
  geometries: number;
  textures: number;
  programs: number;
  bodies: number;
  colliders: number;
  joints: number;
  /** Physics collider tags (stale ones are pruned every 30 s). */
  tags: number;
  /** Scene objects (recursive), and top-level children. */
  scene: number;
  sceneTop: number;
  /** EventBus handlers (all types). */
  events: number;
  /** DOM elements. */
  dom: number;
  /** Physics budget: tracked bodies, frozen bodies, graveyard pieces. */
  tracked: number;
  frozen: number;
  gravePieces: number;
  /** Sum of every registry's size. */
  registry: number;
  /** leakWatch: tracked (live), released-but-reachable (upper bound, no gc). */
  leakTracked: number;
  leakReleased: number;
  /** ABSOLUTE position of the local origin (where the snapshot was taken). */
  ox: number;
  oz: number;
}

export interface MemDetail {
  events: Record<string, number>;
  eventOwners: Record<string, number>;
  sceneOwners: Record<string, number>;
  registry: Record<string, number>;
  leakLabels: Record<string, number>;
}

type HeapPerf = Performance & { memory?: { usedJSHeapSize: number } };
const r1 = (v: number) => Math.round(v * 10) / 10;

/** Forced full GC when the page runs with --js-flags=--expose-gc (smoke / leak runs). False elsewhere. */
export function forceGc(): boolean {
  const g = (globalThis as { gc?: () => void }).gc;
  if (typeof g !== 'function') return false;
  try {
    g();
    g(); // objects with finalizers / weak cells need a second pass
    return true;
  } catch {
    return false;
  }
}

function countScene(root: THREE.Object3D): number {
  let n = 0;
  const stack: THREE.Object3D[] = [root];
  while (stack.length) {
    const o = stack.pop()!;
    n++;
    const ch = o.children;
    for (let i = 0; i < ch.length; i++) stack.push(ch[i]);
  }
  return n - 1; // the scene itself
}

/** One snapshot (deep: walks the scene; ~1–3 ms on a big world). Call forceGc() in a previous task for exact heap. */
export function memorySnapshot(ctx: GameContext): MemSnapshot {
  const r = ctx.engine.renderer;
  const info = r.info;
  const w = ctx.physics.world as unknown as {
    bodies?: { len(): number };
    colliders?: { len(): number };
    impulseJoints?: { len(): number };
  } | undefined;
  const mem = (performance as HeapPerf).memory;
  const wm = ctx.physics.wasmMemory;
  const s = ctx.physicsBudget.stats;
  const sizes = registry.sizes();
  let reg = 0;
  for (const k in sizes) reg += sizes[k];
  const lw = leakWatch.stats;
  let gpu: number | null = null;
  try {
    gpu = r1(gpuMemory.totalMB());
  } catch {
    gpu = null;
  }
  const off = ctx.origin.offset;
  return {
    at: r1(ctx.engine.time),
    heapMB: mem ? r1(mem.usedJSHeapSize / 1048576) : null,
    gpuMB: gpu,
    wasmMB: wm ? r1(wm.buffer.byteLength / 1048576) : null,
    geometries: info.memory.geometries,
    textures: info.memory.textures,
    programs: (info as { programs?: unknown[] | null }).programs?.length ?? 0,
    bodies: w?.bodies?.len() ?? 0,
    colliders: w?.colliders?.len() ?? 0,
    joints: w?.impulseJoints?.len() ?? 0,
    tags: ctx.physics.tagCount,
    scene: countScene(ctx.engine.scene),
    sceneTop: ctx.engine.scene.children.length,
    events: ctx.events.count(),
    dom: document.getElementsByTagName('*').length,
    tracked: s.total,
    frozen: s.frozen,
    gravePieces: s.gravePieces,
    registry: reg,
    leakTracked: lw.tracked,
    leakReleased: lw.released,
    ox: Math.round(off.x),
    oz: Math.round(off.z),
  };
}

/** Where the counts live (allocates; leak reports diff these maps to name what grew). */
export function memoryDetail(ctx: GameContext): MemDetail {
  const sceneOwners: Record<string, number> = {};
  const top = ctx.engine.scene.children;
  for (let i = 0; i < top.length; i++) {
    const o = top[i];
    const u = o.userData as { owner?: string; perfOwner?: string };
    const k = u.owner ?? u.perfOwner ?? (o.name || o.type);
    sceneOwners[k] = (sceneOwners[k] ?? 0) + 1 + countScene(o);
  }
  const perf = ctx.perf;
  return {
    events: ctx.events.countBy(),
    eventOwners: ctx.events.countByOwner((id) => perf.nameOf(id)),
    sceneOwners,
    registry: registry.sizes(),
    leakLabels: leakWatch.labels(),
  };
}

/** b − a for every numeric field (rounded). */
export function memDelta(a: MemSnapshot, b: MemSnapshot): Partial<Record<keyof MemSnapshot, number>> {
  const out: Partial<Record<keyof MemSnapshot, number>> = {};
  for (const k of Object.keys(b) as (keyof MemSnapshot)[]) {
    const x = a[k];
    const y = b[k];
    if (typeof x === 'number' && typeof y === 'number' && k !== 'at' && k !== 'ox' && k !== 'oz') out[k] = r1(y - x);
  }
  return out;
}

/** The biggest growths of a count map (b − a), biggest first. */
export function topGrowth(a: Record<string, number>, b: Record<string, number>, n = 8): [string, number][] {
  const out: [string, number][] = [];
  for (const k in b) {
    const d = b[k] - (a[k] ?? 0);
    if (d !== 0) out.push([k, d]);
  }
  for (const k in a) if (!(k in b)) out.push([k, -a[k]]);
  return out.sort((x, y) => y[1] - x[1]).slice(0, n);
}

export function snapshotLine(s: MemSnapshot): string {
  const f = (v: number | null, u = '') => (v === null ? '-' : `${v}${u}`);
  return `heap ${f(s.heapMB, ' MB')} · gpu ${f(s.gpuMB, ' MB')} · wasm ${f(s.wasmMB, ' MB')} · geo ${s.geometries} · tex ${s.textures} · programs ${s.programs} · bodies ${s.bodies} · colliders ${s.colliders} (tags ${s.tags}) · scene ${s.scene} · events ${s.events} · dom ${s.dom} · frozen ${s.frozen} · registry ${s.registry} · leakWatch ${s.leakTracked} tracked / ${s.leakReleased} released`;
}

// ─────────────────────────────── the `mem` command ───────────────────────────────
let base: { snap: MemSnapshot; detail: MemDetail } | null = null;
let installed = false;

function diffText(ctx: GameContext): string {
  if (!base) return 'no baseline: "mem base" first';
  const now = memorySnapshot(ctx);
  const d = memDelta(base.snap, now);
  const det = memoryDetail(ctx);
  const parts = Object.entries(d)
    .filter(([, v]) => v !== 0)
    .map(([k, v]) => `${k} ${v! > 0 ? '+' : ''}${v}`);
  const ev = topGrowth(base.detail.eventOwners, det.eventOwners, 6).filter(([, v]) => v > 0);
  const sc = topGrowth(base.detail.sceneOwners, det.sceneOwners, 6).filter(([, v]) => v > 0);
  const lines = [`since the baseline (${r1(now.at - base.snap.at)} s of game time): ${parts.join(' · ') || 'nothing changed'}`];
  if (ev.length) lines.push(`event handlers grew: ${ev.map(([k, v]) => `${k} +${v}`).join(' · ')}`);
  if (sc.length) lines.push(`scene objects grew: ${sc.map(([k, v]) => `${k} +${v}`).join(' · ')}`);
  return lines.join('\n');
}

/** `mem` command + agent state 'mem' (Game installs it once). */
export function installMemoryCommands(ctx: GameContext): void {
  if (installed) return;
  installed = true;
  ctx.memory = {
    snapshot: () => memorySnapshot(ctx),
    detail: () => memoryDetail(ctx),
    gc: forceGc,
    survivors: (graceMs?: number) => leakWatch.survivors(graceMs),
    sweep: () => leakWatch.sweep(),
  };
  registerAgentCommand(
    'mem',
    (args, _raw, c) => {
      const sub = (args[0] ?? '').toLowerCase();
      if (sub === 'gc') {
        const before = memorySnapshot(c).heapMB;
        const ok = forceGc();
        const after = memorySnapshot(c).heapMB;
        return ok ? `gc: heap ${before} → ${after} MB` : 'gc not exposed (the page needs --js-flags=--expose-gc): heap ' + after + ' MB';
      }
      if (sub === 'base' || sub === 'baseline') {
        forceGc();
        base = { snap: memorySnapshot(c), detail: memoryDetail(c) };
        return `baseline: ${snapshotLine(base.snap)}`;
      }
      if (sub === 'diff') return diffText(c);
      if (sub === 'json') return JSON.stringify(memorySnapshot(c));
      if (sub === 'detail') return JSON.stringify(memoryDetail(c));
      if (sub === 'alive' || sub === 'leaks') {
        if (!leakWatch.enabled) return 'leakWatch is off (needs ?debug or ?leak)';
        const gc = forceGc();
        const s = leakWatch.survivors(Number(args[1]) * 1000 || 1500);
        const st = leakWatch.stats;
        const head = `leakWatch: ${st.tracked} tracked · ${st.collected} collected · ${st.total} ever${gc ? '' : ' · no forced gc (survivors may just be waiting for one)'}`;
        return s.length ? `${head}\nreleased but still reachable:\n${s.map((x) => `  ${x.label} ×${x.n} (oldest ${x.oldestS} s ago)`).join('\n')}` : `${head}\nno survivors`;
      }
      if (sub === 'events') {
        const by = c.events.countByOwner((id) => c.perf.nameOf(id));
        const top = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, Number(args[1]) || 20);
        return `${c.events.count()} event handlers · top type · owner:\n${top.map(([k, v]) => `  ${String(v).padStart(4)}  ${k}`).join('\n')}`;
      }
      if (sub === 'scene') {
        const d = memoryDetail(c).sceneOwners;
        const top = Object.entries(d).sort((a, b) => b[1] - a[1]).slice(0, Number(args[1]) || 20);
        return `scene objects by owner:\n${top.map(([k, v]) => `  ${String(v).padStart(6)}  ${k}`).join('\n')}`;
      }
      return `${snapshotLine(memorySnapshot(c))}${base ? `\n${diffText(c)}` : ''}`;
    },
    'mem [gc | base | diff | json | detail | alive [graceS] | events [n] | scene [n]] · memory counters (heap after gc, GPU, Rapier WASM, geometries / textures / programs, bodies / colliders, scene objects, event handlers, DOM nodes); "mem base" then "mem diff" shows what grew and who owns it; "mem alive" lists despawned objects still reachable (?debug)',
    { aliases: ['memory'] },
  );
  registerAgentState('mem', (c) => {
    const mem = (performance as HeapPerf).memory;
    const i = c.engine.renderer.info;
    const lw = leakWatch.stats;
    return {
      heapMB: mem ? Math.round(mem.usedJSHeapSize / 1048576) : null,
      geometries: i.memory.geometries,
      textures: i.memory.textures,
      events: c.events.count(),
      tags: c.physics.tagCount,
      leak: lw.enabled ? `${lw.tracked} tracked · ${lw.released} released` : 'off',
    };
  });
}

/** The live snapshot API (GameContext.memory; leak.mjs reads it through window.__game.ctx). */
export interface IMemory {
  snapshot(): MemSnapshot;
  detail(): MemDetail;
  /** Forced gc (only with --expose-gc): true when it ran. */
  gc(): boolean;
  /** leakWatch survivors (call in a task AFTER gc()). */
  survivors(graceMs?: number): LeakSurvivor[];
  /** Stamps dead spawn handles (the grace period of survivors() starts here). */
  sweep(): void;
}

declare module './contracts' {
  interface GameContext {
    /** Z08: memory snapshots (`mem` command, debug panel "Memory", scripts/perf/leak.mjs). */
    memory?: IMemory;
  }
}
