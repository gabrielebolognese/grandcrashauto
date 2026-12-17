import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { gatesInRect, spurOf } from '../../highway/net/spurs';
import { STRIP, saltLevelAt, stripEnds, stripsNear, type Strip } from '../../terrain/gen/saltflats';
import { registerNavGraph } from '../../terrain/navGraphs';
import type { RoadEdge, RoadGraph, RoadNode, Vec3 } from '../../world/types';
import { distToStrip } from './strip';

/**
 * B11 · the Speed Strips as REAL nav edges (B05-c's pattern): each strip within 40 km of you is one ten-lane edge from
 * spur gate `g:speed.<id>.a` to `g:speed.<id>.b` (ABSOLUTE graph, src/terrain/navGraphs.ts); its end nodes sit exactly
 * on the gates (src/terrain/gen/saltflatSpurs.ts), so the nav merges them with the R01 spur roads leading in and A*
 * routes run straight down the strip. The spurs of gates within 4.5 km stay routed.
 */

const STEP = 500;
const NAV_R = 40000;
const KEEP = 4500;

export class StripNav {
  private graph: RoadGraph = { nodes: [], edges: [] };
  private ver = 0;
  private key = '';
  private readonly off: () => void;
  private readonly list: Strip[] = [];
  strips: Strip[] = [];
  ensured = 0;

  constructor(private ctx: GameContext) {
    this.off = registerNavGraph({ id: 'saltflats.strip', version: () => this.ver, graph: () => (this.graph.edges.length ? this.graph : null) });
  }

  get edges(): number {
    return this.graph.edges.length;
  }

  /** Every couple of seconds: the strips near (fx, fz) ABSOLUTE; `on` false = empty graph. */
  refresh(fx: number, fz: number, on: boolean): void {
    const seed = CONFIG.game.seed;
    const keep: Strip[] = [];
    if (on) {
      for (const S of stripsNear(fx, fz, seed, this.list)) if (distToStrip(S, fx, fz) < NAV_R) keep.push(S);
      keep.sort((a, b) => (a.id < b.id ? -1 : 1));
    }
    let key = '';
    for (const S of keep) key += S.id + ';';
    if (key !== this.key) {
      this.key = key;
      this.strips = keep;
      this.build(keep);
    }
    if (on) this.keepSpurs(fx, fz);
  }

  private build(list: Strip[]): void {
    const nodes: RoadNode[] = [];
    const edges: RoadEdge[] = [];
    const seed = CONFIG.game.seed;
    const half = STRIP.halfW;
    for (const S of list) {
      const e = stripEnds(S);
      const A: RoadNode = { id: nodes.length, p: { x: e.ax, y: saltLevelAt(e.ax, e.az, seed), z: e.az }, kind: 'end', trafficLight: false, edges: [] };
      nodes.push(A);
      const B: RoadNode = { id: nodes.length, p: { x: e.bx, y: saltLevelAt(e.bx, e.bz, seed), z: e.bz }, kind: 'end', trafficLight: false, edges: [] };
      nodes.push(B);
      const L = len2(e.bx - e.ax, e.bz - e.az);
      const n = Math.max(1, Math.round(L / STEP));
      const pts: Vec3[] = [];
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const x = e.ax + (e.bx - e.ax) * t;
        const z = e.az + (e.bz - e.az) * t;
        pts.push({ x, y: k === 0 ? A.p.y : k === n ? B.p.y : saltLevelAt(x, z, seed), z });
      }
      const edge: RoadEdge = {
        id: edges.length, a: A.id, b: B.id, kind: 'street2', lanes: STRIP.lanes * 2, width: half * 2, sidewalk: 0, points: pts, oneWay: false,
        speedLimitKmh: 250, laneOffset: STRIP.median / 2 + STRIP.laneW * 2.5, laneW: STRIP.laneW, net: 'country', style: 'saltflats',
      };
      edges.push(edge);
      A.edges.push(edge.id);
      B.edges.push(edge.id);
    }
    this.graph = { nodes, edges };
    this.ver++;
  }

  /** Keep the R01 spurs of the strip gates within 4.5 km routed (so the merged end nodes have a way on). */
  private keepSpurs(fx: number, fz: number): void {
    const hw = this.ctx.highways as unknown as { ensureRoute?(key: string, a: string, b: string): void } | undefined;
    if (!hw?.ensureRoute) return;
    this.ensured = 0;
    for (const S of this.strips) {
      const e = stripEnds(S);
      for (let s = 0; s < 2; s++) {
        const gx = s ? e.bx : e.ax;
        const gz = s ? e.bz : e.az;
        if (len2(gx - fx, gz - fz) > KEEP) continue;
        const want = `g:speed.${S.id}.${s ? 'b' : 'a'}`;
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

  dispose(): void {
    this.off();
    this.graph = { nodes: [], edges: [] };
    this.strips = [];
    this.ver++;
  }
}
