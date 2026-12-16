import type { CityData, Pose, Vec3 } from '../world/types';

/**
 * Floating-origin helper (owner: core): shift every coordinate in CityData IN PLACE by -(dx, dz) so the data stays in
 * LOCAL coordinates. Called by Game right before the 'originShift' event. If you add coordinate fields to CityData,
 * handle them here (deduped point lists: `buildPlan` + `valid`; single fields: `shiftCityData`).
 *
 * Z02-b: polylines share point objects with nodes, so points are deduped. The old walk deduped with a Set of every
 * point on every shift (~20k objects: hashing + table growth, ~3 ms and ~0.5 MB of garbage per shift). Now the deduped
 * points are a flat list built once (`prepareCityDataShift`, Game calls it after the world init; or the first shift)
 * and rebuilt only when the walked arrays changed (identity / length, Σ polyline lengths, airport singles); a shift is
 * one loop over that list. Nothing replaces CityData points or array elements at runtime (checked 2026-12-16): if
 * you ever do, call `invalidateCityDataShift()`.
 */

interface Plan {
  data: CityData;
  /** The walked arrays and their lengths when the plan was built. */
  arrs: ArrayLike<unknown>[];
  lens: number[];
  /** Σ road polyline lengths. */
  edgePts: number;
  /** Airport gate position / terminal / tower (deduped singles). */
  singles: (Vec3 | null)[];
  /** Every deduped point, once. */
  pts: Vec3[];
}

const EMPTY: readonly never[] = [];
let plan: Plan | null = null;
let dx = 0;
let dz = 0;

function walked(d: CityData): ArrayLike<unknown>[] {
  const ap = d.airport;
  return [d.roads.nodes, d.roads.edges, d.ped.nodes, d.benches, d.busStops, d.groupSpots, d.props, d.parkedCars, ap?.runways ?? EMPTY, ap?.stands ?? EMPTY, ap?.helipads ?? EMPTY];
}

function singles(d: CityData): (Vec3 | null)[] {
  const ap = d.airport;
  return [ap?.gate?.position ?? null, ap?.terminal ?? null, ap?.tower ?? null];
}

function edgePoints(d: CityData): number {
  let n = 0;
  const edges = d.roads.edges;
  for (let i = 0; i < edges.length; i++) n += edges[i].points.length;
  return n;
}

function buildPlan(d: CityData): Plan {
  const seen = new Set<Vec3>();
  const pts: Vec3[] = [];
  const add = (p: Vec3 | undefined | null) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    pts.push(p);
  };
  for (const n of d.roads.nodes) add(n.p);
  for (const e of d.roads.edges) for (const p of e.points) add(p);
  for (const n of d.ped.nodes) add(n.p);
  for (const b of d.benches) add(b.p);
  for (const b of d.busStops) add(b.p);
  for (const g of d.groupSpots) add(g);
  for (const p of d.props) add(p.p);
  for (const c of d.parkedCars) add(c.p);
  const ap = d.airport;
  if (ap) {
    for (const r of ap.runways) {
      add(r.a);
      add(r.b);
    }
    for (const s of ap.stands) add(s.p);
    for (const h of ap.helipads ?? []) add(h.p); // T5 hook (S02): helipads + gate of the home airport
    if (ap.gate) add(ap.gate.position);
    add(ap.terminal);
    add(ap.tower);
  }
  const arrs = walked(d);
  return { data: d, arrs, lens: arrs.map((a) => a.length), edgePts: edgePoints(d), singles: singles(d), pts };
}

function same(p: Plan, i: number, a: ArrayLike<unknown>): boolean {
  return p.arrs[i] === a && p.lens[i] === a.length;
}

/** Is the plan still exactly what buildPlan(d) would make? Allocation-free. */
function valid(p: Plan, d: CityData): boolean {
  if (p.data !== d) return false;
  const ap = d.airport;
  if (!same(p, 0, d.roads.nodes) || !same(p, 1, d.roads.edges) || !same(p, 2, d.ped.nodes) || !same(p, 3, d.benches)) return false;
  if (!same(p, 4, d.busStops) || !same(p, 5, d.groupSpots) || !same(p, 6, d.props) || !same(p, 7, d.parkedCars)) return false;
  if (!same(p, 8, ap?.runways ?? EMPTY) || !same(p, 9, ap?.stands ?? EMPTY) || !same(p, 10, ap?.helipads ?? EMPTY)) return false;
  const s = p.singles;
  if (s[0] !== (ap?.gate?.position ?? null) || s[1] !== (ap?.terminal ?? null) || s[2] !== (ap?.tower ?? null)) return false;
  return edgePoints(d) === p.edgePts;
}

/** Build the deduped point list now (Game: after the world init, so the first shift doesn't pay for it). */
export function prepareCityDataShift(d: CityData | null | undefined): void {
  if (d && !(plan && valid(plan, d))) plan = buildPlan(d);
}

/** Forget the point list (call if you replace CityData points or array elements in place). */
export function invalidateCityDataShift(): void {
  plan = null;
}

function v(p: Vec3 | undefined | null): void {
  if (!p) return;
  p.x -= dx;
  p.z -= dz;
}

function pose(p: Pose | undefined | null): void {
  v(p?.position);
}

function rect(r: { minX: number; maxX: number; minZ: number; maxZ: number } | undefined | null): void {
  if (!r) return;
  r.minX -= dx;
  r.maxX -= dx;
  r.minZ -= dz;
  r.maxZ -= dz;
}

export function shiftCityData(d: CityData, sx: number, sz: number): void {
  if (!plan || !valid(plan, d)) plan = buildPlan(d);
  dx = sx;
  dz = sz;
  const pts = plan.pts;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    p.x -= sx;
    p.z -= sz;
  }
  const wa = d.wanderAreas;
  for (let i = 0; i < wa.length; i++) rect(wa[i]);
  const bs = d.buildings;
  for (let i = 0; i < bs.length; i++) {
    const b = bs[i];
    b.x -= sx;
    b.z -= sz;
  }
  pose(d.spawn);
  pose(d.garage);
  pose(d.jumpRamp);
  d.coast.seaWallZ -= sz;
  d.coast.shoreZ -= sz;
  const ap = d.airport;
  if (ap) {
    pose(ap.carPark);
    rect(ap.bounds);
  }
  if (d.pois) for (let i = 0; i < d.pois.length; i++) pose(d.pois[i].pose);
  const c = d.concert;
  if (c) {
    v(c.stage);
    v(c.screen);
    rect(c.floor);
    rect(c.bounds);
    const parts = c.parts;
    if (parts)
      for (let i = 0; i < parts.length; i++) {
        parts[i].cx -= sx;
        parts[i].cz -= sz;
      }
  }
  rect(d.island);
  // districtGrid is indexed in ABSOLUTE space: world.districtAt() must add ctx.origin.offset before indexing.
}
