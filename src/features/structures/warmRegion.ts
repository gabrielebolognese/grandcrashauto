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
import { allEdgesNearRect } from '../../highway/net/net';
import { peekRoute, routeGen, routeMayMeet, storeRoute } from '../../highway/net/route';
import { CARVE_MARGIN } from '../../terrain/gen/carve';
import type { CorridorSegment } from '../../core/genTypes';

const PAD_SCRATCH: CorridorSegment[] = [];
type PadFn = (minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[]) => void;
let PADS: PadFn[] | null = null;
/** Built on first use (the pad gens import lattice.ts: no module-level reads of their bindings). */
const pads = (): PadFn[] =>
  (PADS ??= [airportPadSegments, chainPadSegments, farmPadSegments, townPadSegments, arenaPadSegments, parkPadSegments, rocketPadSegments, portPadSegments]);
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
  if (at !== undefined && now - at < RECENT_MS) return;
  // 1 · airport cells (country routes and the airport pads read them)
  yield* warmAirportsJob(x0, z0, x1, z1);
  // 2 · the edge list itself (macro junctions, site spurs: memoized after this call)
  yield;
  const country = Math.max(x1 - x0, z1 - z0) <= 24000;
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
