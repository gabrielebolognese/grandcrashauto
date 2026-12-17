import { CONFIG } from '../config';
import { buildChunk } from './gen/chunk';
import { buildRing } from './gen/ring';
import { buildScatter } from './gen/scatter';
import { buildSeamBlock } from './gen/seam';
import { buildTile } from './gen/tile';
import { resetHeightCaches } from './gen/height';
import { buildRiverBlock } from './gen/riverStrip';
import { giantsAround, resetGiantCaches } from './giants/gen';
import { setMods, type TerrainMod } from './gen/mods';
import './sites/lattice'; // W05: registers the landmark lattice as the giants' extra site source

/**
 * Terrain generation worker (Vite module worker). Pure generation code only; results are transferred back.
 * Messages: {type:'init', seed, config} then {type:'tile'|'chunk'|'scatter'|'ring', id, ...}.
 */

type Msg =
  | { type: 'init'; seed: number; config: { world: unknown; terrain: unknown; highway?: unknown } }
  | { type: 'config'; terrain: unknown }
  | { type: 'mods'; version: number; list: TerrainMod[]; bake?: [number, Float32Array][] }
  | { type: 'tile'; id: number; level: number; tx: number; tz: number }
  | { type: 'chunk'; id: number; cx: number; cz: number; prov?: number } // T1 hook (Z09-t): prov = 1 → natural ground
  | { type: 'scatter'; id: number; cx: number; cz: number }
  | { type: 'ring'; id: number; cx: number; cz: number; rIn: number; rMid: number; rOut: number; segments: number; rings: number; outerRings: number }
  | { type: 'seam'; id: number; b: number; blk: number }
  | { type: 'river'; id: number; cx: number; cz: number }
  | { type: 'giants'; id: number; cx: number; cz: number; radius: number; exact?: number }
  | { type: 'cancel'; ids: number[] };

const scope = self as unknown as {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<Msg>) => void) | null;
};

let seed = CONFIG.game.seed;

function assignDeep(dst: Record<string, unknown>, src: Record<string, unknown>): void {
  for (const k of Object.keys(src)) {
    const v = src[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && dst[k] && typeof dst[k] === 'object') assignDeep(dst[k] as Record<string, unknown>, v as Record<string, unknown>);
    else dst[k] = v;
  }
}

/**
 * T1 hook (Z09-j): messages wait in a local queue and run one per task, so a `cancel` (a teleport left that place)
 * reaches the worker between two jobs and the cancelled ones that haven't started are skipped. Before, the pool's
 * in-flight discards still ran: after a ground hop each worker ground through up to 3 first-touch carved tiles /
 * collider chunks of the place it left (0.3–1.7 s each) before the arrival's cover tiles (Z09-j GPU run: 150–200
 * holes after 2.9 s on every ground arrival). Order is kept for everything else (init / config / mods before the
 * jobs posted after them).
 */
const skip = new Set<number>();
const jobs: Msg[] = [];
let jobHead = 0;
let scheduled = false;
const tick = new MessageChannel();
tick.port1.onmessage = () => {
  scheduled = false;
  if (jobHead < jobs.length) {
    const m = jobs[jobHead];
    jobs[jobHead++] = undefined as unknown as Msg;
    if (jobHead > 256 && jobHead * 2 > jobs.length) {
      jobs.splice(0, jobHead);
      jobHead = 0;
    }
    const id = (m as { id?: number }).id;
    if (id !== undefined && skip.delete(id)) scope.postMessage({ type: 'skip', id });
    else run(m);
  }
  if (jobHead < jobs.length) schedule();
  else if (jobHead) {
    jobs.length = 0;
    jobHead = 0;
  }
};
function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  tick.port2.postMessage(0);
}

scope.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'cancel') {
    for (const id of m.ids) skip.add(id);
    if (skip.size > 4096) skip.clear(); // ids whose job already ran (never cleared otherwise)
    return;
  }
  jobs.push(m);
  schedule();
};

