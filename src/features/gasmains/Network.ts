import { CONFIG } from '../../config';
import { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { newWaterInfo, waterInfoAbs } from '../../terrain/gen/water';
import type { BuildingLot, RoadEdge, RoadGraph, RoadNode, Vec3 } from '../../world/types';
import { GAS } from './config';

/**
 * D08 · The gas network: one node graph for everything (city / town mains, building meters, countryside pipelines,
 * storage spheres). Node positions are ABSOLUTE x / z (+ y, which never shifts): the floating origin never touches
 * this data. Generation is deterministic (`Rng.from(seed, …, 8)` keyed by edge id or absolute position).
 */

export const K_MAN = 0; // manhole (street main)
export const K_VALVE = 1; // shutoff valve box (intersection)
export const K_METER = 2; // building gas meter (leaf)
export const K_PIPE = 3; // pipeline frame node (above ground)
export const K_STATION = 4; // storage sphere
export const K_JUNC = 5; // underground pipeline junction (hidden)
/** Z08-e: a freed slot (on the free list, in no grid cell, no links); reused by the next add(). */
export const K_FREE = 255;

export const NET_CITY = 0;
export const NET_PIPE = 1;

/** state bits */
export const S_BURNT = 1;
export const S_DAMAGED = 2; // valve damaged: no longer stops a front
export const S_LEAK = 4;
export const S_HIDDEN = 8; // nothing drawn (pipe over water / in a cut, junctions)
export const S_HELD = 16; // a valve that stopped a front

const CELL = 32;
const COARSE = 256;
const key = (ix: number, iz: number) => (ix + 1048576) * 2097152 + (iz + 1048576);

export class GasNet {
  n = 0;
  cap = 0;
  ax = new Float64Array(0);
  az = new Float64Array(0);
  y = new Float32Array(0);
  /** pipe nodes: ground height under the frame; stations: sphere radius; meters: facing yaw. */
  aux = new Float32Array(0);
  /** pipe / meter yaw (rad, 0 = +Z). */
  yaw = new Float32Array(0);
  kind = new Uint8Array(0);
  net = new Uint8Array(0);
  state = new Uint8Array(0);
  /** pipe nodes: next node of the same run (the span drawn i → next), else -1. Meters: lot id. */
  next = new Int32Array(0);
  adj: number[][] = [];
  private grid = new Map<number, number[]>();
  /** 256 m cells (streaming of the drawn instances). */
  readonly coarse = new Map<number, number[]>();
  readonly stations: number[] = [];
  counts = { city: 0, meters: 0, valves: 0, pipe: 0, stations: 0, pipeM: 0 };
  /** Bumped on every growth (x-ray rebuild, streaming). */
  version = 0;
  /** Z08-e: freed slots (reused LIFO by add): the arrays stay at the high-water mark of the window. */
  private freeList: number[] = [];
  /** Z08-e: called for every freed node BEFORE its slot is cleared (render slots, D01 handles, leak refs). */
  onFree: ((i: number) => void) | null = null;

  /** Nodes alive (n counts freed slots too). */
  get live(): number {
    return this.n - this.freeList.length;
  }

  constructor() {
    this.grow(4096);
  }

  private grow(cap: number): void {
    const f64 = (a: Float64Array) => { const b = new Float64Array(cap); b.set(a); return b; };
    const f32 = (a: Float32Array) => { const b = new Float32Array(cap); b.set(a); return b; };
    const u8 = (a: Uint8Array) => { const b = new Uint8Array(cap); b.set(a); return b; };
    const i32 = (a: Int32Array) => { const b = new Int32Array(cap).fill(-1); b.set(a); return b; };
    this.ax = f64(this.ax);
    this.az = f64(this.az);
    this.y = f32(this.y);
    this.aux = f32(this.aux);
    this.yaw = f32(this.yaw);
    this.kind = u8(this.kind);
    this.net = u8(this.net);
    this.state = u8(this.state);
    this.next = i32(this.next);
    this.cap = cap;
  }

  add(kind: number, net: number, ax: number, y: number, az: number): number {
    let i: number;
    if (this.freeList.length) i = this.freeList.pop()!;
    else {
      if (this.n >= this.cap) this.grow(this.cap * 2);
      i = this.n++;
    }
    this.ax[i] = ax;
    this.az[i] = az;
    this.y[i] = y;
    this.kind[i] = kind;
    this.net[i] = net;
    this.state[i] = 0;
    this.aux[i] = 0;
    this.yaw[i] = 0;
    this.next[i] = -1;
    const A = this.adj[i];
    if (A) A.length = 0;
    else this.adj[i] = [];
    const k = key(Math.floor(ax / CELL), Math.floor(az / CELL));
    let c = this.grid.get(k);
    if (!c) this.grid.set(k, (c = []));
    c.push(i);
    const kc = key(Math.floor(ax / COARSE), Math.floor(az / COARSE));
    let cc = this.coarse.get(kc);
    if (!cc) this.coarse.set(kc, (cc = []));
    cc.push(i);
    if (kind === K_STATION) this.stations.push(i);
    this.version++;
    return i;
  }

  /**
   * Z08-e: drop node i: out of its grid cells (empty cells deleted), unlinked from its neighbours (their `next` → -1),
   * off the station list, counts down; the slot goes on the free list. Callers must not hold i afterwards.
   */
  free(i: number): void {
    if (i < 0 || i >= this.n || this.kind[i] === K_FREE) return;
    this.onFree?.(i);
    const k = this.kind[i];
    const c = this.counts;
    if (k === K_MAN) c.city--;
    else if (k === K_VALVE) c.valves--;
    else if (k === K_METER) c.meters--;
    else if (k === K_PIPE) c.pipe--;
    else if (k === K_STATION) {
      c.stations--;
      const s = this.stations.indexOf(i);
      if (s >= 0) this.stations.splice(s, 1);
    }
    dropFrom(this.grid, key(Math.floor(this.ax[i] / CELL), Math.floor(this.az[i] / CELL)), i);
    dropFrom(this.coarse, key(Math.floor(this.ax[i] / COARSE), Math.floor(this.az[i] / COARSE)), i);
    const A = this.adj[i];
    for (let t = 0; t < A.length; t++) {
      const j = A[t];
      const B = this.adj[j];
      const q = B.indexOf(i);
      if (q >= 0) {
        B[q] = B[B.length - 1];
        B.pop();
      }
      if (this.next[j] === i) this.next[j] = -1;
    }
    A.length = 0;
    this.kind[i] = K_FREE;
    this.state[i] = S_HIDDEN;
    this.next[i] = -1;
    this.freeList.push(i);
    this.version++;
  }

  link(a: number, b: number): void {
    if (a < 0 || b < 0 || a === b) return;
    const A = this.adj[a];
    for (let k = 0; k < A.length; k++) if (A[k] === b) return;
    A.push(b);
    this.adj[b].push(a);
  }

  dist(a: number, b: number): number {
    const dx = this.ax[a] - this.ax[b], dz = this.az[a] - this.az[b];
    return Math.sqrt(dx * dx + dz * dz);
  }

  /** Nearest node to ABSOLUTE ax/az within r (filter by net: -1 = any; skipKinds bitmask of kinds to ignore). */
  nearest(ax: number, az: number, r: number, net = -1, skipKinds = 0): number {
    const r2 = r * r;
    let best = -1, bd = r2;
    const x0 = Math.floor((ax - r) / CELL), x1 = Math.floor((ax + r) / CELL);
    const z0 = Math.floor((az - r) / CELL), z1 = Math.floor((az + r) / CELL);
    if ((x1 - x0 + 1) * (z1 - z0 + 1) > 4096) return this.nearestScan(ax, az, r2, net, skipKinds);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const c = this.grid.get(key(ix, iz));
        if (!c) continue;
        for (let k = 0; k < c.length; k++) {
          const i = c[k];
          if (net >= 0 && this.net[i] !== net) continue;
          if (skipKinds & (1 << this.kind[i])) continue;
          const dx = this.ax[i] - ax, dz = this.az[i] - az;
          const d2 = dx * dx + dz * dz;
          if (d2 < bd) {
            bd = d2;
            best = i;
          }
        }
      }
    }
    return best;
  }

  private nearestScan(ax: number, az: number, r2: number, net: number, skipKinds: number): number {
    let best = -1, bd = r2;
    for (let i = 0; i < this.n; i++) {
      if (net >= 0 && this.net[i] !== net) continue;
      if (this.kind[i] === K_FREE || skipKinds & (1 << this.kind[i])) continue;
      const dx = this.ax[i] - ax, dz = this.az[i] - az;
      const d2 = dx * dx + dz * dz;
      if (d2 < bd) {
        bd = d2;
        best = i;
      }
    }
    return best;
  }

  /** Every node within r of ABSOLUTE ax/az → out (count returned, ≤ out.length). */
  within(ax: number, az: number, r: number, out: Int32Array): number {
    let n = 0;
    const r2 = r * r;
    const x0 = Math.floor((ax - r) / CELL), x1 = Math.floor((ax + r) / CELL);
    const z0 = Math.floor((az - r) / CELL), z1 = Math.floor((az + r) / CELL);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const c = this.grid.get(key(ix, iz));
        if (!c) continue;
        for (let k = 0; k < c.length; k++) {
          const i = c[k];
          const dx = this.ax[i] - ax, dz = this.az[i] - az;
          if (dx * dx + dz * dz <= r2 && n < out.length) out[n++] = i;
        }
      }
    }
    return n;
  }

  coarseKey(ix: number, iz: number): number {
    return key(ix, iz);
  }
}

