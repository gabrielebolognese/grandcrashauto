import { hash32 } from '../../core/rng';
import { len2 } from '../../core/math';
import { getNode, nodeFrame, nodeY, otherEnd, presentIncident, isMinor } from './lattice';
import { H, checkSeed, dryLand, onSeedChange } from './terrainSample';
import { K_TUNNEL, halfPavedAt, laneStart, laneWOf, lanesAt, type EdgeRoute } from './route';
import { TOLL_HOOK } from './tollHook';

/**
 * T5-N01 · The Knot: stack interchanges at the big highway junctions (PURE, worker-safe, ABSOLUTE coordinates).
 *
 * Topology (`knotTopo(nodeKey)`, a pure function of the seed and the node): a lattice junction with ≥ 3 highway edges,
 * on dry land, becomes a 3-level (degree 3, chance 0.5) or 4-level stack (degree 4, chance 0.7); Seaview Junction
 * (`jCE`) is always the 5-level hero knot. The at-grade fork stays (level 0: both through roads and the R01 fork);
 * every turn gets its own flyover: right turns on level 1 (12 m), the second through road on level 2 (24 m), left
 * turns / U-turns on level 3 (36 m), and on the hero the express flyovers (level 2), the sweeping flyovers (level 4,
 * 52 m) and the Ramp to Nowhere (64 m, it ends in mid-air). Each arm gets cut stations at D, D + gap, … from the node:
 * exit k (right of the inbound carriageway) and entry k (right of the outbound one) share cut k. Highways (nav graph)
 * and R04 Lanes split the arm's route at its cuts (`knotCutsOf`), chunkBuild opens the guardrails there.
 *
 * Geometry (`knotModelGen(topo, routeOf)`): the ramps are laid from the REAL routes of the arms (the cut points on
 * their outer lanes): a cubic Bézier plan (splayed off the carriageway), an eased constant-grade profile up to the
 * level, a clearance check against the arm roads and the ramps already laid (a ramp that fails is re-laid one level up),
 * D03 points every `pieceSamples` samples, piers every 2nd point where nothing is under them, parapet lamps.
 */

export const KNOT = {
  on: true as boolean,
  chance4: 0.7,
  chance3: 0.5,
  /** deck height above the node's road per level (m) */
  levelH: [0, 12, 24, 36, 52],
  nowhereH: 64,
  grade: 0.06,
  /** level 4 + the Ramp to Nowhere (the hero's long sweeps) */
  gradeTop: 0.075,
  /** m of grade easing at the start / end of a climb */
  ease: 60,
  /** first cut from the node by level count, gap between cuts (m) */
  D3: 470,
  D4: 560,
  D5: 600,
  gap: 120,
  /** sample spacing (m), samples per D03 deck piece */
  ds: 7,
  pieceSamples: 3,
  width1: 9,
  width2: 12.5,
  thick: 1.8,
  parapet: 1.1,
  /** clear height between stacked decks (deck bottom → deck top) */
  clear: 6.5,
  /** start / end splay of a ramp off its carriageway (rad) */
  splay: 0.1,
  /** knot footprint radius (m): rail gaps, places, streaming */
  footprint: 1700,
  /** guardrails open this far around a cut (m) */
  railGap: 170,
  /** m at a ramp's start (exits) / end (entries) without the inner (highway-side) parapet: the gore */
  gore: 85,
};

export type RampKind = 'right' | 'left' | 'through' | 'uturn' | 'express' | 'sweep' | 'nowhere';

export interface KnotArm {
  edge: string;
  /** unit chord direction from the node toward the arm's far node */
  dx: number;
  dz: number;
  main: boolean;
  /** the knot node is the edge's `a` end */
  atA: boolean;
  /** ramp ids by cut index (exits: leave the inbound carriageway, entries: join the outbound one) */
  exits: number[];
  entries: number[];
  /** number of cut stations on this arm */
  cuts: number;
}

