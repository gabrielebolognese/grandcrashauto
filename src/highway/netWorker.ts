import { CONFIG } from '../config';
import { narrowsCellCompute } from './net/narrows';
import { siteGateCellCompute } from './net/siteGates';
import { causewayCellCompute } from './net/causeways';
import { airportSiteAtCell } from '../features/airports/gen';

/**
 * R01-b · road-network discovery worker (Vite module worker). Work the streamer must not do on the main thread:
 * W01's Narrows search costs up to ~40 ms on a shore cell. Pure code only (the same functions the terrain workers
 * run for corridor carving), the same seed + config snapshot → the same crossings everywhere.
 * Messages: {type:'init', seed, config:{world, terrain, highway}} then {type:'narrows'|'sites', i, j, seed} →
 * {type, i, j, seed, list, error, ms}. 'narrows' = a W01 narrows cell's crossings (narrows.ts), R01-c 'sites' = the
 * spur gates of the structure sites whose gate lies in a 4096 m gate cell (siteGates.ts: S01 / W05 `sitesInRect`,
 * whose placement the main thread must not run itself).
 */

type Msg =
  | { type: 'init'; seed: number; config: { world?: unknown; terrain?: unknown; highway?: unknown } }
  | { type: 'narrows' | 'sites' | 'airport' | 'causeways'; i: number; j: number; seed: number };

const scope = self as unknown as {
  postMessage(msg: unknown): void;
  onmessage: ((e: MessageEvent<Msg>) => void) | null;
};

function assignDeep(dst: Record<string, unknown>, src: Record<string, unknown>): void {
  for (const k of Object.keys(src)) {
    const v = src[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && dst[k] && typeof dst[k] === 'object') assignDeep(dst[k] as Record<string, unknown>, v as Record<string, unknown>);
    else dst[k] = v;
  }
}

scope.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init') {
    CONFIG.game.seed = m.seed;
    const cfg = CONFIG as unknown as Record<string, Record<string, unknown> | undefined>;
    for (const k of ['world', 'terrain', 'highway'] as const) {
      const v = m.config[k];
      const dst = cfg[k];
      if (v && typeof v === 'object' && dst) assignDeep(dst, v as Record<string, unknown>);
    }
    return;
  }
  if (m.type === 'narrows' || m.type === 'sites' || m.type === 'airport' || m.type === 'causeways') {
    if (CONFIG.game.seed !== m.seed) CONFIG.game.seed = m.seed; // the net caches drop on a seed change
    const t0 = performance.now();
    let list: unknown = [];
    let error = '';
    try {
      // (Z02 'airport': an S02 lattice cell's site or null, primed into the main thread's memo)
      // (ASK-T3 'causeways': an O02 island cell's causeway or null)
      list = m.type === 'narrows' ? narrowsCellCompute(m.i, m.j) : m.type === 'sites' ? siteGateCellCompute(m.i, m.j) : m.type === 'causeways' ? causewayCellCompute(m.i, m.j) : airportSiteAtCell(m.i, m.j);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    scope.postMessage({ type: m.type, i: m.i, j: m.j, seed: m.seed, list, error, ms: performance.now() - t0 });
  }
};
