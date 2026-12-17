import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { gatesInRect, spurOf } from '../../highway/net/spurs';
import { DESERT_SITES, basinsNear, type SaltBasin } from '../../terrain/gen/desertSites';
import { saltRoadEnds, saltRoadLive } from '../../terrain/gen/desertSpurs';
import { registerNavGraph } from '../../terrain/navGraphs';
import type { RoadEdge, RoadGraph, RoadNode, Vec3 } from '../../world/types';
import { CFG } from './config';
import { basinName } from './saltstop';

/**
 * B05-c · the salt highways as REAL nav edges. Each live salt basin within `CFG.salt.navRadius` of you is one two-lane
 * edge from spur gate `g:salt.<id>.a` to `g:salt.<id>.b` (ABSOLUTE graph, src/terrain/navGraphs.ts): its end nodes sit
 * exactly on the gates, so the nav merges them with the R01 spur roads that lead in and A* routes run straight across
 * the basin instead of stopping at a gate. The spurs of gates within `navKeep` stay routed (Highways streams spurs within
 * 3 km and drops them past 5.1 km: 4.5 km never thrashes). A route that takes the salt highway gets a toast once.
 */

const STEP = 500;

export class SaltNav {
  private graph: RoadGraph = { nodes: [], edges: [] };
  private ver = 0;
  private key = '';
  private off: () => void;
  private lastRoute: unknown = null;
  private announced = '';
  /** basins currently in the graph */
  basins: SaltBasin[] = [];
  /** spurs of salt gates kept routed at the last scan */
  ensured = 0;

  constructor(private ctx: GameContext) {
    this.off = registerNavGraph({ id: 'desert.salt', version: () => this.ver, graph: () => (this.graph.edges.length ? this.graph : null) });
  }

  get edges(): number {
    return this.graph.edges.length;
  }

  /** Every scan (1.5 s): the basins near (fx, fz) ABSOLUTE; `on` false = empty graph (suspended / desert off). */
  refresh(fx: number, fz: number, on: boolean): void {
    const seed = CONFIG.game.seed;
    const R = CFG.salt.navRadius;
    const list: SaltBasin[] = [];
    if (on && R > 0) {
      for (const B of basinsNear(fx, fz, R + DESERT_SITES.basin.aMax, seed)) {
        if (!saltRoadLive(B, seed)) continue;
        if (segDist(fx, fz, B) > R) continue;
        list.push(B);
      }
      list.sort((a, b) => (a.id < b.id ? -1 : 1));
    }
    let key = '';
    for (const B of list) key += B.id + ';';
    if (key !== this.key) {
      this.key = key;
      this.basins = list;
      this.build(list);
    }
    if (on) {
      this.keepSpurs(fx, fz);
      this.announce();
    }
  }

