import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { RoadEdge, RoadGraph, RoadNode } from '../../world/types';
import { PARADE } from './config';

/**
 * T8-N02 · the parade route: a near-straight polyline along roads, stored in ABSOLUTE x / z (origin-safe), sampled by
 * arc length. City routes = the longest chain of the city road graph turning ≤ 25° per node (boulevards preferred);
 * `here` routes = the road under a point extended both ways; no road = a straight line along the view.
 */
export class Route {
  readonly ax: Float64Array;
  readonly az: Float64Array;
  readonly y: Float32Array;
  /** Cumulative arc length at each point. */
  readonly s: Float64Array;
  readonly length: number;
  /** Half asphalt width (m) and sidewalk width (m, 0 = none: the crowd stands on the shoulder). */
  readonly halfW: number;
  readonly sidewalk: number;

  constructor(
    ax: number[],
    az: number[],
    y: number[],
    halfW: number,
    sidewalk: number,
    readonly name: string,
  ) {
    const n = ax.length;
    this.ax = Float64Array.from(ax);
    this.az = Float64Array.from(az);
    this.y = Float32Array.from(y);
    this.s = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      const dx = ax[i] - ax[i - 1], dz = az[i] - az[i - 1];
      this.s[i] = this.s[i - 1] + Math.sqrt(dx * dx + dz * dz);
    }
    this.length = this.s[n - 1];
    this.halfW = halfW;
    this.sidewalk = sidewalk;
  }

  private seg = 0;

  /**
   * Point at arc length `d` (clamped) → out (LOCAL: absolute − origin), tangent → dir (unit, y 0). Returns the yaw of
   * the tangent. Allocation-free; caches the last segment (callers walk along it).
   */
  sample(ctx: GameContext, d: number, out: THREE.Vector3, dir?: THREE.Vector3): number {
    const s = this.s;
    const n = s.length;
    d = d < 0 ? 0 : d > this.length ? this.length : d;
    let i = this.seg;
    if (i >= n - 1) i = n - 2;
    if (s[i] > d) {
      while (i > 0 && s[i] > d) i--;
    } else {
      while (i < n - 2 && s[i + 1] < d) i++;
    }
    this.seg = i;
    const l = s[i + 1] - s[i];
    const t = l > 1e-6 ? (d - s[i]) / l : 0;
    const o = ctx.origin.offset;
    const dx = this.ax[i + 1] - this.ax[i], dz = this.az[i + 1] - this.az[i];
    out.set(this.ax[i] + dx * t - o.x, this.y[i] + (this.y[i + 1] - this.y[i]) * t, this.az[i] + dz * t - o.z);
    const dl = Math.sqrt(dx * dx + dz * dz) || 1;
    if (dir) dir.set(dx / dl, 0, dz / dl);
    return Math.atan2(dx, dz);
  }

  /** Arc length of the point of the route nearest to ABSOLUTE (x, z) (coarse: segment projections). */
  project(x: number, z: number): { d: number; dist: number } {
    let best = Infinity, bd = 0;
    for (let i = 0; i < this.ax.length - 1; i++) {
      const x0 = this.ax[i], z0 = this.az[i];
      const dx = this.ax[i + 1] - x0, dz = this.az[i + 1] - z0;
      const l2 = dx * dx + dz * dz || 1;
      let t = ((x - x0) * dx + (z - z0) * dz) / l2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = x0 + dx * t - x, pz = z0 + dz * t - z;
      const d2 = px * px + pz * pz;
      if (d2 < best) {
        best = d2;
        bd = this.s[i] + Math.sqrt(l2) * t;
      }
    }
    return { d: bd, dist: Math.sqrt(best) };
  }
}

// ─────────────────────────────── finding routes ───────────────────────────────
interface Chain {
  edges: RoadEdge[];
  /** Per edge: walked a → b (true) or b → a. */
  fwd: boolean[];
  length: number;
}

const BAD = new Set(['highway', 'ramp', 'lot']);