export interface RampTopo {
  id: number;
  from: number;
  /** arm index, −1 = the Ramp to Nowhere */
  to: number;
  kind: RampKind;
  level: number;
  lanes: number;
  exitK: number;
  entryK: number;
}

export interface KnotTopo {
  key: string;
  name: string;
  x: number;
  z: number;
  /** road height at the node */
  y: number;
  levels: number;
  hero: boolean;
  D: number;
  arms: KnotArm[];
  ramps: RampTopo[];
}

export interface KnotCut {
  /** station on the route */
  s: number;
  /** stable key: `<node>|<edge>|<k>` */
  key: string;
  node: string;
  arm: number;
  k: number;
}

export interface KnotRamp {
  id: number;
  key: string;
  kind: RampKind;
  level: number;
  lanes: number;
  width: number;
  from: number;
  to: number;
  /** cut keys at the start / end (null = the Ramp to Nowhere's lip) */
  cutA: string;
  cutB: string | null;
  n: number;
  ds: number;
  L: number;
  x: Float64Array;
  z: Float64Array;
  y: Float64Array;
  tx: Float32Array;
  tz: Float32Array;
  /** sample index of each D03 point (deck pieces between consecutive points) */
  points: number[];
  /** indices into `points` that stand on a pier */
  piers: number[];
  /** lamps: sample index, side (±1) */
  lamps: number[];
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

export interface KnotModel {
  key: string;
  topo: KnotTopo;
  ramps: KnotRamp[];
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  maxY: number;
  /** the Ramp to Nowhere's lip (ABSOLUTE) + heading */
  lip: { x: number; y: number; z: number; dx: number; dz: number; ramp: number } | null;
}

// ───────────────────────────── topology ─────────────────────────────
const topoCache = new Map<string, KnotTopo | null>();
const cutCache = new WeakMap<EdgeRoute, KnotCut[]>();
onSeedChange(() => topoCache.clear());

const LEVEL_OF: Record<RampKind, number> = { right: 1, through: 2, express: 2, left: 3, uturn: 3, sweep: 4, nowhere: 4 };

/** The stack interchange at a highway junction, or null (flat junction / not a junction). */
export function knotTopo(key: string): KnotTopo | null {
  if (!KNOT.on) return null;
  const seed = checkSeed();
  const c = topoCache.get(key);
  if (c !== undefined) return c;
  let t: KnotTopo | null = null;
  try {
    t = buildTopo(key, seed);
  } catch {
    t = null;
  }
  if (topoCache.size > 4000) topoCache.clear();
  topoCache.set(key, t);
  return t;
}

function buildTopo(key: string, seed: number): KnotTopo | null {
  const hero = key === 'jCE';
  if (!hero && key.indexOf(',') < 0) return null; // exits, bridge nodes, gates, country ('c…') keys
  if (key.charCodeAt(0) === 99 /* c */ || key.startsWith('g:')) return null;
  const n = getNode(key);
  if (!n || (n.kind !== 'lattice' && n.kind !== 'junction' && n.kind !== 'coast')) return null;
  const inc = presentIncident(key).filter((e) => !isMinor(e.cls) && !e.mega && !e.sky);
  if (inc.length < 3) return null;
  let levels = 0;
  if (hero) levels = 5;
  else {
    if (!dryLand(n.x, n.z, 450)) return null;
    const h = hash32(seed, 0x6b6e6f74, Math.round(n.x), Math.round(n.z)) / 4294967296;
    if (inc.length >= 4) levels = h < KNOT.chance4 ? 4 : 0;
    else levels = h < KNOT.chance3 ? 3 : 0;
  }
  if (!levels) return null;
  const frame = nodeFrame(key);
  const arms: KnotArm[] = [];
  for (const e of inc) {
    const o = getNode(otherEnd(e, key));
    const end = frame.get(e.key);
    if (!o || !end) continue;
    const dx = o.x - n.x, dz = o.z - n.z, l = len2(dx, dz) || 1;
    arms.push({ edge: e.key, dx: dx / l, dz: dz / l, main: end.main, atA: e.a === key, exits: [], entries: [], cuts: 0 });
  }
  if (arms.length < 3) return null;
  const ramps: RampTopo[] = [];
  const add = (from: number, to: number, kind: RampKind): void => {
    const lanes = kind === 'express' || (kind === 'through' && levels >= 4) ? 2 : 1;
    let level = LEVEL_OF[kind];
    // a 4-level stack: right turns + the second through road on level 1, left turns on 2 (the clearance check puts the
    // ones that cross onto 3); a 3-level trumpet-stack: rights on 1, the rest on 2
    if (levels === 4) level = kind === 'right' || kind === 'through' ? 1 : kind === 'left' || kind === 'uturn' ? 2 : level;
    if (levels === 3) level = kind === 'right' ? 1 : 2;
    ramps.push({ id: ramps.length, from, to, kind, level: Math.min(level, levels - 1), lanes, exitK: 0, entryK: 0 });
  };
  for (let a = 0; a < arms.length; a++)
    for (let b = 0; b < arms.length; b++) {
      if (a === b) continue;
      const A = arms[a], B = arms[b];
      // inbound travel = −A.dir, outbound = B.dir
      const ix = -A.dx, iz = -A.dz;
      const dot = ix * B.dx + iz * B.dz;
      const cross = ix * B.dz - iz * B.dx; // > 0: right turn (right of travel = (−fz, fx))
      if (dot > 0.7) {
        if (A.main && B.main) {
          if (hero) add(a, b, 'express');
          continue; // the through road stays at grade
        }
        add(a, b, 'through');
      } else if (dot < -0.6) add(a, b, 'uturn');
      else if (cross > 0) add(a, b, 'right');
      else add(a, b, 'left');
    }
  if (hero) {
    const base = ramps.length;
    for (let k = 0; k < base; k++) if (ramps[k].kind === 'left' || ramps[k].kind === 'uturn') add(ramps[k].from, ramps[k].to, 'sweep');
  }
  // the Ramp to Nowhere: from the arm whose inbound travel points most at the city (hero) / the first main arm
  let na = arms.findIndex((a) => a.main);
  if (na < 0) na = 0;
  if (hero) {
    let best = Infinity;
    arms.forEach((a, k) => {
      const tx = -n.x, tz = -n.z, tl = len2(tx, tz) || 1;
      const d = a.dx * (tx / tl) + a.dz * (tz / tl); // arm pointing AWAY from the city = inbound travel toward it
      if (d < best) {
        best = d;
        na = k;
      }
    });
  }
  ramps.push({ id: ramps.length, from: na, to: -1, kind: 'nowhere', level: levels - 1, lanes: 1, exitK: 0, entryK: -1 });
  // cut order per arm: low levels nearest the node (the high ones need the run-up)
  for (let a = 0; a < arms.length; a++) {
    const ex = ramps.filter((r) => r.from === a).sort((p, q) => (p.kind === 'nowhere' ? 1 : 0) - (q.kind === 'nowhere' ? 1 : 0) || p.level - q.level || p.id - q.id);
    ex.forEach((r, k) => {
      r.exitK = k;
      arms[a].exits.push(r.id);
    });
    const en = ramps.filter((r) => r.to === a).sort((p, q) => p.level - q.level || p.id - q.id);
    en.forEach((r, k) => {
      r.entryK = k;
      arms[a].entries.push(r.id);
    });
    arms[a].cuts = Math.max(ex.length, en.length);
  }
  const D = levels >= 5 ? KNOT.D5 : levels === 4 ? KNOT.D4 : KNOT.D3;
  const name = hero ? 'The Knot' : `${n.name} Knot`;
  return { key, name, x: n.x, z: n.z, y: nodeY(key), levels, hero, D, arms, ramps };
}

/** Distance from the node of cut k on an arm. */
export function cutDistance(t: KnotTopo, k: number): number {
  return t.D + k * KNOT.gap;
}

/** Station on route r of a distance d from the knot node at its a / b end. */
function stationOf(r: EdgeRoute, atA: boolean, d: number): number {
  return atA ? d : r.L - d;
}

/**
 * The knot cuts of a highway route (both ends), sorted by station. Pure function of the route: Highways' nav graph,
 * R04 Lanes and the knot feature all split / join at exactly these stations. A cut inside a tunnel or too near the
 * other end is dropped (its ramps are not built).
 */
export function knotCutsOf(r: EdgeRoute): KnotCut[] {
  const c = cutCache.get(r);
  if (c) return c;
  const out: KnotCut[] = [];
  if (!isMinor(r.cls) && KNOT.on) {
    for (const atA of [true, false]) {
      const node = atA ? r.desc.a.key : r.desc.b.key;
      const t = knotTopo(node);
      if (!t) continue;
      const arm = t.arms.findIndex((a) => a.edge === r.key);
      if (arm < 0) continue;
      for (let k = 0; k < t.arms[arm].cuts; k++) {
        const d = cutDistance(t, k);
        if (d > r.L - 220) continue;
        const s = stationOf(r, atA, d);
        const i = Math.max(0, Math.min(r.n, Math.round(s / r.ds)));
        if (r.kind[i] === K_TUNNEL) continue;
        out.push({ s, key: `${node}|${r.key}|${k}`, node, arm, k });
      }
    }
  }
  // T5-N08: a Gridlock Gate toll plaza splits the route at its window ends (booth roads fan out / merge back there)
  if (TOLL_HOOK.cuts && !isMinor(r.cls)) for (const c of TOLL_HOOK.cuts(r)) out.push(c);
  out.sort((p, q) => p.s - q.s);
  // two knots' cuts never interleave closer than 40 m (a very short edge between two knots)
  for (let q = out.length - 1; q > 0; q--) if (out[q].s - out[q - 1].s < 40) out.splice(q, 1);
  cutCache.set(r, out);
  return out;
}

/** chunkBuild: the guardrails open around the knot cuts (both sides). */
export function knotRailGap(r: EdgeRoute, s: number): boolean {
  const cuts = knotCutsOf(r);
  for (let q = 0; q < cuts.length; q++) if (Math.abs(cuts[q].s - s) < KNOT.railGap) return true;
  return false;
}

// ───────────────────────────── geometry ─────────────────────────────
interface RoutePt {
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  bank: number;
}
const _rp: RoutePt = { x: 0, y: 0, z: 0, tx: 0, tz: 0, bank: 0 };

function routeAt(r: EdgeRoute, s: number, out: RoutePt): RoutePt {
  const f = Math.max(0, Math.min(r.n - 1e-6, s / r.ds));
  const i = Math.floor(f), u = f - i;
  out.x = r.x[i] + (r.x[i + 1] - r.x[i]) * u;
  out.z = r.z[i] + (r.z[i + 1] - r.z[i]) * u;
  out.y = r.y[i] + (r.y[i + 1] - r.y[i]) * u;
  const tx = r.tx[i] + (r.tx[i + 1] - r.tx[i]) * u, tz = r.tz[i] + (r.tz[i + 1] - r.tz[i]) * u;
  const tl = len2(tx, tz) || 1;
  out.tx = tx / tl;
  out.tz = tz / tl;
  out.bank = r.bank[i] + (r.bank[i + 1] - r.bank[i]) * u;
  return out;
}

/** The ramp centre beside a carriageway at a cut (its inner edge on the outer shoulder): position + travel direction
 *  (ABSOLUTE). The guardrail is open there (knotRailGap) and the ramp's inner parapet starts after the gore. */
function lanePointAt(r: EdgeRoute, s: number, sign: number, hw: number): { x: number; y: number; z: number; fx: number; fz: number } {
  const p = routeAt(r, s, _rp);
  const lat = halfPavedAt(r, s) - 1.2 + hw;
  const l = sign * lat; // lateral in the +s frame (right of +s)
  return { x: p.x - p.tz * l, y: p.y - p.bank * l + 0.03, z: p.z + p.tx * l, fx: p.tx * sign, fz: p.tz * sign };
}

const rot = (fx: number, fz: number, a: number): [number, number] => {
  // rotate a unit heading by a (rad) toward its right (right of (fx, fz) = (−fz, fx))
  const c = Math.cos(a), s = Math.sin(a);
  return [fx * c - fz * s, fz * c + fx * s];
};

/** Arc-length resample of a cubic Bézier at spacing ds. */
function bezier(p0x: number, p0z: number, p1x: number, p1z: number, p2x: number, p2z: number, p3x: number, p3z: number, ds: number): { x: number[]; z: number[] } {
  const chord = len2(p3x - p0x, p3z - p0z) + len2(p1x - p0x, p1z - p0z) + len2(p3x - p2x, p3z - p2z);
  const N = Math.max(48, Math.ceil(chord / 3));
  const bx: number[] = [], bz: number[] = [], cum: number[] = [0];
  for (let k = 0; k <= N; k++) {
    const t = k / N, u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    bx.push(a * p0x + b * p1x + c * p2x + d * p3x);
    bz.push(a * p0z + b * p1z + c * p2z + d * p3z);
    if (k > 0) cum.push(cum[k - 1] + len2(bx[k] - bx[k - 1], bz[k] - bz[k - 1]));
  }
  const L = cum[N];
  const n = Math.max(2, Math.round(L / ds));
  const x: number[] = [], z: number[] = [];
  let j = 0;
  for (let i = 0; i <= n; i++) {
    const s = (L * i) / n;
    while (j < N - 1 && cum[j + 1] < s) j++;
    const u = Math.max(0, Math.min(1, (s - cum[j]) / Math.max(1e-6, cum[j + 1] - cum[j])));
    x.push(bx[j] + (bx[j + 1] - bx[j]) * u);
    z.push(bz[j] + (bz[j + 1] - bz[j]) * u);
  }
  return { x, z };
}

/** Height reached s m into an eased constant-grade climb. */
function climb(s: number, g: number, E: number): number {
  if (s <= 0) return 0;
  return s < E ? (g * s * s) / (2 * E) : g * (s - E / 2);
}

function profile(n: number, ds: number, y0: number, y1: number, top: number, g: number, nowhere: boolean): Float64Array {
  const E = KNOT.ease;
  const L = n * ds;
  const y = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const s = i * ds;
    let v = y0 + climb(s, g, E);
    if (!nowhere) v = Math.min(v, y1 + climb(L - s, g, E));
    y[i] = Math.min(v, top);
  }
  // round the plateau corners (ends pinned to the carriageway)
  const t = new Float64Array(n + 1);
  for (let pass = 0; pass < 4; pass++) {
    for (let i = 1; i < n; i++) t[i] = 0.25 * y[i - 1] + 0.5 * y[i] + 0.25 * y[i + 1];
    for (let i = 3; i < n - (nowhere ? 0 : 3); i++) y[i] = t[i];
  }
  if (nowhere) {
    // the lip kicks up over the last 35 m
    for (let i = 0; i <= n; i++) {
      const e = i * ds - (L - 35);
      if (e > 0) y[i] += e * e * 0.0016;
    }
  }
  y[0] = y0;
  if (!nowhere) y[n] = y1;
  return y;
}