  private build(list: SaltBasin[]): void {
    const nodes: RoadNode[] = [];
    const edges: RoadEdge[] = [];
    const half = DESERT_SITES.basin.roadHalf;
    for (const B of list) {
      const e = saltRoadEnds(B);
      const y = B.floorY;
      const A: RoadNode = { id: nodes.length, p: { x: e.ax, y, z: e.az }, kind: 'end', trafficLight: false, edges: [] };
      nodes.push(A);
      const Bn: RoadNode = { id: nodes.length, p: { x: e.bx, y, z: e.bz }, kind: 'end', trafficLight: false, edges: [] };
      nodes.push(Bn);
      const L = len2(e.bx - e.ax, e.bz - e.az);
      const n = Math.max(1, Math.round(L / STEP));
      const pts: Vec3[] = [];
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        pts.push({ x: e.ax + (e.bx - e.ax) * t, y, z: e.az + (e.bz - e.az) * t });
      }
      const edge: RoadEdge = {
        id: edges.length, a: A.id, b: Bn.id, kind: 'street2', lanes: 2, width: half * 2, sidewalk: 0, points: pts, oneWay: false,
        speedLimitKmh: CFG.salt.navKmh, laneOffset: half / 2, laneW: half - 1, net: 'country',
      };
      edges.push(edge);
      A.edges.push(edge.id);
      Bn.edges.push(edge.id);
    }
    this.graph = { nodes, edges };
    this.ver++;
  }

  /** Keep the R01 spurs of the salt gates within navKeep routed, so the merged nodes have a way on. */
  private keepSpurs(fx: number, fz: number): void {
    const hw = this.ctx.highways as unknown as { ensureRoute?(key: string, a: string, b: string): void } | undefined;
    if (!hw?.ensureRoute) return;
    const K = CFG.salt.navKeep;
    this.ensured = 0;
    for (const B of this.basins) {
      const e = saltRoadEnds(B);
      for (let s = 0; s < 2; s++) {
        const gx = s ? e.bx : e.ax, gz = s ? e.bz : e.az;
        if (len2(gx - fx, gz - fz) > K) continue;
        const want = `g:salt.${B.id}.${s ? 'b' : 'a'}`;
        for (const g of gatesInRect(gx - 1, gz - 1, gx + 1, gz + 1, true)) {
          if (g.key !== want) continue;
          const r = spurOf(g);
          if (r) {
            hw.ensureRoute(r.key, r.a, r.b);
            this.ensured++;
          }
        }
      }
    }
  }

  /** A fresh nav route that runs down a salt highway: say so once (the 10 km straight is the point of the trip). */
  private announce(): void {
    const route = this.ctx.nav?.route;
    if (route === this.lastRoute) return;
    this.lastRoute = route;
    if (!route || route.length < 2 || !this.basins.length) return;
    const o = this.ctx.origin.offset;
    for (const B of this.basins) {
      const L = B.a * 0.7;
      let lo = Infinity, hi = -Infinity;
      for (const p of route) {
        const dx = p.x + o.x - B.cx, dz = p.z + o.z - B.cz;
        const u = dx * B.ux + dz * B.uz;
        if (Math.abs(u) > L + 50 || Math.abs(dx * -B.uz + dz * B.ux) > 30) continue;
        if (u < lo) lo = u;
        if (u > hi) hi = u;
      }
      const run = hi - lo;
      if (run > 1500) {
        // once per destination × basin (re-routes hand out a fresh polyline)
        const d = this.ctx.nav?.destination;
        const k = `${d?.id ?? ''}@${d?.pose.position.x.toFixed(0) ?? ''}|${B.id}`;
        if (k === this.announced) return;
        this.announced = k;
        this.ctx.events.emit('toast', { text: `🧂 Route across the ${basinName(B)} salt flat: ${(run / 1000).toFixed(1)} km dead straight · floor it`, ms: 3600 });
        return;
      }
    }
  }

  /** The far end (ABSOLUTE) of the nearest salt highway in the graph, seen from (fx, fz). */
  farEnd(fx: number, fz: number): { x: number; z: number; B: SaltBasin } | null {
    let best: SaltBasin | null = null, bd = Infinity;
    for (const B of this.basins) {
      const d = segDist(fx, fz, B);
      if (d < bd) {
        bd = d;
        best = B;
      }
    }
    if (!best) return null;
    const e = saltRoadEnds(best);
    const a = len2(e.ax - fx, e.az - fz), b = len2(e.bx - fx, e.bz - fz);
    return a > b ? { x: e.ax, z: e.az, B: best } : { x: e.bx, z: e.bz, B: best };
  }

  dispose(): void {
    this.off();
    this.graph = { nodes: [], edges: [] };
    this.basins = [];
    this.ver++;
  }
}

function segDist(x: number, z: number, B: SaltBasin): number {
  const L = B.a * 0.7;
  const dx = x - B.cx;
  const dz = z - B.cz;
  const u = Math.max(-L, Math.min(L, dx * B.ux + dz * B.uz));
  return len2(dx - B.ux * u, dz - B.uz * u);
}
