import { CONFIG } from '../../config';
import { airportSiteAtCell } from './gen';

/**
 * S02-b · airport placement worker (Vite module worker). The lattice cells around the player are placed here instead
 * of on the main thread: a cell costs 3–15 ms on a desktop (a heading search over the raw terrain + highway checks),
 * several times that on a phone, and a jet crosses a 9 km cell every 13 s. Pure code only: gen.ts and the terrain /
 * highway functions the terrain workers already run, so the result is the same site the main thread would compute.
 * Messages: {type:'init', seed, config:{world, terrain, highway}} then {type:'cell', i, j, seed} →
 * {type:'cell', i, j, seed, site, error, ms}.
 */

type Msg =
  | { type: 'init'; seed: number; config: { world?: unknown; terrain?: unknown; highway?: unknown } }
  | { type: 'cell'; i: number; j: number; seed: number };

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
  if (m.type === 'cell') {
    if (CONFIG.game.seed !== m.seed) CONFIG.game.seed = m.seed; // gen.ts drops its memo on a seed change
    const t0 = performance.now();
    let site: unknown = null;
    let error = '';
    try {
      site = airportSiteAtCell(m.i, m.j);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    scope.postMessage({ type: 'cell', i: m.i, j: m.j, seed: m.seed, site, error, ms: performance.now() - t0 });
  }
};
