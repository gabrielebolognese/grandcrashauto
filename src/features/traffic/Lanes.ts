import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { hashf } from '../../world/props/GeoBuilder';
import type { RoadEdge } from '../../world/types';
import { laneStart, laneWOf, lanesAt, type EdgeRoute } from '../../highway/net/route';
import { isMinor } from '../../highway/net/lattice';
import { isNeonStyle } from '../../highway/style/styles';
import { len2 } from '../../core/math';
import { townStreetsForRoute, type TownStreet } from '../towns/gen';
import { knotCutsOf, type KnotCut } from '../../highway/net/knot';
import { MIX_PASS, type KindId } from './kinds';

/**
 * R04 lane network: city streets (CityData road graph) + the streamed highway routes, resampled uniformly in
 * ABSOLUTE coordinates (Float64) so the floating origin never touches them. A Road has lanes in both directions
 * (right-hand traffic); a Lane keeps its cars sorted by progress p (distance travelled along the lane).
 * Junctions join road ends (city node ids, highway lattice node keys; city exits merge both).
 */

export const ROAD_CITY = 0;
export const ROAD_HIGHWAY = 1;
/** S05-b: a town cross street (two lanes, 30 km/h, ends in a cul-de-sac where cars turn round). */
export const ROAD_TOWN = 2;

export interface Lane {
  id: number;
  road: Road;
  dir: 1 | -1;
  idx: number;
  /** lateral offset of the lane centre, right of the travel direction (m) */
  lat: number;
  /** car ids sorted by progress (ascending) */
  ids: Int32Array;
  n: number;
  /** obstacles ahead (rebuilt every step): progress, speed, half length */
  obsP: Float32Array;
  obsV: Float32Array;
  obsH: Float32Array;
  nObs: number;
  /** permanent closures [p0, p1] (kickers, lane tapers), progress coordinates */
  closures: number[];
  /** S08: the closures without fallen bridge pieces (set once a bridge on this road went down) */
  base?: number[];
  /** horn cascade: seconds the queue has been stuck, time of the last wave */
  stuck: number;
  lastWave: number;
}

export interface Road {
  id: number;
  key: string;
  kind: number;
  n: number;
  ds: number;
  L: number;
  x: Float64Array;
  z: Float64Array;
  y: Float64Array;
  tx: Float32Array;
  tz: Float32Array;
  bank: Float32Array | null;
  laneW: number;
  lat0: number;
  nF: number;
  nB: number;
  /** speed limit m/s */
  vmax: number;
  jA: Junction;
  jB: Junction;
  lanes: Lane[];
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  alive: boolean;
  route: EdgeRoute | null;
  /** length of this road within the simulated radius (refreshed ~1 Hz) */
  inLen: number;
  /** R02 / R04: a neon light-trail road (B23 realm): its cars are dark glass with glowing outlines */
  neon: boolean;
  /** S05-b: route station of sample 0 (a piece of a country road split at a town's cross streets), else 0. */
  sOff: number;
  /** S05-b: the route group ('h:<route key>') of a split road's pieces and its town streets, else null. */
  group: string | null;
  /** T5-N03-b: a megaport access spur ('g:port.<id>'): port trucks, the dead end at the gate is a turnaround. */
  port: boolean;
  /** T5-N01: a knot ramp (one-way flyover) of this knot node key, managed by the knots feature (null = not a ramp). */
  knot: string | null;
  /** T5-N01: spawn density multiplier (knot ramps: rush-hour look). */
  dens: number;
  /** T5-N04: own kind mix (the Jackpot Strip boulevard: limousines + party buses), null = by road type. */
  mix?: Partial<Record<KindId, number>> | null;
}

export interface JEnd {
  road: Road;
  atB: boolean;
}

export interface Junction {
  key: string;
  x: number;
  z: number;
  signal: boolean;
  /** stop-sign / give-way intersection (city, ≥ 3 arms, no light) */
  yieldAll: boolean;
  cityNode: number;
  /** turning-curve reach (m) from the node centre along each arm */
  box: number;
  ends: JEnd[];
  phaseBase: number;
  /** reservation (unsignalled): lane id currently crossing, until (game time), since */
  holdLane: number;
  holdUntil: number;
  holdSince: number;
  deniedAt: number;
  /** S05-b: a town T-junction: the main street has priority, the cross street stops and waits for a gap. */
  townT: boolean;
}

const _tmp = { x: 0, z: 0, y: 0, tx: 0, tz: 0, bank: 0, grade: 0 };
export type Sample = typeof _tmp;

export class LaneNetwork {
  roads: Road[] = [];
  lanes: Lane[] = [];
  junctions = new Map<string, Junction>();
  private byKey = new Map<string, Road>();
  /** S05-b: split country roads: route group key → its pieces + town streets. */
  private groups = new Map<string, Road[]>();
  private freeRoadIds: number[] = [];
  private freeLaneIds: number[] = [];
  /** spatial hash of road samples (absolute 48 m cells): cell → flat [roadId, i0, i1, …] */
  private grid = new Map<number, number[]>();
  version = 0;
  cityBuilt = false;