function edgeLen(e: RoadEdge): number {
  let l = 0;
  const p = e.points;
  for (let i = 1; i < p.length; i++) l += Math.sqrt((p[i].x - p[i - 1].x) ** 2 + (p[i].z - p[i - 1].z) ** 2);
  return l;
}

/** Unit direction leaving node `from` along edge e (first segment), or arriving (last segment). */
function dirAt(e: RoadEdge, fromA: boolean, leaving: boolean, out: THREE.Vector3): THREE.Vector3 {
  const p = e.points;
  const n = p.length;
  let a: { x: number; z: number }, b: { x: number; z: number };
  if (fromA) {
    if (leaving) [a, b] = [p[0], p[Math.min(1, n - 1)]];
    else [a, b] = [p[Math.max(0, n - 2)], p[n - 1]];
  } else {
    if (leaving) [a, b] = [p[n - 1], p[Math.max(0, n - 2)]];
    else [a, b] = [p[Math.min(1, n - 1)], p[0]];
  }
  out.set(b.x - a.x, 0, b.z - a.z);
  const l = out.length() || 1;
  return out.multiplyScalar(1 / l);
}

const _d0 = new THREE.Vector3();
const _d1 = new THREE.Vector3();

/** Extend from edge e walked in direction fwd past its end node, greedily (smallest turn ≤ maxTurn). */
function extend(g: RoadGraph, byId: Map<number, RoadNode>, edgeById: Map<number, RoadEdge>, e: RoadEdge, fwd: boolean, used: Set<number>, maxLen: number, allowBad: boolean, out: Chain): void {
  const cosMax = Math.cos((PARADE.route.maxTurnDeg * Math.PI) / 180);
  let cur = e, f = fwd;
  for (let guard = 0; guard < 200 && out.length < maxLen; guard++) {
    const endId = f ? cur.b : cur.a;
    const node = byId.get(endId);
    if (!node) break;
    dirAt(cur, f, false, _d0);
    let best: RoadEdge | null = null, bestF = true, bestC = cosMax;
    for (const eid of node.edges) {
      if (eid === cur.id || used.has(eid)) continue;
      const ne = edgeById.get(eid);
      if (!ne || (!allowBad && BAD.has(ne.kind))) continue;
      const nf = ne.a === endId;
      if (!nf && ne.b !== endId) continue;
      dirAt(ne, nf, true, _d1);
      const c = _d0.dot(_d1) + (ne.kind === cur.kind ? 0.02 : 0);
      if (c > bestC) {
        bestC = c;
        best = ne;
        bestF = nf;
      }
    }
    if (!best) break;
    used.add(best.id);
    out.edges.push(best);
    out.fwd.push(bestF);
    out.length += edgeLen(best);
    cur = best;
    f = bestF;
  }
  void g;
}

function chainFrom(g: RoadGraph, byId: Map<number, RoadNode>, edgeById: Map<number, RoadEdge>, e: RoadEdge, maxLen: number, allowBad: boolean): Chain {
  const used = new Set<number>([e.id]);
  const ahead: Chain = { edges: [], fwd: [], length: 0 };
  const back: Chain = { edges: [], fwd: [], length: 0 };
  extend(g, byId, edgeById, e, true, used, maxLen / 2, allowBad, ahead);
  extend(g, byId, edgeById, e, false, used, maxLen / 2, allowBad, back);
  // back chain walked away from e's a: reverse it so it leads INTO e
  const edges: RoadEdge[] = [];
  const fwd: boolean[] = [];
  for (let i = back.edges.length - 1; i >= 0; i--) {
    edges.push(back.edges[i]);
    fwd.push(!back.fwd[i]);
  }
  edges.push(e);
  fwd.push(true);
  for (let i = 0; i < ahead.edges.length; i++) {
    edges.push(ahead.edges[i]);
    fwd.push(ahead.fwd[i]);
  }
  return { edges, fwd, length: back.length + ahead.length + edgeLen(e) };
}