/** Spatial grid of deck / road samples for the clearance check (cell 32 m). */
class ClearGrid {
  private cells = new Map<number, number[]>();
  /** per entry: x, z, y, half width */
  private data: number[] = [];
  private owner: number[] = [];
  private static key(cx: number, cz: number): number {
    return (cx + 1048576) * 2097152 + (cz + 1048576);
  }
  add(x: number, z: number, y: number, hw: number, owner: number): void {
    const id = this.owner.length;
    this.data.push(x, z, y, hw);
    this.owner.push(owner);
    const k = ClearGrid.key(Math.floor(x / 32), Math.floor(z / 32));
    let a = this.cells.get(k);
    if (!a) this.cells.set(k, (a = []));
    a.push(id);
  }
  /** Calls fn(owner, dist, dy = otherY − y, otherHalfWidth) for entries within r; stops when fn returns true. */
  near(x: number, z: number, y: number, r: number, fn: (owner: number, d: number, dy: number, hw: number) => boolean): boolean {
    const c0x = Math.floor((x - r) / 32), c1x = Math.floor((x + r) / 32), c0z = Math.floor((z - r) / 32), c1z = Math.floor((z + r) / 32);
    for (let cx = c0x; cx <= c1x; cx++)
      for (let cz = c0z; cz <= c1z; cz++) {
        const a = this.cells.get(ClearGrid.key(cx, cz));
        if (!a) continue;
        for (const id of a) {
          const o = id * 4;
          const d = len2(this.data[o] - x, this.data[o + 1] - z);
          if (d > r) continue;
          if (fn(this.owner[id], d, this.data[o + 2] - y, this.data[o + 3])) return true;
        }
      }
    return false;
  }
}