export const COARSE_CELL = COARSE;

function dropFrom(m: Map<number, number[]>, k: number, i: number): void {
  const c = m.get(k);
  if (!c) return;
  const q = c.indexOf(i);
  if (q < 0) return;
  c[q] = c[c.length - 1];
  c.pop();
  if (!c.length) m.delete(k);
}

// ─────────────────────────────── builders ───────────────────────────────

interface Poly {
  x: Float64Array; // ABSOLUTE
  z: Float64Array;
  y: Float32Array;
  s: Float64Array; // cumulative length
  L: number;
}

function poly(points: Vec3[], ox: number, oz: number): Poly {
  const n = points.length;
  const p: Poly = { x: new Float64Array(n), z: new Float64Array(n), y: new Float32Array(n), s: new Float64Array(n), L: 0 };
  for (let i = 0; i < n; i++) {
    p.x[i] = points[i].x + ox;
    p.z[i] = points[i].z + oz;
    p.y[i] = points[i].y;
    if (i) {
      const dx = p.x[i] - p.x[i - 1], dz = p.z[i] - p.z[i - 1];
      p.s[i] = p.s[i - 1] + Math.sqrt(dx * dx + dz * dz);
    }
  }
  p.L = n ? p.s[n - 1] : 0;
  return p;
}

