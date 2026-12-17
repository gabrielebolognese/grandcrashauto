/**
 * ASK-T1-mxr2b6m4 (Z09-e teleport timing) · warm a far region's terrain inputs in SLICES before touching it.
 *
 * `terrain.heightAt` / `world.groundHeightAt` beyond the loaded colliders and `fetchCorridors` (B26 titans keep off the
 * highways) run `corridorsInRect` on the main thread: on a region's first touch that routes every nearby highway /
 * country edge (`getRoute` = 1–2k terrain samples each), places the 9 km airport cells and the pad sites of every
 * level-pad feature, all in ONE call (0.5–2 s single frames after a teleport). This job does the same work piece by
 * piece, `yield`ing between pieces (routes through the sliced `routeGen`, ~90 samples per step), so the real query
 * afterwards finds everything cached (< 1 ms). PURE (no ctx), deterministic, safe to abandon half-way (nothing is
 * stored until a piece is complete). Callers pass the rect they will query; the carve margin is added here.
 */
import { airportPadSegments } from '../airports/gen';
import { warmAirportsJob } from './warmAirports';
import { arenaPadSegments } from '../arenas/gen';
import { chainPadSegments } from '../chain/gen';
import { farmPadSegments } from '../farms/gen';
import { parkPadSegments } from '../themepark/gen';
import { rocketPadSegments } from '../rocket/gen';
import { townPadSegments } from '../towns/gen';
import { portPadSegments } from '../ports/gen';
import { mallPadSegments } from '../mall/sites';
import { stripPadSegments } from '../strip/gen';
import { allEdgesNearRect } from '../../highway/net/net';
import { peekRoute, routeGen, routeMayMeet, storeRoute } from '../../highway/net/route';
import { corridorsInRect, type CorridorQuery } from '../../highway/net/corridors';
import { CARVE_MARGIN } from '../../terrain/gen/carve';
import { CONFIG } from '../../config';
import { ccfg, getCNode, presentIncidentC } from '../../highway/net/country';
import { narrowsCellCompute, narrowsCellRange } from '../../highway/net/narrows';
import { cellSiteJob, structureTypes } from './lattice';
import type { CorridorSegment } from '../../core/genTypes';

const PAD_SCRATCH: CorridorSegment[] = [];
type PadFn = (minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[]) => void;
let PADS: PadFn[] | null = null;
/** Built on first use (the pad gens import lattice.ts: no module-level reads of their bindings). */
const pads = (): PadFn[] =>
  (PADS ??= [airportPadSegments, chainPadSegments, farmPadSegments, townPadSegments, arenaPadSegments, parkPadSegments, rocketPadSegments, portPadSegments, mallPadSegments, stripPadSegments]);
const noop = (): void => {};

/** Regions warmed lately (rect keys on a 512 m grid): repeat calls skip the edge listing. */
const recent = new Map<string, number>();
const RECENT_MS = 60000;

/** Everything `corridorsInRect` needs for this ABSOLUTE rect (+ the carve margin), one piece per step. */
export function* warmRegionJob(minX: number, minZ: number, maxX: number, maxZ: number): Generator<void, void, void> {
  const x0 = minX - CARVE_MARGIN, z0 = minZ - CARVE_MARGIN;
  const x1 = maxX + CARVE_MARGIN, z1 = maxZ + CARVE_MARGIN;
  const now = performance.now();
  const key = `${Math.floor(x0 / 512)}|${Math.floor(z0 / 512)}|${Math.ceil(x1 / 512)}|${Math.ceil(z1 / 512)}`;
  const at = recent.get(key);
  if (at !== undefined && now - at < RECENT_MS) {
    // ASK-T5-mxr4ft9z: warmed lately, but the route LRU may have dropped some since: a cachedOnly query (never
    // routes) names what is missing; only those are routed again (sliced). Airport-cell misses = full warm below.
    yield;
    if (!verifyCached(x0, z0, x1, z1)) return;
    if (VQ.missKeys!.length >= VQ.misses!) {
      yield* routeMissesJob(VQ.missKeys!.slice());
      return;
    }
  }
  // 1 · airport cells (country routes and the airport pads read them)
  yield* warmAirportsJob(x0, z0, x1, z1);
  // 2 · the edge list itself (macro junctions, site spurs: memoized after this call)
  yield;
  const country = Math.max(x1 - x0, z1 - z0) <= 24000;
  // ASK-T1-mxrd92xi: its cold parts first, one piece per step (country junctions, the S01 sites whose gates grow
  // spurs, the Narrows cells): `allEdgesNearRect` placed them all in ONE call (0.25–0.5 s frames on a far arrival)
  if (country) yield* warmEdgeListJob(x0, z0, x1, z1);
  let edges: ReturnType<typeof allEdgesNearRect>;
  try {
    edges = allEdgesNearRect(x0, z0, x1, z1, 0, { country, onError: noop });
  } catch {
    edges = [];
  }
  yield;
  // 3 · each missing route through the sliced generator (the cache is shared with corridorsInRect)
  let n = 0;
  for (const e of edges) {
    if (peekRoute(e.key) !== undefined) continue;
    let meet = true;
    try {
      meet = routeMayMeet(e.key, x0, z0, x1, z1);
    } catch {
      meet = true;
    }
    if (!meet) {
      if (++n % 12 === 0) yield;
      continue;
    }
    yield;
    if (peekRoute(e.key) !== undefined) continue; // routed by someone else meanwhile
    try {
      const r = yield* routeGen(e.key);
      if (peekRoute(e.key) === undefined) storeRoute(e.key, r);
    } catch {
      /* corridorsInRect marks it failed (and reports it) on its own call */
    }
  }
  // 4 · the level-pad features' site lattices, one feature per step
  for (const pad of pads()) {
    yield;
    PAD_SCRATCH.length = 0;
    try {
      pad(x0, z0, x1, z1, PAD_SCRATCH);
    } catch {
      /* never break: the real query catches its own */
    }
  }
  PAD_SCRATCH.length = 0;
  if (recent.size > 256) recent.clear();
  recent.set(key, performance.now());
}