  constructor(private ctx: GameContext) {}

  // ───────────────────────────── building ─────────────────────────────
  private junction(key: string, x: number, z: number): Junction {
    let j = this.junctions.get(key);
    if (!j) {
      j = { key, x, z, signal: false, yieldAll: false, cityNode: -1, box: 0, ends: [], phaseBase: 0, holdLane: -1, holdUntil: -1, holdSince: 0, deniedAt: -1, townT: false };
      this.junctions.set(key, j);
    }
    return j;
  }

  private allocRoad(key: string, kind: number, n: number, ds: number): Road {
    const id = this.freeRoadIds.length ? this.freeRoadIds.pop()! : this.roads.length;
    const r: Road = {
      id, key, kind, n, ds, L: n * ds,
      x: new Float64Array(n + 1), z: new Float64Array(n + 1), y: new Float64Array(n + 1),
      tx: new Float32Array(n + 1), tz: new Float32Array(n + 1), bank: null,
      laneW: 3.5, lat0: 1.75, nF: 1, nB: 1, vmax: 13, jA: null!, jB: null!, lanes: [],
      minX: 0, minZ: 0, maxX: 0, maxZ: 0, alive: true, route: null, inLen: 0, neon: false, sOff: 0, group: null, port: false,
      knot: null, dens: 1,
    };
    this.roads[id] = r;
    this.byKey.set(key, r);
    return r;
  }

  private makeLanes(r: Road): void {
    const mk = (dir: 1 | -1, idx: number): Lane => {
      const id = this.freeLaneIds.length ? this.freeLaneIds.pop()! : this.lanes.length;
      const l: Lane = {
        id, road: r, dir, idx, lat: r.lat0 + idx * r.laneW, ids: new Int32Array(16), n: 0,
        obsP: new Float32Array(8), obsV: new Float32Array(8), obsH: new Float32Array(8), nObs: 0, closures: [], stuck: 0, lastWave: -99,
      };
      this.lanes[id] = l;
      return l;
    };
    for (let k = 0; k < r.nF; k++) r.lanes.push(mk(1, k));
    for (let k = 0; k < r.nB; k++) r.lanes.push(mk(-1, k));
  }

  lane(r: Road, dir: number, idx: number): Lane | null {
    if (dir > 0) return idx >= 0 && idx < r.nF ? r.lanes[idx] : null;
    return idx >= 0 && idx < r.nB ? r.lanes[r.nF + idx] : null;
  }

  lanesIn(r: Road, dir: number): number {
    return dir > 0 ? r.nF : r.nB;
  }

  private finishRoad(r: Road): void {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (let i = 0; i <= r.n; i++) {
      if (r.x[i] < minX) minX = r.x[i];
      if (r.x[i] > maxX) maxX = r.x[i];
      if (r.z[i] < minZ) minZ = r.z[i];
      if (r.z[i] > maxZ) maxZ = r.z[i];
    }
    const pad = r.lat0 + Math.max(r.nF, r.nB) * r.laneW + 2;
    r.minX = minX - pad;
    r.minZ = minZ - pad;
    r.maxX = maxX + pad;
    r.maxZ = maxZ + pad;
    this.makeLanes(r);
    this.index(r);
    this.version++;
  }