const _at = { x: 0, y: 0, z: 0, tx: 0, tz: 1 };
/** Point + unit tangent at arc length s. */
function sample(p: Poly, s: number): typeof _at {
  const n = p.x.length;
  let i = 1;
  while (i < n - 1 && p.s[i] < s) i++;
  const s0 = p.s[i - 1], s1 = p.s[i];
  const t = s1 > s0 ? Math.min(1, Math.max(0, (s - s0) / (s1 - s0))) : 0;
  const dx = p.x[i] - p.x[i - 1], dz = p.z[i] - p.z[i - 1];
  const l = Math.sqrt(dx * dx + dz * dz) || 1;
  _at.x = p.x[i - 1] + dx * t;
  _at.z = p.z[i - 1] + dz * t;
  _at.y = p.y[i - 1] + (p.y[i] - p.y[i - 1]) * t;
  _at.tx = dx / l;
  _at.tz = dz / l;
  return _at;
}

/** City / town street mains for one road edge: manholes every 40–70 m, both sides on wide streets. */
function streetMain(net: GasNet, e: RoadEdge, A: number, B: number, ox: number, oz: number, salt: number, out?: number[]): void {
  const p = poly(e.points, ox, oz);
  if (p.L < 1) {
    net.link(A, B);
    return;
  }
  const wide = e.kind === 'boulevard' || e.kind === 'street4' || e.width >= 12;
  const sides = wide ? 2 : 1;
  const rng = Rng.from(CONFIG.game.seed, e.id + salt, 8);
  const [s0, s1] = GAS.spacing;
  let any = false;
  for (let k = 0; k < sides; k++) {
    const side = wide ? (k ? -1 : 1) : (e.id & 1 ? 1 : -1);
    const off = side * Math.min(GAS.mainOffset + (wide ? e.width * 0.18 : 0), e.width * 0.45);
    let prev = A;
    let s = 14 + rng.next() * 22;
    while (s < p.L - 14) {
      const a = sample(p, s);
      // right of a→b = (-tz, tx)
      const m = net.add(K_MAN, NET_CITY, a.x - a.tz * off, a.y, a.z + a.tx * off);
      net.yaw[m] = Math.atan2(a.tx, a.tz);
      out?.push(m);
      net.link(prev, m);
      prev = m;
      any = true;
      net.counts.city++;
      s += s0 + rng.next() * (s1 - s0);
    }
    net.link(prev, B);
  }
  if (!any) net.link(A, B);
}

