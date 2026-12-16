import { CONFIG } from '../../config';
import { generateAirportSite } from '../../world/gen/airportSite';
import type { AirportModel } from '../../world/gen/airport';
import { airportGeoBuffers, buildAirportGeo } from '../../world/render/airportGeo';
import { airportSiteAtCell, type AirportSite } from './gen';

/**
 * S02-b · airport placement worker (Vite module worker). The lattice cells around the player are placed here instead
 * of on the main thread: a cell costs 3–15 ms on a desktop (a heading search over the raw terrain + highway checks),
 * several times that on a phone, and a jet crosses a 9 km cell every 13 s. Pure code only: gen.ts and the terrain /
 * highway functions the terrain workers already run, so the result is the same site the main thread would compute.
 * S02 perf: it also BUILDS the airports about to be drawn (site model + low / detail meshes + light points as typed
 * arrays, transferred): 25–60 ms per hub on a desktop that used to land in single main-thread frames.
 * Messages: {type:'init', seed, config:{world, terrain, highway}} then {type:'cell', i, j, seed} →
 * {type:'cell', i, j, seed, site, error, ms}; {type:'build', id, seed, site} → {type:'build', id, seed, model, geo,
 * error, ms} (model without the render-only lists, geo = airportGeo.ts arrays relative to the site centre).
 */

type Msg =
  | { type: 'init'; seed: number; config: { world?: unknown; terrain?: unknown; highway?: unknown } }
  | { type: 'cell'; i: number; j: number; seed: number }
  | { type: 'build'; id: string; seed: number; site: AirportSite };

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

/** What the main thread still needs once the meshes exist: data, frame, colliders, building parts, apron life. */
function slim(m: AirportModel): AirportModel {
  return {
    ...m,
    paved: [], decals: [], lights: [], islands: [], fence: [], arches: [],
    solids: m.solids.filter((s) => s.collide),
    cylinders: m.cylinders.filter((c) => c.collide),
  };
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
    return;
  }
  if (m.type === 'build') {
    const t0 = performance.now();
    const s = m.site;
    try {
      const model = generateAirportSite(s.kind, s.ax, s.az, s.yaw, s.elevation, s.seed, { id: s.id, name: s.name });
      const bounds = model.frame ? model.data.bounds : CONFIG.world.airportBounds;
      const geo = buildAirportGeo(model, s.ax, s.az, bounds);
      scope.postMessage({ type: 'build', id: m.id, seed: m.seed, model: slim(model), geo, error: '', ms: performance.now() - t0 }, airportGeoBuffers(geo));
    } catch (err) {
      scope.postMessage({ type: 'build', id: m.id, seed: m.seed, model: null, geo: null, error: err instanceof Error ? err.message : String(err), ms: performance.now() - t0 });
    }
  }
};
