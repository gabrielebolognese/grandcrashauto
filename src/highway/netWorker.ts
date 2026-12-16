import { CONFIG } from '../config';
import { narrowsCellCompute } from './net/narrows';

/**
 * R01-b · road-network discovery worker (Vite module worker). Work the streamer must not do on the main thread:
 * W01's Narrows search costs up to ~40 ms on a shore cell. Pure code only (the same functions the terrain workers
 * run for corridor carving), the same seed + config snapshot → the same crossings everywhere.
 * Messages: {type:'init', seed, config:{world, terrain, highway}} then {type:'narrows', i, j, seed} →
 * {type:'narrows', i, j, seed, list, error, ms}.
 * TODO(W05): a 'sites' message for `sitesInRect` gates (spur sources the main thread may not place itself).
 */

type Msg =
  | { type: 'init'; seed: number; config: { world?: unknown; terrain?: unknown; highway?: unknown } }
  | { type: 'narrows'; i: number; j: number; seed: number };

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
  if (m.type === 'narrows') {
    if (CONFIG.game.seed !== m.seed) CONFIG.game.seed = m.seed; // the net caches drop on a seed change
    const t0 = performance.now();
    let list: unknown = [];
    let error = '';
    try {
      list = narrowsCellCompute(m.i, m.j);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    scope.postMessage({ type: 'narrows', i: m.i, j: m.j, seed: m.seed, list, error, ms: performance.now() - t0 });
  }
};