/** The node at a road graph node (one manhole per intersection, 30 % shutoff valves). */
function hubNode(net: GasNet, map: Map<number, number>, id: number, p: Vec3, edges: number, ox: number, oz: number, salt: number): number {
  let g = map.get(id);
  if (g !== undefined) return g;
  g = makeHub(net, id, p, edges, ox, oz, salt);
  map.set(id, g);
  return g;
}

function makeHub(net: GasNet, id: number, p: Vec3, edges: number, ox: number, oz: number, salt: number): number {
  const valve = edges >= 3 && Rng.from(CONFIG.game.seed, id + salt, 9).next() < GAS.valveChance;
  const g = net.add(valve ? K_VALVE : K_MAN, NET_CITY, p.x + ox, p.y, p.z + oz);
  if (valve) net.counts.valves++;
  else net.counts.city++;
  return g;
}

/** A gas meter on the facade of a lot facing its nearest main node. */
function meter(net: GasNet, lot: BuildingLot, ox: number, oz: number): void {
  const ax = lot.x + ox, az = lot.z + oz;
  const reach = GAS.meterReach + Math.max(lot.w, lot.d) * 0.5;
  const m = net.nearest(ax, az, reach, NET_CITY, (1 << K_METER) | (1 << K_PIPE) | (1 << K_STATION) | (1 << K_JUNC));
  if (m < 0) return;
  // node into the lot frame (yaw about Y: local x = right… use the rotation that maps local → world)
  const c = Math.cos(lot.yaw), s = Math.sin(lot.yaw);
  const dx = net.ax[m] - ax, dz = net.az[m] - az;
  // world = R(yaw) · local with R = [[c, s], [-s, c]] (three's Y rotation): local = Rᵀ · world
  const lx = c * dx - s * dz, lz = s * dx + c * dz;
  const hw = lot.w / 2, hd = lot.d / 2;
  let px: number, pz: number, nx: number, nz: number;
  if (Math.abs(lx) / hw > Math.abs(lz) / hd) {
    px = Math.sign(lx) * (hw + 0.12);
    pz = Math.max(-hd + 1, Math.min(hd - 1, lz * 0.3));
    nx = Math.sign(lx);
    nz = 0;
  } else {
    pz = Math.sign(lz) * (hd + 0.12);
    px = Math.max(-hw + 1, Math.min(hw - 1, lx * 0.3));
    nx = 0;
    nz = Math.sign(lz);
  }
  const wx = c * px + s * pz, wz = -s * px + c * pz;
  const wnx = c * nx + s * nz, wnz = -s * nx + c * nz;
  const i = net.add(K_METER, NET_CITY, ax + wx, lot.y + 1.05, az + wz);
  net.yaw[i] = Math.atan2(wnx, wnz);
  net.next[i] = lot.id;
  net.link(i, m);
  net.counts.meters++;
}