/** ASK-T5-mxr4ft9z: one shared cachedOnly query (outputs read right after the call). */
const VQ: CorridorQuery = { cachedOnly: true, misses: 0, missKeys: [] };

/** True when a cachedOnly query of the (already margined) rect misses something (VQ.missKeys lists the routes). */
function verifyCached(x0: number, z0: number, x1: number, z1: number): boolean {
  try {
    corridorsInRect(x0, z0, x1, z1, VQ);
  } catch {
    return false;
  }
  return (VQ.misses ?? 0) > 0;
}

/**
 * ASK-T5-mxr4ft9z · the route keys a `corridorsInRect(…, { cachedOnly: true, missKeys })` query reported, routed in
 * slices through `routeGen` (~90 terrain samples per step) into the shared cache: the next query finds them.
 */
export function* routeMissesJob(keys: readonly string[]): Generator<void, void, void> {
  for (const k of keys) {
    if (peekRoute(k) !== undefined) continue;
    yield;
    if (peekRoute(k) !== undefined) continue; // routed by someone else meanwhile
    try {
      const r = yield* routeGen(k);
      if (peekRoute(k) === undefined) storeRoute(k, r);
    } catch {
      /* corridorsInRect marks it failed (and reports it) on its own call */
    }
  }
}

/**
 * ASK-T1-mxrd92xi · the cold inputs of `allEdgesNearRect(rect, 0, { country })` placed one piece per step, so the call
 * itself only reads memos: the country junctions + their present edges (`countryEdgesNearRect`'s cells), the gated
 * S01 sites around the rect (`spursNearRect` pads by the spur length, `gatedSitesInRect` by each type's gate reach:
 * one lattice cell per `cellSiteJob`, which places its airport cells first) and the Narrows cells (spur gates +
 * bridges). Same pure functions as the real call: nothing changes in the answer, only when the work happens.
 */
function* warmEdgeListJob(x0: number, z0: number, x1: number, z1: number): Generator<void, void, void> {
  const HC = CONFIG.highway;
  // country junctions (+ T-links) of countryEdgesNearRect(reach 0)
  try {
    const cc = ccfg();
    const cell = cc.cell;
    const pad = cc.teeReach;
    const i0 = Math.floor((x0 - pad) / cell), i1 = Math.floor((x1 + pad) / cell);
    const j0 = Math.floor((z0 - pad) / cell), j1 = Math.floor((z1 + pad) / cell);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const key = `c${i},${j}`;
        yield;
        if (!getCNode(key)) continue;
        yield;
        presentIncidentC(key);
      }
  } catch {
    /* the real call reports it */
  }
  const R = HC.spur?.maxLen ?? 3000;
  // gated S01 sites (spur gates): each type padded by its own gate distance, like gatedSitesInRect
  if (HC.spur?.sites !== false) {
    for (const t of structureTypes()) {
      if (!t.gate) continue;
      const reach = R + (t.gate.dist ?? t.radius * 1.6) + 80;
      const S = t.spacing;
      const i0 = Math.floor((x0 - reach) / S), i1 = Math.floor((x1 + reach) / S);
      const j0 = Math.floor((z0 - reach) / S), j1 = Math.floor((z1 + reach) / S);
      if ((i1 - i0 + 1) * (j1 - j0 + 1) > 400) continue; // a tiny spacing over a huge rect: leave it to the real call
      for (let j = j0; j <= j1; j++)
        for (let i = i0; i <= i1; i++) {
          try {
            yield* cellSiteJob(t, i, j);
          } catch {
            /* the real call reports it */
          }
        }
    }
  }
  // the Narrows cells (spur gates at their bridgeheads, the crossings themselves)
  if (HC.narrows?.on) {
    const g = narrowsCellRange(x0 - R, z0 - R, x1 + R, z1 + R);
    for (let j = g.j0; j <= g.j1; j++)
      for (let i = g.i0; i <= g.i1; i++) {
        yield;
        try {
          narrowsCellCompute(i, j);
        } catch {
          /* the real call reports it */
        }
      }
  }
}