function chainToRoute(ctx: GameContext, c: Chain, name: string): Route {
  const o = ctx.origin.offset;
  const ax: number[] = [], az: number[] = [], y: number[] = [];
  let w = 0, sw = 0, wl = 0;
  for (let k = 0; k < c.edges.length; k++) {
    const e = c.edges[k];
    const p = e.points;
    const n = p.length;
    for (let j = 0; j < n; j++) {
      const q = p[c.fwd[k] ? j : n - 1 - j];
      const x = q.x + o.x, z = q.z + o.z;
      const m = ax.length;
      if (m && (ax[m - 1] - x) ** 2 + (az[m - 1] - z) ** 2 < 0.25) continue;
      ax.push(x);
      az.push(z);
      y.push(q.y);
    }
    const l = edgeLen(e);
    w += e.width * l;
    sw += e.sidewalk * l;
    wl += l;
  }
  return new Route(ax, az, y, Math.max(4, w / Math.max(1, wl) / 2), sw / Math.max(1, wl), name);
}

function indexGraph(g: RoadGraph): { byId: Map<number, RoadNode>; edgeById: Map<number, RoadEdge> } {
  const byId = new Map<number, RoadNode>();
  for (const n of g.nodes) byId.set(n.id, n);
  const edgeById = new Map<number, RoadEdge>();
  for (const e of g.edges) edgeById.set(e.id, e);
  return { byId, edgeById };
}

/** The city's parade route: the longest near-straight multi-lane chain (boulevards weigh more). Null = no city graph. */
export function cityRoute(ctx: GameContext): Route | null {
  const g = ctx.world.data?.roads;
  if (!g || !g.edges.length) return null;
  const { byId, edgeById } = indexGraph(g);
  let best: Chain | null = null, bestScore = -1;
  for (const e of g.edges) {
    if (BAD.has(e.kind) || e.lanes < 2 || e.net) continue;
    const c = chainFrom(g, byId, edgeById, e, 2400, false);
    let score = 0;
    for (const ce of c.edges) score += edgeLen(ce) * (ce.kind === 'boulevard' ? 1.35 : ce.kind === 'street4' ? 1.1 : 1);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  if (!best || best.length < 60) return null;
  return chainToRoute(ctx, best, 'the city boulevard');
}

/** A route on the road nearest to a LOCAL point (city graph, then the world road network), else a straight line. */
export function routeAt(ctx: GameContext, p: THREE.Vector3, yaw: number): Route {
  const graphs: RoadGraph[] = [];
  const cg = ctx.world.data?.roads;
  if (cg) graphs.push(cg);
  try {
    const hg = ctx.highways?.graph;
    if (hg) graphs.push(hg);
  } catch {
    /* highways off */
  }
  let bestE: RoadEdge | null = null, bestG: RoadGraph | null = null, bd = 60 * 60;
  for (const g of graphs) {
    for (const e of g.edges) {
      if (e.kind === 'ramp' || e.kind === 'lot') continue;
      const pts = e.points;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const dx = b.x - a.x, dz = b.z - a.z;
        const l2 = dx * dx + dz * dz || 1;
        let t = ((p.x - a.x) * dx + (p.z - a.z) * dz) / l2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = a.x + dx * t - p.x, ez = a.z + dz * t - p.z;
        const d2 = ex * ex + ez * ez;
        if (d2 < bd) {
          bd = d2;
          bestE = e;
          bestG = g;
        }
      }
    }
  }
  if (bestE && bestG) {
    const { byId, edgeById } = indexGraph(bestG);
    const c = chainFrom(bestG, byId, edgeById, bestE, PARADE.route.hereMax, true);
    if (c.length >= 150) return chainToRoute(ctx, c, 'the road here');
  }
  // no road: a straight 700 m line along the view, following the ground
  const o = ctx.origin.offset;
  const ax: number[] = [], az: number[] = [], y: number[] = [];
  const fx = Math.sin(yaw), fz = Math.cos(yaw);
  for (let i = -35; i <= 35; i++) {
    const x = p.x + fx * i * 10, z = p.z + fz * i * 10;
    let gy = p.y;
    try {
      gy = ctx.world.groundHeightAt(x, z);
    } catch {
      /* world */
    }
    ax.push(x + o.x);
    az.push(z + o.z);
    y.push(gy);
  }
  return new Route(ax, az, y, 7, 0, 'a straight line here');
}