/** City mains + meters, sliced: yields between pieces of work (ctx.tasks drives it). */
export function* buildCity(net: GasNet, ctx: GameContext): Generator<void, void, void> {
  const data = ctx.world.data;
  const g = data?.roads;
  if (!g) return;
  const ox = ctx.origin.offset.x, oz = ctx.origin.offset.z;
  // NOTE: CityData is shifted in place by core; a shift between slices would change ox / oz: re-read per slice
  const hubs = new Map<number, number>();
  let k = 0;
  for (const e of g.edges) {
    if (e.kind === 'highway' || e.kind === 'ramp' || e.kind === 'lot') continue;
    const na = g.nodes[e.a], nb = g.nodes[e.b];
    if (!na || !nb) continue;
    const o = ctx.origin.offset;
    const A = hubNode(net, hubs, na.id, na.p, na.edges.length, o.x, o.z, 0);
    const B = hubNode(net, hubs, nb.id, nb.p, nb.edges.length, o.x, o.z, 0);
    streetMain(net, e, A, B, o.x, o.z, 0);
    if (++k % 24 === 0) yield;
  }
  void ox;
  void oz;
  for (const lot of data.buildings) {
    const o = ctx.origin.offset;
    meter(net, lot, o.x, o.z);
    if (++k % 120 === 0) yield;
  }
}

/** Z08-e: one highway-graph edge the gas net cares about (town street main or highway pipeline). */
interface EdgeRec {
  e: RoadEdge;
  street: boolean;
  /** ABSOLUTE bounding circle (centre = mid point, r = farthest end + pipeline offset + stations). */
  cx: number;
  cz: number;
  r: number;
  built: boolean;
  queued: boolean;
  building: boolean;
  /** The edge left the highway graph (pruned / compacted by highways): unbuilt then dropped. */
  gone: boolean;
  stamp: number;
  /** Gas nodes this edge owns (interior mains / pipe frames / stations; hubs + junctions are ref-counted). */
  nodes: number[];
  ha: RoadNode | null;
  hb: RoadNode | null;
  L: number;
}

interface HubRef {
  i: number;
  refs: number;
}

/**
 * Incremental: town streets (mains) + highway pipelines from the highway graph's edges, inside a WINDOW around the
 * camera (Z08-e): edges within `GAS.windowBuild` are laid, edges beyond `GAS.windowDrop` are freed (their nodes go
 * back to the GasNet free list) and re-laid when the camera comes back. Edges are tracked by OBJECT (WeakMap), so the
 * highway graph may prune / compact its arrays: a shrunk / reordered array triggers a full resync.
 */
export class HighwayIngest {
  private graph: RoadGraph | null = null;
  private version = -1;
  /** Edges of the graph already looked at (index), with the last one seen (detects compaction). */
  private seen = 0;
  private lastEdge: RoadEdge | null = null;
  private recOf = new WeakMap<RoadEdge, EdgeRec>();
  private recs: EdgeRec[] = [];
  private queue: EdgeRec[] = [];
  private hubs = new Map<RoadNode, HubRef>();
  private juncs = new Map<RoadNode, HubRef>();
  private stampGen = 0;
  private winT = 0;
  private fx = 0;
  private fz = 0;
  private it: Generator<void, void, void> | null = null;

  constructor(private net: GasNet, private ctx: GameContext) {}

  /** Records kept (debug / stats). */
  get edges(): number {
    return this.recs.length;
  }