function run(m: Msg): void {
  const t0 = performance.now();
  try {
    switch (m.type) {
      case 'init': {
        seed = m.seed;
        CONFIG.game.seed = m.seed;
        const cfg = CONFIG as unknown as Record<string, Record<string, unknown>>;
        if (m.config.world) assignDeep(cfg.world, m.config.world as Record<string, unknown>);
        if (m.config.terrain) assignDeep(cfg.terrain, m.config.terrain as Record<string, unknown>);
        if (m.config.highway && cfg.highway) assignDeep(cfg.highway, m.config.highway as Record<string, unknown>);
        return;
      }
      case 'config': {
        // W03: a forced biome / live tuning: new terrain config, forget caches that depend on the biome mapping
        const cfg = CONFIG as unknown as Record<string, Record<string, unknown>>;
        if (m.terrain) assignDeep(cfg.terrain, m.terrain as Record<string, unknown>);
        resetHeightCaches();
        resetGiantCaches(); // W04: giant sites depend on the biome mapping
        return;
      }
      case 'mods': {
        // W06 Slice C: the main thread's runtime modifiers (every job posted after this message is built with them)
        setMods(m.list, m.version, m.bake);
        return;
      }
      case 'tile': {
        const r = buildTile(m.level, m.tx, m.tz, seed);
        scope.postMessage({ type: 'tile', id: m.id, ms: performance.now() - t0, data: r }, [r.positions.buffer, r.colors.buffer, r.normals.buffer, r.snow.buffer, r.style.buffer, r.index.buffer]);
        return;
      }
      case 'chunk': {
        const r = buildChunk(m.cx, m.cz, seed, m.prov === 1);
        scope.postMessage({ type: 'chunk', id: m.id, ms: performance.now() - t0, data: r }, [r.heights.buffer, r.surf.buffer, r.biome.buffer, r.region.buffer, r.style.buffer, r.flat.buffer]);
        return;
      }
      case 'scatter': {
        const r = buildScatter(m.cx, m.cz, seed);
        scope.postMessage({ type: 'scatter', id: m.id, ms: performance.now() - t0, data: r }, [r.counts.buffer, r.offsets.buffer, r.mats.buffer, r.cols.buffer, r.ranks.buffer]);
        return;
      }
      case 'seam': {
        const r = buildSeamBlock(m.b, m.blk, seed);
        scope.postMessage({ type: 'seam', id: m.id, ms: performance.now() - t0, data: r }, [r.data.buffer]);
        return;
      }
      case 'river': {
        // O01: river water strips of one block (cx, cz = block indices)
        const r = buildRiverBlock(m.cx, m.cz, seed);
        scope.postMessage({ type: 'river', id: m.id, ms: performance.now() - t0, data: r }, [r.positions.buffer, r.river.buffer, r.flow.buffer, r.glow.buffer, r.index.buffer, r.line.buffer]);
        return;
      }
      case 'giants': {
        // W04: every giant within the horizon of a 1 km-snapped centre (ABSOLUTE records)
        const r = giantsAround(m.cx, m.cz, m.radius, seed, true, false, m.exact); // ASK-T1-mxr8yytm: roads tested within `exact` only
        scope.postMessage({ type: 'giants', id: m.id, ms: performance.now() - t0, data: r }, [r.recs.buffer]);
        return;
      }
      case 'ring': {
        // W04: the horizon ring (inner band + outer band to the horizon distance, seas included)
        const r = buildRing(m.cx, m.cz, m.rIn, m.rMid, m.rOut, m.segments, m.rings, m.outerRings, seed);
        scope.postMessage({ type: 'ring', id: m.id, ms: performance.now() - t0, data: r }, [r.positions.buffer, r.colors.buffer, r.snow.buffer, r.style.buffer, r.index.buffer]);
        return;
      }
    }
  } catch (err) {
    scope.postMessage({ type: 'error', id: (m as { id?: number }).id ?? -1, message: String((err as Error)?.stack ?? err) });
  }
}