const ROUTE_OWNER = 1_000_000;

/**
 * The knot's ramps from the routes of its arms (null while one is missing). Generator: yields after every ramp (the
 * caller time-slices it). Deterministic for the same routes.
 */
export function* knotModelGen(t: KnotTopo, routeOf: (edgeKey: string) => EdgeRoute | null | undefined): Generator<void, KnotModel | null> {
  const routes: EdgeRoute[] = [];
  for (const a of t.arms) {
    const r = routeOf(a.edge);
    if (!r) return null;
    routes.push(r);
  }
  const cutsOf = routes.map((r) => knotCutsOf(r));
  const cutOn = (arm: number, k: number): KnotCut | null => cutsOf[arm].find((c) => c.node === t.key && c.arm === arm && c.k === k) ?? null;
  const grid = new ClearGrid();
  // the arm roads within the footprint
  const R = KNOT.footprint + 400;
  routes.forEach((r, ai) => {
    for (let i = 0; i <= r.n; i++) {
      if (len2(r.x[i] - t.x, r.z[i] - t.z) > R) continue;
      grid.add(r.x[i], r.z[i], r.y[i], halfPavedAt(r, i * r.ds), ROUTE_OWNER + ai);
    }
  });
  yield;
  const ds = KNOT.ds;
  const ramps: KnotRamp[] = [];
  const order = [...t.ramps].sort((p, q) => (p.kind === 'nowhere' ? 1 : 0) - (q.kind === 'nowhere' ? 1 : 0) || p.level - q.level || p.id - q.id);
  let lip: KnotModel['lip'] = null;
  for (const rt of order) {
    const A = t.arms[rt.from];
    const ca = cutOn(rt.from, rt.exitK);
    if (!ca) continue;
    const ra = routes[rt.from];
    // inbound travel on arm A: toward the node = −s when the node is at a
    const sa = A.atA ? -1 : 1;
    const lanes = rt.lanes;
    const width = lanes >= 2 ? KNOT.width2 : KNOT.width1;
    const hw = width / 2;
    const P0 = lanePointAt(ra, ca.s, sa, hw);
    const nowhere = rt.kind === 'nowhere';
    let P3: { x: number; y: number; z: number; fx: number; fz: number };
    let cb: KnotCut | null = null;
    let rb: EdgeRoute | null = null;
    if (nowhere) {
      // ends in mid-air past the node, aimed along the inbound travel (over the whole interchange)
      const fx = P0.fx, fz = P0.fz;
      const past = t.hero ? 320 : 240;
      const [rx, rz] = [-fz, fx];
      P3 = { x: t.x + fx * past + rx * 30, y: 0, z: t.z + fz * past + rz * 30, fx, fz };
    } else {
      const B = t.arms[rt.to];
      cb = cutOn(rt.to, rt.entryK);
      if (!cb) continue;
      rb = routes[rt.to];
      const sb = B.atA ? 1 : -1; // outbound = away from the node
      P3 = lanePointAt(rb, cb.s, sb, hw);
    }
    const [t0x, t0z] = rot(P0.fx, P0.fz, KNOT.splay);
    const [t3x, t3z] = nowhere ? [P3.fx, P3.fz] : rot(P3.fx, P3.fz, -KNOT.splay);
    const chord = len2(P3.x - P0.x, P3.z - P0.z);
    const turn = Math.acos(Math.max(-1, Math.min(1, P0.fx * P3.fx + P0.fz * P3.fz)));
    let k = Math.max(0.42 * chord, 120 + 300 * Math.max(0, Math.min(1, (turn - 1) / (Math.PI - 1))));
    if (rt.kind === 'through' || rt.kind === 'express' || nowhere) k = 0.36 * chord;
    if (rt.kind === 'sweep') k *= 1.3;
    if (rt.kind === 'right') k = Math.max(0.38 * chord, 90);
    const pl = bezier(P0.x, P0.z, P0.x + t0x * k, P0.z + t0z * k, P3.x - t3x * k, P3.z - t3z * k, P3.x, P3.z, ds);
    const n = pl.x.length - 1;
    const x = Float64Array.from(pl.x), z = Float64Array.from(pl.z);
    // never below the attach points (an arm on a bridge / a slope): the deck climbs, it never dives off the start
    const floor = nowhere ? P0.y + 20 : Math.max(P0.y, P3.y) + 7;
    const top = (lv: number): number => Math.max(floor, t.y + (nowhere ? KNOT.nowhereH * (t.hero ? 1 : 0.75) : KNOT.levelH[Math.min(4, lv)] + (t.hero && lv >= 4 ? 4 : 0)));
    // clearance: re-lay one level up while it fails (the Ramp to Nowhere keeps its height)
    let level = rt.level;
    let y = profile(n, ds, P0.y, P3.y, top(level), level >= 4 || nowhere ? KNOT.gradeTop : KNOT.grade, nowhere);
    const maxLevel = 4;
    const conflicts = (yy: Float64Array): number => {
      let c = 0;
      const L = n * ds;
      for (let i = 0; i <= n; i += 2) {
        const s = i * ds;
        const yi = yy[i];
        grid.near(x[i], z[i], yi, hw + 18, (owner, d, dy, ohw) => {
          if (owner >= ROUTE_OWNER) {
            const ai = owner - ROUTE_OWNER;
            if ((ai === rt.from && s < 320) || (ai === rt.to && L - s < 320)) return false;
            if (d < hw + ohw + 0.5 && -dy < KNOT.clear + KNOT.thick && -dy > -4) c++;
          } else if (d < hw + ohw + 0.8 && Math.abs(dy) < KNOT.clear + KNOT.thick) c++;
          return false;
        });
      }
      return c;
    };
    if (!nowhere) {
      let best = conflicts(y), bestLevel = level, bestY = y;
      while (best > 0 && level < maxLevel) {
        level++;
        const yy = profile(n, ds, P0.y, P3.y, top(level), level >= 4 ? KNOT.gradeTop : KNOT.grade, false);
        const c = conflicts(yy);
        if (c < best) {
          best = c;
          bestLevel = level;
          bestY = yy;
        }
      }
      level = bestLevel;
      y = bestY;
    }
    // tangents
    const tx = new Float32Array(n + 1), tz = new Float32Array(n + 1);
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (let i = 0; i <= n; i++) {
      const a = Math.max(0, i - 1), b = Math.min(n, i + 1);
      const dx = x[b] - x[a], dz = z[b] - z[a], l = len2(dx, dz) || 1;
      tx[i] = dx / l;
      tz[i] = dz / l;
      minX = Math.min(minX, x[i]);
      maxX = Math.max(maxX, x[i]);
      minZ = Math.min(minZ, z[i]);
      maxZ = Math.max(maxZ, z[i]);
    }
    // D03 points (every pieceSamples samples, the last one at the end)
    const points: number[] = [];
    for (let i = 0; i < n; i += KNOT.pieceSamples) points.push(i);
    if (points[points.length - 1] !== n) {
      if (n - points[points.length - 1] < 2 && points.length > 1) points[points.length - 1] = n;
      else points.push(n);
    }
    // piers: every 2nd point where the deck is up and nothing (road / lower deck) is under it
    const piers: number[] = [];
    for (let p = 2; p < points.length - 1; p += 2) {
      const i = points[p];
      const bottom = y[i] - KNOT.thick;
      const g = H(x[i], z[i]);
      if (bottom - g < 3) continue;
      const blocked = grid.near(x[i], z[i], y[i], 40, (owner, d, dy, ohw) => {
        if (dy > -1) return false; // only things below this deck
        return owner >= ROUTE_OWNER ? d < ohw + 2.5 : d < ohw + 2;
      });
      if (!blocked) piers.push(p);
    }
    const lamps: number[] = [];
    for (let i = 4, side = 1; i < n - 3; i += 6, side = -side) lamps.push(i, side);
    const key = `${t.key}#${rt.id}`;
    const ramp: KnotRamp = {
      id: rt.id, key, kind: rt.kind, level, lanes, width, from: rt.from, to: rt.to, cutA: ca.key, cutB: cb ? cb.key : null,
      n, ds, L: n * ds, x, z, y, tx, tz, points, piers, lamps, minX, minZ, maxX, maxZ,
    };
    ramps.push(ramp);
    for (let i = 0; i <= n; i++) grid.add(x[i], z[i], y[i], hw, rt.id);
    if (nowhere) lip = { x: x[n], y: y[n], z: z[n], dx: tx[n], dz: tz[n], ramp: rt.id };
    yield;
  }
  if (!ramps.length) return null;
  ramps.sort((p, q) => p.id - q.id);
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, maxY = -Infinity;
  for (const r of ramps) {
    minX = Math.min(minX, r.minX);
    minZ = Math.min(minZ, r.minZ);
    maxX = Math.max(maxX, r.maxX);
    maxZ = Math.max(maxZ, r.maxZ);
    for (let i = 0; i <= r.n; i++) maxY = Math.max(maxY, r.y[i]);
  }
  return { key: t.key, topo: t, ramps, minX, minZ, maxX, maxZ, maxY, lip };
}

/** Drain knotModelGen (tests / one-shot callers). */
export function buildKnotModel(t: KnotTopo, routeOf: (edgeKey: string) => EdgeRoute | null | undefined): KnotModel | null {
  const g = knotModelGen(t, routeOf);
  let s = g.next();
  while (!s.done) s = g.next();
  return s.value;
}

/** Lattice node keys of the knots whose node lies within r of (ax, az): scans the lattice cells around it. */
export function knotKeysNear(ax: number, az: number, r: number, cell: number, rowZ0: number): string[] {
  const out: string[] = [];
  const i0 = Math.floor((ax - r) / cell) - 1, i1 = Math.ceil((ax + r) / cell) + 1;
  const j0 = Math.floor((rowZ0 - (az + r)) / cell) - 1, j1 = Math.ceil((rowZ0 - (az - r)) / cell) + 1;
  const keys: string[] = ['jCE'];
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) keys.push(`${i},${j}`);
  for (const k of keys) {
    const n = getNode(k);
    if (!n || len2(n.x - ax, n.z - az) > r) continue;
    if (knotTopo(k)) out.push(k);
  }
  return out;
}