  /**
   * Every frame (cheap): picks up new graph edges, and ~1 Hz re-windows around the ABSOLUTE focus. `busy` = fronts /
   * pending pops reference node indices: nothing is freed then (they finish in seconds).
   */
  sync(dt: number, fx: number, fz: number, busy: boolean): void {
    const g = this.ctx.highways?.graph;
    if (!g) return;
    const ver = this.ctx.highways?.graphVersion ?? 0;
    if (g !== this.graph || ver !== this.version || g.edges.length !== this.seen) {
      const compacted = g !== this.graph || g.edges.length < this.seen || (this.seen > 0 && g.edges[this.seen - 1] !== this.lastEdge);
      this.graph = g;
      this.version = ver;
      if (compacted) this.resync(g);
      else for (let k = this.seen; k < g.edges.length; k++) this.see(g.edges[k]);
      this.seen = g.edges.length;
      this.lastEdge = this.seen ? g.edges[this.seen - 1] : null;
      this.winT = 0;
    }
    this.fx = fx;
    this.fz = fz;
    this.winT -= dt;
    if (this.winT > 0) return;
    this.winT = 1;
    const B = GAS.windowBuild, D = GAS.windowDrop;
    for (let k = this.recs.length - 1; k >= 0; k--) {
      const r = this.recs[k];
      if (r.building) continue;
      const dx = r.cx - fx, dz = r.cz - fz;
      const d = Math.sqrt(dx * dx + dz * dz) - r.r;
      if (r.gone) {
        if (busy) continue;
        if (r.built) this.unbuild(r);
        r.queued = false;
        this.recs[k] = this.recs[this.recs.length - 1];
        this.recs.pop();
        continue;
      }
      if (r.built) {
        if (d > D && !busy) this.unbuild(r);
      } else if (!r.queued && d < B) {
        r.queued = true;
        this.queue.push(r);
      }
    }
    if (this.queue.length > 1) {
      // nearest first (the queue is short: only edges that just came into the window)
      this.queue.sort((a, b) => {
        const da = (a.cx - fx) ** 2 + (a.cz - fz) ** 2 - a.r * a.r, db = (b.cx - fx) ** 2 + (b.cz - fz) ** 2 - b.r * b.r;
        return db - da; // popped from the end
      });
    }
  }

  private see(e: RoadEdge | undefined): void {
    if (!e || e.points.length < 2 || this.recOf.has(e)) return;
    const street = e.kind === 'street2' && e.sidewalk > 0;
    if (!street && e.kind !== 'highway') return;
    const o = this.ctx.origin.offset;
    const pts = e.points, m = pts[pts.length >> 1];
    const cx = m.x + o.x, cz = m.z + o.z;
    let r = 0;
    for (let q = 0; q < pts.length; q++) {
      const dx = pts[q].x + o.x - cx, dz = pts[q].z + o.z - cz;
      const d = dx * dx + dz * dz;
      if (d > r) r = d;
    }
    const rec: EdgeRec = {
      e, street, cx, cz, r: Math.sqrt(r) + GAS.pipeOffset + e.width + 90, built: false, queued: false, building: false, gone: false,
      stamp: this.stampGen, nodes: [], ha: null, hb: null, L: 0,
    };
    this.recOf.set(e, rec);
    this.recs.push(rec);
  }

  /** The graph was replaced / pruned / compacted: every record whose edge is no longer in it is marked gone. */
  private resync(g: RoadGraph): void {
    const gen = ++this.stampGen;
    for (const e of g.edges) {
      if (!e) continue;
      const r = this.recOf.get(e);
      if (r) r.stamp = gen;
      else {
        this.see(e);
        const n = this.recOf.get(e);
        if (n) n.stamp = gen;
      }
    }
    for (const r of this.recs) if (r.stamp !== gen) r.gone = true;
  }

  pending(): boolean {
    return !!this.it || this.queue.length > 0;
  }

  /** One slice of work (≤ ~24 terrain samples): ctx.tasks calls it until pending() is false. */
  step(): void {
    if (!this.it) this.it = this.run();
    if (this.it.next().done) this.it = null;
  }

