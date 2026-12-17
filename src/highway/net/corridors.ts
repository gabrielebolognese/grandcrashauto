import type { CorridorSegment } from '../../core/genTypes';
import { allEdgesNearRect } from './net';
import { KIND_NAMES, getRoute, peekRoute, routeMayMeet, type EdgeRoute } from './route';
import { checkSeed, onSeedChange } from './terrainSample';
import { KNOWN_MISS, airportPadSegments } from '../../features/airports/gen';
import { arenaPadSegments } from '../../features/arenas/gen';
import { mallPadSegments } from '../../features/mall/sites';
import { chainPadSegments } from '../../features/chain/gen';
import { farmPadSegments } from '../../features/farms/gen';
import { parkPadSegments } from '../../features/themepark/gen';
import { rocketPadSegments } from '../../features/rocket/gen';
import { townPadSegments } from '../../features/towns/gen';
import { portPadSegments } from '../../features/ports/gen';
import { stripPadSegments } from '../../features/strip/gen';
import { worksCorridorSegments } from './works';
import { tollCorridorSegments } from './tollgate';

/** ASK-T1-mxr3fr1o: options of `corridorsInRect` (reuse one object per caller: the call writes the outputs). */
export interface CorridorQuery {
  /**
   * Never route an edge, place an airport cell or settle an S01 site (main-thread callers: no 15–150 ms cold-route
   * stalls): unrouted edges and unplaced airport cells are skipped and counted in `misses` (S01 pads list only settled
   * sites, uncounted). A caller seeing misses > 0 keeps its result provisional and asks again later.
   */
  cachedOnly?: boolean;
  /** Out: what cachedOnly skipped (0 = the answer is complete). */
  misses?: number;
  /** Out (optional, pass an array): the keys of the skipped edges (route them sliced: `routeGen(key)` + `storeRoute`). */
  missKeys?: string[];
}

/** Route keys whose generation threw on this thread: skipped from then on (a throwing route would re-route each query). */
const FAILED = new Set<string>();
onSeedChange(() => FAILED.clear());
let reported = 0;

/** A few warnings per thread (with the stack): failures stay visible without flooding the console. */
function report(what: string, err: unknown): void {
  if (reported >= 4) return;
  reported++;
  console.warn(`[corridors] ${what} failed: skipped (the rest of the rect still carves)`, err);
}

/**
 * Highway corridor segments intersecting an ABSOLUTE rectangle (PURE, deterministic from CONFIG.game.seed and
 * order-independent — terrain workers call this to carve cuttings / embankments / tunnel portals).
 *
 * Each segment is ~18 m of carriageway centreline (or a rest-stop pad / mega-jump lane strip) with road surface
 * heights ya/yb and the half width of the formation (pavement + shoulders + barriers + ~2 m verge). Callers should
 * pass the rectangle already expanded by their own blend distance (cut/fill slopes extend beyond halfWidth).
 * Kinds: road = cut/fill to the road level; bridge = keep terrain natural (deck above); tunnel = keep terrain natural
 * (road runs inside the mountain; the cut up to each portal is 'road'); gallery = like road (half-open roof on the
 * valley side).
 *
 * Cost: the first query near an unexplored area routes the nearby macro edges (~1–2k baseHeight samples each); results
 * are cached per edge (LRU), so later queries are cheap.
 */
