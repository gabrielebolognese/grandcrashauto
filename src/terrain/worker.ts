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
  | { type: 'chunk'; id: number; cx: number; cz: number }
  | { type: 'scatter'; id: number; cx: number; cz: number }
  | { type: 'ring'; id: number; cx: number; cz: number; rIn: number; rMid: number; rOut: number; segments: number; rings: number; outerRings: number }
  | { type: 'seam'; id: number; b: number; blk: number }
  | { type: 'river'; id: number; cx: number; cz: number }
  | { type: 'giants'; id: number; cx: number; cz: number; radius: number };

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

scope.onmessage = (e) => {
  const m = e.data;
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
        const r = buildChunk(m.cx, m.cz, seed);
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
        const r = giantsAround(m.cx, m.cz, m.radius, seed);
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
};
