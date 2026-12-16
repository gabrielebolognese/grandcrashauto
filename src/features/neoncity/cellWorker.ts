import { CONFIG } from '../../config';
import { addToSkyline, cellBuffers, genCell, metroAt, metroCells, newSkyline, type Skyline, type TowerCell } from './gen';

/**
 * B27-b · neon metropolis cell worker (Vite module worker). The 1 km tower cells (~0.5 ms each on a desktop, several
 * times that on a phone, ~300 per city) and the far-skyline summaries (every cell of a city, its tallest towers) are
 * generated here instead of on the main thread. Pure code only: gen.ts + the W02 / highway functions the terrain
 * workers already run, so the result is the same city the main thread would compute.
 * Messages: {type:'init', seed, config:{world, terrain, highway}};
 *   {type:'cells', id, seed, force, k, i, j, cells:[cx, cz, …]} → {type:'cells', id, seed, metroKey, cells:[TowerCell
 *   without metro | null…], error, ms};
 *   {type:'skyline', id, seed, force, k, i, j, perCell} → {type:'skyline', id, seed, metroKey, sky, error, ms}.
 */

type Msg =
  | { type: 'init'; seed: number; config: { world?: unknown; terrain?: unknown; highway?: unknown } }
  | { type: 'cells'; id: number; seed: number; force: string; k: number; i: number; j: number; cells: number[] }
  | { type: 'skyline'; id: number; seed: number; force: string; k: number; i: number; j: number; perCell: number };

const scope = self as unknown as {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent<Msg>) => void) | null;
};

function assignDeep(dst: Record<string, unknown>, src: Record<string, unknown>): void {
  for (const k of Object.keys(src)) {
    const v = src[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && dst[k] && typeof dst[k] === 'object') assignDeep(dst[k] as Record<string, unknown>, v as Record<string, unknown>);
    else dst[k] = v;
  }
}

function sync(seed: number, force: string): void {
  if (CONFIG.game.seed !== seed) CONFIG.game.seed = seed;
  if (CONFIG.terrain.rings.force !== force) CONFIG.terrain.rings.force = force; // gen.ts drops its memo on either change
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
  const t0 = performance.now();
  sync(m.seed, m.force);
  let error = '';
  const metro = metroAt(m.k, m.i, m.j, m.seed);
  const metroKey = metro?.key ?? '';
  if (m.type === 'cells') {
    const out: (TowerCell | null)[] = [];
    const tr: ArrayBuffer[] = [];
    if (metro) {
      for (let c = 0; c + 1 < m.cells.length; c += 2) {
        try {
          const cell = genCell(metro, m.cells[c], m.cells[c + 1], m.seed);
          if (cell) {
            (cell as { metro: unknown }).metro = null; // the main thread re-attaches its own Metro
            tr.push(...cellBuffers(cell));
          }
          out.push(cell);
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          out.push(null);
        }
      }
    } else error = 'no metropolis on that site in the worker';
    scope.postMessage({ type: 'cells', id: m.id, seed: m.seed, metroKey, cells: out, error, ms: performance.now() - t0 }, tr);
    return;
  }
  if (m.type === 'skyline') {
    let sky: Skyline | null = null;
    if (metro) {
      try {
        const list = metroCells(metro);
        sky = newSkyline(metro.key, Math.max(256, (list.length / 2) * m.perCell));
        for (let c = 0; c + 1 < list.length; c += 2) {
          const cell = genCell(metro, list[c], list[c + 1], m.seed);
          if (cell) sky = addToSkyline(sky, cell, m.perCell);
        }
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        sky = null;
      }
    } else error = 'no metropolis on that site in the worker';
    scope.postMessage({ type: 'skyline', id: m.id, seed: m.seed, metroKey, sky, error, ms: performance.now() - t0 }, sky ? cellBuffers(sky) : []);
  }
};