  /** Queued edges, nearest first; the graph is LOCAL, read with the offset of the frame the edge starts in (→ ABSOLUTE). */
  private *run(): Generator<void, void, void> {
    while (this.queue.length) {
      const r = this.queue.pop()!;
      r.queued = false;
      const g = this.graph;
      if (r.built || r.gone || !g) continue;
      // left the window while it waited (fast flight): the next 1 Hz pass queues it again if it comes back
      const qx = r.cx - this.fx, qz = r.cz - this.fz;
      if (Math.sqrt(qx * qx + qz * qz) - r.r > GAS.windowDrop) continue;
      const e = r.e;
      const o = this.ctx.origin.offset;
      r.building = true;
      r.built = true;
      try {
        const na = g.nodes[e.a], nb = g.nodes[e.b];
        if (r.street) {
          if (!na || !nb) continue;
          const A = this.hubRef(this.hubs, na, true, o.x, o.z);
          const B = this.hubRef(this.hubs, nb, true, o.x, o.z);
          r.ha = na;
          r.hb = nb;
          streetMain(this.net, e, A, B, o.x, o.z, 100000, r.nodes);
          yield;
        } else {
          yield* this.pipeline(r, na, nb, o.x, o.z);
        }
      } catch {
        /* a malformed edge: leave what was laid (freed with the record) */
      } finally {
        r.building = false;
      }
    }
  }

  /** Hub (street main) or junction (pipeline) node at a road node, shared by every edge there (ref-counted). */
  private hubRef(map: Map<RoadNode, HubRef>, rn: RoadNode, street: boolean, ox: number, oz: number): number {
    let h = map.get(rn);
    if (!h) {
      let i: number;
      if (street) i = makeHub(this.net, rn.id, rn.p, rn.edges.length, ox, oz, 100000);
      else {
        i = this.net.add(K_JUNC, NET_PIPE, rn.p.x + ox, rn.p.y - 2, rn.p.z + oz);
        this.net.state[i] = S_HIDDEN;
      }
      h = { i, refs: 0 };
      map.set(rn, h);
    }
    h.refs++;
    return h.i;
  }

  private unref(map: Map<RoadNode, HubRef>, rn: RoadNode | null): void {
    if (!rn) return;
    const h = map.get(rn);
    if (!h || --h.refs > 0) return;
    map.delete(rn);
    this.net.free(h.i);
  }

  private unbuild(r: EdgeRec): void {
    const N = r.nodes;
    for (let k = 0; k < N.length; k++) this.net.free(N[k]);
    N.length = 0;
    const map = r.street ? this.hubs : this.juncs;
    this.unref(map, r.ha);
    this.unref(map, r.hb);
    r.ha = r.hb = null;
    this.net.counts.pipeM -= r.L;
    r.L = 0;
    r.built = false;
  }

  private inFlat(ax: number, az: number): boolean {
    const c = CONFIG.world.cityBounds, a = CONFIG.world.airportBounds;
    const m = 30;
    return (ax > c.minX - m && ax < c.maxX + m && az > c.minZ - m && az < c.maxZ + m)
      || (ax > a.minX - m && ax < a.maxX + m && az > a.minZ - m && az < a.maxZ + m);
  }

  // ASK-T1-mxr2b6oo (Z09-e hitch): the pipeline survey spans a 7 km window; world.groundHeightAt there builds cold
  // highway corridor cells on the main thread (180–950 ms per teleport hop) and thrashes the terrain's corridor cache
  // (it prunes around the QUERY point = evicts the player's own cells). The pure generator + this edge's own carve
  // profile (the corridor carve formula: formation, fill 0.62 / cut 1.05 slopes) is microseconds and seed-stable.
  private readonly tInfo = newInfo();
  private readonly wInfo = newWaterInfo();
  private wetMemo = false;

  /**
   * Ground (ABSOLUTE) at a point `edge` m beyond the paved edge of a road whose surface is at `roadY` there. Sets
   * `wetMemo` (deep water at that point). City / airport flat zones ask the world (cheap: no corridors there).
   */
  private ground(ax: number, az: number, roadY: number, edge: number): number {
    this.wetMemo = false;
    try {
      if (this.inFlat(ax, az)) {
        const o = this.ctx.origin.offset;
        const h = this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
        return Number.isFinite(h) ? h : NaN;
      }
      const n = sampleTerrain(ax, az, this.tInfo);
      if (!Number.isFinite(n)) return NaN;
      const W = waterInfoAbs(ax, az, this.wInfo, CONFIG.game.seed, n);
      this.wetMemo = W.kind !== 'none' && W.level - n > 1;
      if (!Number.isFinite(roadY)) return n;
      const w = Math.max(0, edge - 1.4);
      const base = roadY - 0.22;
      const lo = base - w * 0.62, hi = base + w * 1.05;
      return n < lo ? lo : n > hi ? hi : n;
    } catch {
      return NaN;
    }
  }