// T3 hook (ASK-T1-mxr3fqsy): `peek` = cached routes only (never routes a cold edge on this thread); every skipped
// uncached route bumps `peek.missed` so the caller can treat its result as provisional and refetch later.
export interface CorridorPeek {
  missed: number;
}
/** T5 (ASK-T1-mxr3fr1o): the 5th argument is T3's `CorridorPeek` (routes only) or a `CorridorQuery` (cachedOnly: routes + pads). */
export function corridorsInRect(minX: number, minZ: number, maxX: number, maxZ: number, arg?: CorridorPeek | CorridorQuery): CorridorSegment[] {
  const peek = arg && 'missed' in arg ? (arg as CorridorPeek) : undefined;
  const q = arg && !peek ? (arg as CorridorQuery) : undefined;
  checkSeed();
  const out: CorridorSegment[] = [];
  const cached = !!q?.cachedOnly;
  if (q) {
    q.misses = 0;
    if (q.missKeys) q.missKeys.length = 0;
  }
  const apMiss0 = KNOWN_MISS.n;
  // R01: country roads too (terrain carving, map tiles) — except on huge rectangles (zoomed-out map tiles), where
  // they would be sub-pixel and cost thousands of routes
  const country = Math.max(maxX - minX, maxZ - minZ) <= 24000;
  // every road class and every route on its own (ASK-T4-mxqbfyts): one bad junction / route never costs the rect
  // its other corridors (terrain workers would lose all carving there, B26's main-thread trunks their road clearance)
  for (const e of allEdgesNearRect(minX, minZ, maxX, maxZ, 0, { country, onError: report, known: cached })) {
    if (FAILED.has(e.key)) continue;
    // ASK-T1 (Z09-d): an edge whose conservative hull misses the rect is never routed (a region's first touch routed
    // every edge within ~3 km: 0.5–1.7 s per terrain worker on a teleport arrival)
    if (!routeMayMeet(e.key, minX, minZ, maxX, maxZ)) continue;
    // ASK-T1-mxr3fr1o: cachedOnly never routes (a cold route = 15–150 ms of terrain samples): skipped + reported
    if (cached && peekRoute(e.key) === undefined) {
      q!.misses!++;
      q!.missKeys?.push(e.key);
      continue;
    }
    let r: EdgeRoute | null;
    try {
      if (peek) {
        const c = peekRoute(e.key); // T3 hook (ASK-T1-mxr3fqsy)
        if (c === undefined) {
          peek.missed++;
          continue;
        }
        r = c;
      } else r = getRoute(e.key);
    } catch (err) {
      FAILED.add(e.key);
      if (FAILED.size > 2000) FAILED.clear();
      report(`route ${e.key}`, err);
      continue;
    }
    if (!r) continue;
    // T5-N06-b: Viaduct Works access ramps (no hill through the deck, no trees under it) + the girder yard pad
    try {
      if (country) worksCorridorSegments(r, minX, minZ, maxX, maxZ, out); // not on zoomed-out map tiles
      if (country) tollCorridorSegments(r, minX, minZ, maxX, maxZ, out); // T5-N08: the toll plaza pad
    } catch {
      /* never break terrain generation */
    }
    if (r.maxX < minX || r.minX > maxX || r.maxZ < minZ || r.minZ > maxZ) continue;
    const s = r.segs;
    for (let k = 0; k < r.nSegs; k++) {
      const o = k * 8;
      const hw = s[o + 6];
      const ax = s[o], az = s[o + 1], bx = s[o + 2], bz = s[o + 3];
      if (Math.max(ax, bx) + hw < minX || Math.min(ax, bx) - hw > maxX) continue;
      if (Math.max(az, bz) + hw < minZ || Math.min(az, bz) - hw > maxZ) continue;
      out.push({ ax, az, bx, bz, ya: s[o + 4], yb: s[o + 5], halfWidth: hw, kind: KIND_NAMES[s[o + 7]] });
    }
  }
  // S02: airport pads as formation strips (no trees on the airport, gravel under it)
  try {
    airportPadSegments(minX, minZ, maxX, maxZ, out, cached);
  } catch {
    /* never break terrain generation */
  }
  // S07: chain-reaction sites (refineries, depots, fireworks, power plants) as level gravel yards (no trees)
  chainPadSegments(minX, minZ, maxX, maxZ, out, cached);
  // S03: big farm yards (+ their dirt tracks to the country road) as level gravel strips (no trees, no farmsteads)
  farmPadSegments(minX, minZ, maxX, maxZ, out);
  // S05: town lots beside the main street, squares, cross streets, water towers (level to the road, no trees)
  townPadSegments(minX, minZ, maxX, maxZ, out);
  // S06: stadiums, racetracks and derby bowls on level pads (no trees; the arena floor sits on top)
  arenaPadSegments(minX, minZ, maxX, maxZ, out, cached);
  // S10: theme parks on a level pad (no trees; the park floor sits on top)
  parkPadSegments(minX, minZ, maxX, maxZ, out, cached);
  // S12: rocket launch complexes on a level pad (no trees)
  rocketPadSegments(minX, minZ, maxX, maxZ, out, cached);
  // T5-N05: highway malls (building + 900-car lot) on a level pad (no trees)
  mallPadSegments(minX, minZ, maxX, maxZ, out, cached);
  // T5-N04: Jackpot Strips on a 1.5 % graded pad (no trees; the boulevard deck sits on top)
  stripPadSegments(minX, minZ, maxX, maxZ, out, cached);
  // T5-N03: container terminals on a level pad at the quay (reclaimed shallows, no trees)
  portPadSegments(minX, minZ, maxX, maxZ, out);
  if (q && cached) q.misses! += KNOWN_MISS.n - apMiss0; // unplaced airport cells (their pads are missing)
  return out;
}