  /** City streets from CityData (absolute = local + origin offset at build time). */
  buildCity(): void {
    const data = this.ctx.world?.data;
    if (!data?.roads) return;
    this.cityBuilt = true;
    const o = this.ctx.origin.offset;
    const ox = o.x, oz = o.z;
    const nodes = data.roads.nodes;
    const seed = CONFIG.game.seed;
    const T = CONFIG.props.traffic;
    const cycle = 2 * (T.green + T.amber + T.allRed);
    for (const e of data.roads.edges) {
      if (!this.cityEdgeUsable(e)) continue;
      const pts = e.points;
      let L = 0;
      for (let i = 1; i < pts.length; i++) L += len2(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
      if (L < 4) continue;
      const n = Math.max(1, Math.round(L / 2));
      const r = this.allocRoad('c:' + e.id, ROAD_CITY, n, L / n);
      // resample by arc length
      let seg = 0, segStart = 0;
      let segLen = len2(pts[1].x - pts[0].x, pts[1].z - pts[0].z);
      for (let i = 0; i <= n; i++) {
        const s = Math.min(L, i * r.ds);
        while (seg < pts.length - 2 && s > segStart + segLen) {
          segStart += segLen;
          seg++;
          segLen = len2(pts[seg + 1].x - pts[seg].x, pts[seg + 1].z - pts[seg].z);
        }
        const u = segLen > 1e-6 ? Math.min(1, Math.max(0, (s - segStart) / segLen)) : 0;
        const a = pts[seg], b = pts[seg + 1];
        r.x[i] = a.x + (b.x - a.x) * u + ox;
        r.z[i] = a.z + (b.z - a.z) * u + oz;
        r.y[i] = a.y + (b.y - a.y) * u;
      }
      this.tangents(r);
      // lanes: the world gen stores the inner-lane offset + lane width (optional fields); fall back by kind
      const lanes = Math.max(1, e.lanes);
      const per = e.oneWay ? lanes : Math.max(1, Math.floor(lanes / 2));
      r.laneW = e.laneW ?? (e.kind === 'highway' ? 3.6 : e.kind === 'boulevard' ? 3.3 : 3.25);
      r.lat0 = e.oneWay ? -((per - 1) * r.laneW) / 2 : e.laneOffset ?? r.laneW / 2;
      r.nF = per;
      r.nB = e.oneWay ? 0 : per;
      r.vmax = Math.max(15, e.speedLimitKmh) / 3.6;
      // banked / elevated decks: lateral slope from the world's surface (viaduct loop arcs are banked)
      if (e.kind === 'highway' || e.kind === 'ramp') this.sampleBank(r);
      const na = nodes[e.a], nb = nodes[e.b];
      r.jA = this.junction('n' + e.a, na.p.x + ox, na.p.z + oz);
      r.jB = this.junction('n' + e.b, nb.p.x + ox, nb.p.z + oz);
      for (const [j, nd] of [[r.jA, na], [r.jB, nb]] as const) {
        j.cityNode = nd.id;
        j.signal = nd.trafficLight;
        j.phaseBase = hashf((nd.id + 1) * 0.731 + seed * 0.01) * cycle;
      }
      r.jA.ends.push({ road: r, atB: false });
      r.jB.ends.push({ road: r, atB: true });
      this.finishRoad(r);
    }
    // junction boxes (turning curves) and give-way intersections
    for (const j of this.junctions.values()) {
      if (j.cityNode < 0) continue;
      const n = nodes[j.cityNode];
      let maxW = 0;
      for (const eid of n.edges) maxW = Math.max(maxW, data.roads.edges[eid].width);
      const arms = j.ends.length;
      j.box = arms >= 3 ? Math.min(14, maxW * 0.5 + 0.5) : arms === 2 ? 4 : 0;
      j.yieldAll = arms >= 3 && !j.signal && n.kind === 'intersection';
    }
  }

  private cityEdgeUsable(e: RoadEdge): boolean {
    if (e.kind === 'lot') return false;
    if (e.kind === 'ramp' && e.oneWay) return false; // the jump spur
    return e.points.length >= 2;
  }

  private sampleBank(r: Road): void {
    const w = this.ctx.world;
    if (!w?.groundHeightNear) return;
    const o = this.ctx.origin.offset;
    const bank = new Float32Array(r.n + 1);
    const off = r.lat0 + r.laneW;
    for (let i = 0; i <= r.n; i++) {
      const rx = -r.tz[i], rz = r.tx[i];
      const lx = r.x[i] - o.x, lz = r.z[i] - o.z;
      const yR = w.groundHeightNear(lx + rx * off, r.y[i] + 0.8, lz + rz * off);
      const yL = w.groundHeightNear(lx - rx * off, r.y[i] + 0.8, lz - rz * off);
      // surface at lateral l (+ = right of +s) is y − bank·l
      const b = (yL - yR) / (2 * off);
      bank[i] = Number.isFinite(b) && Math.abs(b) < 0.35 ? b : 0;
    }
    r.bank = bank;
  }

  private tangents(r: Road): void {
    for (let i = 0; i <= r.n; i++) {
      const a = Math.max(0, i - 1), b = Math.min(r.n, i + 1);
      const dx = r.x[b] - r.x[a], dz = r.z[b] - r.z[a];
      const l = len2(dx, dz) || 1;
      r.tx[i] = dx / l;
      r.tz[i] = dz / l;
    }
  }

  /** Highway routes (absolute already). Returns true when something changed. */
  syncHighways(routes: Iterable<EdgeRoute>): boolean {
    const seen = new Set<string>();
    let changed = false;
    for (const rt of routes) {
      const key = 'h:' + rt.key;
      seen.add(key);
      if (this.byKey.has(key) || this.groups.has(key)) continue;
      this.addHighway(rt, key);
      changed = true;
    }
    for (const r of [...this.byKey.values()]) {
      if (r.kind === ROAD_CITY || r.knot || seen.has(r.group ?? r.key)) continue;
      this.removeRoad(r);
      changed = true;
    }
    for (const g of [...this.groups.keys()]) if (!seen.has(g)) this.groups.delete(g);
    return changed;
  }

  /** Called by the sim before a road disappears (its cars must go first). */
  onRemoveRoad: ((r: Road) => void) | null = null;

  private addHighway(rt: EdgeRoute, key: string): void {
    // S05-b: a town's cross streets split its country road at their junctions (pieces + T-junctions + the streets)
    let streets: TownStreet[] | null = null;
    if (rt.cls === 'country') {
      try {
        streets = townStreetsForRoute(rt);
      } catch {
        streets = null;
      }
    }
    if (streets && streets.length) {
      try {
        this.addTownRoute(rt, key, streets);
        return;
      } catch (err) {
        // never lose the road: drop what was built of the group, fall back to the plain road
        for (const r of [...this.byKey.values()]) if (r.group === key) this.removeRoad(r);
        this.groups.delete(key);
        console.warn('[traffic] town streets failed', err);
      }
    }
    // T5-N01: a highway arm of a knot is split at its ramp cuts (exit / entry junctions)
    let cuts: KnotCut[] = [];
    try {
      cuts = knotCutsOf(rt);
    } catch {
      cuts = [];
    }
    if (cuts.length) {
      try {
        this.addCutRoute(rt, key, cuts);
        return;
      } catch (err) {
        for (const r of [...this.byKey.values()]) if (r.group === key) this.removeRoad(r);
        this.groups.delete(key);
        console.warn('[traffic] knot cuts failed', err);
      }
    }
    const r = this.routeRoad(rt, key, 0, rt.n);
    r.jA = this.routeNode(rt, 'a');
    r.jB = this.routeNode(rt, 'b');
    r.jA.ends.push({ road: r, atB: false });
    r.jB.ends.push({ road: r, atB: true });
    this.finishRoad(r);
    this.routeClosures(r, rt);
    if (rt.down) this.applyDown(r);
  }

  /** A road over route samples i0..i1 (the whole route, or a piece between town junctions). */
  private routeRoad(rt: EdgeRoute, key: string, i0: number, i1: number): Road {
    const whole = i0 === 0 && i1 === rt.n;
    const r = this.allocRoad(key, ROAD_HIGHWAY, i1 - i0, rt.ds);
    r.L = (i1 === rt.n ? rt.L : i1 * rt.ds) - i0 * rt.ds;
    r.sOff = i0 * rt.ds;
    r.route = rt;
    r.neon = isNeonStyle(rt.style);
    r.port = rt.desc.a.key.startsWith('g:port.') || rt.desc.b.key.startsWith('g:port.');
    if (whole) {
      r.x.set(rt.x);
      r.z.set(rt.z);
      r.y.set(rt.y);
      r.tx.set(rt.tx);
      r.tz.set(rt.tz);
      r.bank = rt.bank;
    } else {
      r.x.set(rt.x.subarray(i0, i1 + 1));
      r.z.set(rt.z.subarray(i0, i1 + 1));
      r.y.set(rt.y.subarray(i0, i1 + 1));
      r.tx.set(rt.tx.subarray(i0, i1 + 1));
      r.tz.set(rt.tz.subarray(i0, i1 + 1));
      r.bank = rt.bank ? rt.bank.slice(i0, i1 + 1) : null;
    }
    // R01: country roads / spurs are two-lane roads (one lane each way, no median, 80 km/h)
    r.laneW = laneWOf(rt.cls);
    r.lat0 = laneStart(rt.cls) + r.laneW / 2;
    r.nF = r.nB = Math.max(1, rt.lanes);
    r.vmax = (isMinor(rt.cls) ? 80 : rt.desc.ref.cls === 'link' ? 90 : 120) / 3.6;
    // T5-N09: a switchback pass: 30 km/h hairpin crawl, a truck-heavy mix
    if (rt.desc.ref.pass) {
      r.vmax = 32 / 3.6;
      r.mix = MIX_PASS;
    }
    return r;
  }

  /** The junction at a route end: city exits join the city road graph's end node (same place, within a few metres). */
  private routeNode(rt: EdgeRoute, k: 'a' | 'b'): Junction {
    const m = rt.desc[k];
    if (m.kind === 'exit' && m.exitTag) {
      const data = this.ctx.world?.data;
      const ex = data?.exits?.find((e) => e.tag === m.exitTag);
      if (ex && this.junctions.has('n' + ex.node)) {
        const j = this.junctions.get('n' + ex.node)!;
        j.box = Math.max(j.box, 14);
        return j;
      }
    }
    return this.junction('h' + m.key, m.x, m.z);
  }

  /** Closures: lanes that end where the carriageway tapers (city exit stubs) + kicker ramps in a lane. */
  private routeClosures(r: Road, rt: EdgeRoute): void {
    for (const lane of r.lanes) {
      for (let s = 0; s < r.L; s += 20) {
        if (lanesAt(rt, s + r.sOff) < lane.idx + 0.85) {
          const p = lane.dir > 0 ? s : r.L - s;
          lane.closures.push(Math.max(0, p - 12), p + 12);
        }
      }
      for (const k of rt.features.kickers) {
        if (k.side !== lane.dir) continue;
        const lk = Math.abs(k.l);
        if (Math.abs(lk - lane.lat) > (k.w / 2 + r.laneW / 2 - 0.3)) continue;
        const q = k.s - r.sOff;
        if (q < -k.len - 60 || q > r.L + 60) continue;
        const pToe = lane.dir > 0 ? q : r.L - q;
        lane.closures.push(Math.max(0, pToe - 25), pToe + k.len + 25);
      }
      mergeClosures(lane.closures);
    }
  }

  /**
   * S05-b: a country road through a town with cross streets: pieces between the T-junctions (main street priority,
   * the cross streets give way) + one two-lane town street per cross street out to its cul-de-sac (a dead end: cars
   * turn round). Streets closer than 14 m share a junction (a crossroads).
   */
  private addTownRoute(rt: EdgeRoute, key: string, streets: TownStreet[]): void {
    const ds = rt.ds;
    const cutIdx: number[] = [];
    const cutOf: number[] = [];
    for (const st of streets) {
      const i = Math.max(4, Math.min(rt.n - 4, Math.round(st.s / ds)));
      const last = cutIdx.length - 1;
      if (last >= 0 && (i - cutIdx[last]) * ds < 14) cutOf.push(last);
      else {
        cutIdx.push(i);
        cutOf.push(cutIdx.length - 1);
      }
    }
    const group: Road[] = [];
    const js = cutIdx.map((i, k) => {
      const j = this.junction(`t${rt.key}@${k}`, rt.x[i], rt.z[i]);
      j.townT = true;
      j.box = 6;
      return j;
    });
    const idx = [0, ...cutIdx, rt.n];
    for (let k = 0; k < idx.length - 1; k++) {
      const r = this.routeRoad(rt, `${key}#${k}`, idx[k], idx[k + 1]);
      r.group = key;
      if (k > 0 && k < idx.length - 2) r.vmax = 50 / 3.6; // between two cross streets: town speed
      r.jA = k === 0 ? this.routeNode(rt, 'a') : js[k - 1];
      r.jB = k === idx.length - 2 ? this.routeNode(rt, 'b') : js[k];
      r.jA.ends.push({ road: r, atB: false });
      r.jB.ends.push({ road: r, atB: true });
      this.finishRoad(r);
      this.routeClosures(r, rt);
      if (rt.down) this.applyDown(r);
      group.push(r);
    }
    const neon = isNeonStyle(rt.style);
    for (let q = 0; q < streets.length; q++) {
      const st = streets[q];
      const ci = cutIdx[cutOf[q]];
      const J = js[cutOf[q]];
      const x0 = rt.x[ci], z0 = rt.z[ci], y0 = rt.y[ci];
      const L = len2(st.x - x0, st.z - z0);
      if (L < 30) continue;
      const n = Math.max(2, Math.round(L / 2));
      const r = this.allocRoad(`ts:${rt.key}#${q}`, ROAD_TOWN, n, L / n);
      r.group = key;
      for (let i = 0; i <= n; i++) {
        const u = i / n;
        r.x[i] = x0 + (st.x - x0) * u;
        r.z[i] = z0 + (st.z - z0) * u;
        r.y[i] = y0 + (st.y - y0) * Math.min(1, u * 3);
      }
      this.tangents(r);
      r.laneW = 3.0;
      r.lat0 = 1.5;
      r.nF = r.nB = 1;
      r.vmax = 30 / 3.6;
      r.neon = neon;
      r.jA = J;
      r.jB = this.junction(`te:${rt.key}#${q}`, st.x, st.z);
      r.jA.ends.push({ road: r, atB: false });
      r.jB.ends.push({ road: r, atB: true });
      this.finishRoad(r);
      group.push(r);
    }
    this.groups.set(key, group);
  }

  /** T5-N01: a knot arm: pieces between its cut junctions (`k<cut key>`: the knot ramps leave / join there). */
  private addCutRoute(rt: EdgeRoute, key: string, cuts: KnotCut[]): void {
    const idx = [0];
    const js: Junction[] = [];
    for (const c of cuts) {
      const i = Math.max(2, Math.min(rt.n - 2, Math.round(c.s / rt.ds)));
      if (i <= idx[idx.length - 1] + 1) continue;
      idx.push(i);
      const j = this.junction('k' + c.key, rt.x[i], rt.z[i]);
      j.box = Math.max(j.box, 4);
      js.push(j);
    }
    idx.push(rt.n);
    const group: Road[] = [];
    for (let k = 0; k < idx.length - 1; k++) {
      const r = this.routeRoad(rt, `${key}#${k}`, idx[k], idx[k + 1]);
      r.group = key;
      r.jA = k === 0 ? this.routeNode(rt, 'a') : js[k - 1];
      r.jB = k === idx.length - 2 ? this.routeNode(rt, 'b') : js[k];
      // T5-N08: the piece through a toll plaza (between its two cuts) = the carriageway's ETC booths: 40 km/h
      if (r.jA.key.startsWith('ktoll:') && r.jB.key.startsWith('ktoll:')) r.vmax = Math.min(r.vmax, 40 / 3.6);
      r.jA.ends.push({ road: r, atB: false });
      r.jB.ends.push({ road: r, atB: true });
      this.finishRoad(r);
      this.routeClosures(r, rt);
      if (rt.down) this.applyDown(r);
      group.push(r);
    }
    this.groups.set(key, group);
  }

  /**
   * T5-N01: a knot ramp (one-way, `lanes` lanes, ABSOLUTE samples) from cut junction `cutA` to `cutB` (the same keys
   * the arm routes were split at: `knotCutsOf`). Kept until `removeKnotRoads(knot)`.
   */
  addKnotRoad(key: string, knot: string, x: Float64Array, y: Float64Array, z: Float64Array, n: number, ds: number, lanes: number, vmax: number, cutA: string, cutB: string, dens: number): Road | null {
    if (this.byKey.has(key) || n < 2) return null;
    const r = this.allocRoad(key, ROAD_HIGHWAY, n, ds);
    r.x.set(x.subarray(0, n + 1));
    r.z.set(z.subarray(0, n + 1));
    r.y.set(y.subarray(0, n + 1));
    this.tangents(r);
    r.knot = knot;
    r.dens = dens;
    r.laneW = CONFIG.highway.laneW;
    r.nF = Math.max(1, lanes);
    r.nB = 0;
    r.lat0 = -((r.nF - 1) * r.laneW) / 2;
    r.vmax = vmax;
    r.jA = this.junction('k' + cutA, x[0], z[0]);
    r.jB = this.junction('k' + cutB, x[n], z[n]);
    r.jA.box = Math.max(r.jA.box, 4);
    r.jB.box = Math.max(r.jB.box, 4);
    r.jA.ends.push({ road: r, atB: false });
    r.jB.ends.push({ road: r, atB: true });
    this.finishRoad(r);
    for (const l of r.lanes) l.base = [];
    return r;
  }

  /** T5-N01: every ramp road of a knot goes (its cars first). */
  removeKnotRoads(knot: string): void {
    for (const r of [...this.byKey.values()]) if (r.knot === knot) this.removeRoad(r);
  }

  /** T5-N01: a knot ramp's closures (station ranges [s0, s1, …] along the ramp: fallen deck pieces ± a margin). */
  setKnotClosures(key: string, ranges: number[]): void {
    const r = this.byKey.get(key);
    if (!r || !r.alive) return;
    for (const lane of r.lanes) {
      const c: number[] = [];
      for (let q = 0; q + 1 < ranges.length; q += 2) c.push(Math.max(0, ranges[q]), Math.min(r.L, ranges[q + 1]));
      mergeClosures(c);
      lane.closures = c;
    }
  }

  /** T5-N01: a road by key (knot ramps: their keys). */
  roadByKey(key: string): Road | null {
    return this.byKey.get(key) ?? null;
  }

  /** S08: a bridge piece of this highway / country route fell or was rebuilt (`rt.down` rows): lanes close over the
   *  gap (cars queue at the broken edge from both sides) or reopen. */
  bridgeChanged(rt: EdgeRoute): void {
    const r = this.byKey.get('h:' + rt.key);
    if (r && r.alive) this.applyDown(r);
    // S05-b: a split road's pieces (town streets have no bridge rows)
    const g = this.groups.get('h:' + rt.key);
    if (g) for (const p of g) if (p.alive && p.kind === ROAD_HIGHWAY) this.applyDown(p);
  }

  private applyDown(r: Road): void {
    const rt = r.route;
    const dn = rt?.down;
    if (!rt || !dn) return;
    const M = 18;
    for (const lane of r.lanes) {
      lane.base ??= lane.closures.slice();
      const c = lane.base.slice();
      let i = 0;
      while (i < dn.length) {
        if (!dn[i]) {
          i++;
          continue;
        }
        let j = i;
        while (j < dn.length && dn[j]) j++;
        const s0 = i * rt.ds - M - r.sOff, s1 = j * rt.ds + M - r.sOff; // (S05-b: piece-relative)
        if (s1 > 0 && s0 < r.L) {
          if (lane.dir > 0) c.push(Math.max(0, s0), Math.min(r.L, s1));
          else c.push(Math.max(0, r.L - s1), Math.min(r.L, r.L - s0));
        }
        i = j;
      }
      mergeClosures(c);
      lane.closures = c;
    }
  }

  removeRoad(r: Road): void {
    this.onRemoveRoad?.(r);
    this.unindex(r);
    for (const j of [r.jA, r.jB]) {
      const k = j.ends.findIndex((e) => e.road === r);
      if (k >= 0) j.ends.splice(k, 1);
      if (j.ends.length === 0 && j.cityNode < 0) this.junctions.delete(j.key);
    }
    for (const l of r.lanes) {
      l.n = 0;
      this.freeLaneIds.push(l.id);
      (this.lanes as (Lane | undefined)[])[l.id] = undefined;
    }
    r.lanes = [];
    r.alive = false;
    this.byKey.delete(r.key);
    (this.roads as (Road | undefined)[])[r.id] = undefined;
    this.freeRoadIds.push(r.id);
    this.version++;
  }

  // ───────────────────────────── spatial index ─────────────────────────────
  private static cell(cx: number, cz: number): number {
    return (cx + 1048576) * 2097152 + (cz + 1048576);
  }

  private index(r: Road): void {
    const C = 48;
    const ranges = new Map<number, [number, number]>();
    for (let i = 0; i <= r.n; i++) {
      const k = LaneNetwork.cell(Math.floor(r.x[i] / C), Math.floor(r.z[i] / C));
      const g = ranges.get(k);
      if (g) {
        g[0] = Math.min(g[0], i);
        g[1] = Math.max(g[1], i);
      } else ranges.set(k, [i, i]);
    }
    for (const [k, [a, b]] of ranges) {
      let arr = this.grid.get(k);
      if (!arr) this.grid.set(k, (arr = []));
      arr.push(r.id, Math.max(0, a - 1), Math.min(r.n, b + 1));
    }
  }

  private unindex(r: Road): void {
    for (const [k, arr] of this.grid) {
      for (let q = arr.length - 3; q >= 0; q -= 3) if (arr[q] === r.id) arr.splice(q, 3);
      if (arr.length === 0) this.grid.delete(k);
    }
  }

  /**
   * Project an absolute point onto nearby roads (within maxD): calls fn(road, s, signedLateral (+ right of +s), dist)
   * once per road with its nearest point. No allocation.
   */
  project(ax: number, az: number, maxD: number, fn: (r: Road, s: number, l: number, d: number) => void): void {
    this.projFn = fn;
    this.qx = ax;
    this.qz = az;
    this.qR = maxD;
    this.projectQ(this.projCall);
    this.projFn = null;
  }

  /** Z02: projectQ's query (ABSOLUTE x, z, radius) and the hit it hands to its callback (station, lateral, distance):
   * fields, not arguments (a callback is never inlined: every double passed to it was boxed, per obstacle per step). */
  qx = 0.5;
  qz = 0.5;
  qR = 0.5;
  hitS = 0.5;
  hitL = 0.5;
  hitD = 0.5;
  private projFn: ((r: Road, s: number, l: number, d: number) => void) | null = null;
  private readonly projCall = (r: Road): void => this.projFn?.(r, this.hitS, this.hitL, this.hitD);

  /** project() for (qx, qz, qR): fn(r) per road within qR, the nearest point in hitS / hitL / hitD. */
  projectQ(fn: (r: Road) => void): void {
    const ax = this.qx, az = this.qz, maxD = this.qR;
    const C = 48;
    const touched = this.seen;
    touched.length = 0;
    if (this.bestD.length < this.roads.length) {
      const n = Math.max(64, this.roads.length * 2);
      this.bestD = new Float64Array(n).fill(Infinity);
      this.bestI = new Int32Array(n);
      this.bestU = new Float32Array(n);
    }
    const bestD = this.bestD, bestI = this.bestI, bestU = this.bestU;
    const reach = Math.max(1, Math.ceil(maxD / C));
    const cx0 = Math.floor(ax / C), cz0 = Math.floor(az / C);
    for (let dx = -reach; dx <= reach; dx++)
      for (let dz = -reach; dz <= reach; dz++) {
        const arr = this.grid.get(LaneNetwork.cell(cx0 + dx, cz0 + dz));
        if (!arr) continue;
        for (let q = 0; q < arr.length; q += 3) {
          const rid = arr[q];
          const r = this.roads[rid];
          if (!r || !r.alive) continue;
          const i1 = Math.min(r.n, arr[q + 2]);
          for (let i = arr[q + 1]; i < i1; i++) {
            const x0 = r.x[i], z0 = r.z[i];
            const ddx = ax - x0, ddz = az - z0;
            const sx = r.x[i + 1] - x0, sz = r.z[i + 1] - z0;
            const l2 = sx * sx + sz * sz || 1;
            const u = Math.max(0, Math.min(1, (ddx * sx + ddz * sz) / l2));
            const ex = x0 + sx * u - ax, ez = z0 + sz * u - az;
            const d2 = ex * ex + ez * ez;
            if (d2 < bestD[rid]) {
              if (bestD[rid] === Infinity) touched.push(rid);
              bestD[rid] = d2;
              bestI[rid] = i;
              bestU[rid] = u;
            }
          }
        }
      }
    const max2 = maxD * maxD;
    for (let t = 0; t < touched.length; t++) {
      const rid = touched[t];
      const d2 = bestD[rid];
      bestD[rid] = Infinity;
      if (d2 > max2) continue;
      const r = this.roads[rid];
      const bi = bestI[rid], bu = bestU[rid];
      const s = (bi + bu) * r.ds;
      const px = r.x[bi] + (r.x[bi + 1] - r.x[bi]) * bu, pz = r.z[bi] + (r.z[bi + 1] - r.z[bi]) * bu;
      this.hitS = s;
      this.hitL = (ax - px) * -r.tz[bi] + (az - pz) * r.tx[bi];
      this.hitD = Math.sqrt(d2);
      fn(r);
    }
  }
  private bestD = new Float64Array(0);
  private bestI = new Int32Array(0);
  private bestU = new Float32Array(0);
  private seen: number[] = [];

  // ───────────────────────────── geometry queries ─────────────────────────────
  /** Centreline sample at arc length s (absolute). */
  sample(r: Road, s: number, out: Sample): Sample {
    const f = Math.max(0, Math.min(r.n - 1e-6, s / r.ds));
    const i = Math.floor(f), u = f - i;
    out.x = r.x[i] + (r.x[i + 1] - r.x[i]) * u;
    out.z = r.z[i] + (r.z[i + 1] - r.z[i]) * u;
    out.y = r.y[i] + (r.y[i + 1] - r.y[i]) * u;
    let tx = r.tx[i] + (r.tx[i + 1] - r.tx[i]) * u, tz = r.tz[i] + (r.tz[i + 1] - r.tz[i]) * u;
    const tl = Math.sqrt(tx * tx + tz * tz) || 1; // (Z02: Math.hypot boxes its result: 1.3 MB/s in traffic)
    tx /= tl;
    tz /= tl;
    out.tx = tx;
    out.tz = tz;
    out.bank = r.bank ? r.bank[i] + (r.bank[i + 1] - r.bank[i]) * u : 0;
    out.grade = (r.y[i + 1] - r.y[i]) / r.ds;
    // extrapolate past the ends (turning curves start before s = 0 / after L)
    if (s < 0) {
      out.x += r.tx[0] * s;
      out.z += r.tz[0] * s;
    } else if (s > r.L) {
      out.x += r.tx[r.n] * (s - r.L);
      out.z += r.tz[r.n] * (s - r.L);
    }
    return out;
  }

  /** Lane-centre point for (lane, progress p, extra lateral) → out (x, z, y, heading tangent tx/tz in travel dir). */
  lanePoint(lane: Lane, p: number, extraLat: number, out: Sample): Sample {
    const r = lane.road;
    const s = lane.dir > 0 ? p : r.L - p;
    // sample(r, s, out) written out (Z02: no inner call taking the double s: it was boxed when not inlined)
    const f = Math.max(0, Math.min(r.n - 1e-6, s / r.ds));
    const k = Math.floor(f), u = f - k;
    out.x = r.x[k] + (r.x[k + 1] - r.x[k]) * u;
    out.z = r.z[k] + (r.z[k + 1] - r.z[k]) * u;
    out.y = r.y[k] + (r.y[k + 1] - r.y[k]) * u;
    let tx = r.tx[k] + (r.tx[k + 1] - r.tx[k]) * u, tz = r.tz[k] + (r.tz[k + 1] - r.tz[k]) * u;
    const tl = Math.sqrt(tx * tx + tz * tz) || 1;
    tx /= tl;
    tz /= tl;
    out.tx = tx;
    out.tz = tz;
    out.bank = r.bank ? r.bank[k] + (r.bank[k + 1] - r.bank[k]) * u : 0;
    out.grade = (r.y[k + 1] - r.y[k]) / r.ds;
    if (s < 0) {
      out.x += r.tx[0] * s;
      out.z += r.tz[0] * s;
    } else if (s > r.L) {
      out.x += r.tx[r.n] * (s - r.L);
      out.z += r.tz[r.n] * (s - r.L);
    }
    const l = lane.dir * (lane.lat + extraLat); // signed lateral in the +s frame
    out.x += -out.tz * l;
    out.z += out.tx * l;
    out.y -= out.bank * l;
    out.tx *= lane.dir;
    out.tz *= lane.dir;
    out.grade *= lane.dir;
    out.bank *= lane.dir;
    return out;
  }

  /** Signal state for a car arriving at junction j travelling along (ax, az): 0 green, 1 amber, 2 red. Uses the
   * props' traffic-light phase (same hash + clock as the lights you see). */
  /** Z02: the clock signalStateAt reads (the sim sets it once per step: no double argument per car per frame). */
  sigTime = 0.5;

  /** signalState for an approach flagged `cross` (|ax| > |az|) at sigTime. Keep in step with signalState. */
  signalStateAt(j: Junction, cross: boolean): number {
    const T = CONFIG.props.traffic;
    const cycle = 2 * (T.green + T.amber + T.allRed);
    let t = (this.sigTime + j.phaseBase + (cross ? cycle / 2 : 0)) % cycle;
    if (t < 0) t += cycle;
    if (t < T.green) return 0;
    if (t < T.green + T.amber) return 1;
    return 2;
  }

  signalState(j: Junction, ax: number, az: number, time: number): number {
    const T = CONFIG.props.traffic;
    const cycle = 2 * (T.green + T.amber + T.allRed);
    const cross = Math.abs(ax) > Math.abs(az);
    let t = (time + j.phaseBase + (cross ? cycle / 2 : 0)) % cycle;
    if (t < 0) t += cycle;
    if (t < T.green) return 0;
    if (t < T.green + T.amber) return 1;
    return 2;
  }

  clear(): void {
    for (const r of [...this.byKey.values()]) this.removeRoad(r);
    this.junctions.clear();
    this.grid.clear();
    this.cityBuilt = false;
  }
}

function mergeClosures(c: number[]): void {
  if (c.length <= 2) return;
  const pairs: [number, number][] = [];
  for (let i = 0; i < c.length; i += 2) pairs.push([c[i], c[i + 1]]);
  pairs.sort((a, b) => a[0] - b[0]);
  const out: number[] = [];
  for (const [a, b] of pairs) {
    if (out.length && a <= out[out.length - 1] + 1) out[out.length - 1] = Math.max(out[out.length - 1], b);
    else out.push(a, b);
  }
  c.length = 0;
  c.push(...out);
}