  /** A pipeline 25 m to the right of the highway on H-frames every 18 m; maybe a pumping station with spheres. */
  private *pipeline(r: EdgeRec, na: RoadNode | undefined, nb: RoadNode | undefined, ox: number, oz: number): Generator<void, void, void> {
    const net = this.net;
    const e = r.e;
    const p = poly(e.points, ox, oz);
    if (p.L < 40) return;
    const out = r.nodes;
    const rng = Rng.from(CONFIG.game.seed, Math.round(p.x[0]), Math.round(p.z[0]), 8);
    const off = GAS.pipeOffset + e.width * 0.5;
    const step = GAS.frameSpacing;
    const n = Math.max(2, Math.round(p.L / step));
    const J0 = na ? this.hubRef(this.juncs, na, false, ox, oz) : -1;
    const J1 = nb ? this.hubRef(this.juncs, nb, false, ox, oz) : -1;
    r.ha = na ?? null;
    r.hb = nb ?? null;
    let prev = J0, prevVis = -1, prevGy = NaN;
    let mid = -1;
    for (let k = 1; k < n; k++) {
      const s = (k / n) * p.L;
      const a = sample(p, s);
      const x = a.x - a.tz * off, z = a.z + a.tx * off;
      const gy = this.ground(x, z, a.y, off - e.width * 0.5);
      const wet = this.wetMemo;
      const i = net.add(K_PIPE, NET_PIPE, x, (Number.isFinite(gy) ? gy : a.y) + GAS.pipeHeight, z);
      out.push(i);
      net.aux[i] = Number.isFinite(gy) ? gy : a.y;
      net.yaw[i] = Math.atan2(a.tx, a.tz);
      const hidden = !Number.isFinite(gy) || this.inFlat(x, z) || wet || Math.abs(gy - a.y) > 14;
      if (hidden) net.state[i] = S_HIDDEN;
      net.link(prev, i);
      if (!hidden && prevVis >= 0 && prevVis === prev && Math.abs(gy - prevGy) < 9) net.next[prevVis] = i;
      prev = i;
      prevVis = hidden ? -1 : i;
      prevGy = gy;
      if (k === n >> 1) mid = i;
      net.counts.pipe++;
      if (k % 24 === 0) yield;
    }
    net.link(prev, J1);
    net.counts.pipeM += p.L;
    r.L = p.L;
    // pumping station (2–3 storage spheres) beside the pipe, ≈ one per stationEvery m
    if (mid >= 0 && !(net.state[mid] & S_HIDDEN) && rng.next() < p.L / GAS.stationEvery) {
      const a = sample(p, p.L / 2);
      const nS = 2 + (rng.next() < 0.5 ? 1 : 0);
      let link = mid;
      for (let q = 0; q < nS; q++) {
        const R = 10 + rng.next() * 5;
        const along = (q - (nS - 1) / 2) * 36;
        const side = off + 34 + R;
        const x = a.x - a.tz * side + a.tx * along, z = a.z + a.tx * side + a.tz * along;
        const gy = this.ground(x, z, a.y, side - e.width * 0.5);
        if (!Number.isFinite(gy) || this.wetMemo || this.inFlat(x, z)) continue;
        const i = net.add(K_STATION, NET_PIPE, x, gy + R * 1.4, z);
        out.push(i);
        net.aux[i] = R;
        net.yaw[i] = Math.atan2(a.tx, a.tz);
        net.link(link, i);
        link = i;
        net.counts.stations++;
      }
    }
  }
}
