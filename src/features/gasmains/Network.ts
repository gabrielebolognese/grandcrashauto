import { CONFIG } from '../../config';
import { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import type { BuildingLot, RoadEdge, RoadGraph, Vec3 } from '../../world/types';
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
    if (this.n >= this.cap) this.grow(this.cap * 2);
    const i = this.n++;
    this.ax[i] = ax;
    this.az[i] = az;
    this.y[i] = y;
    this.kind[i] = kind;
    this.net[i] = net;
    this.state[i] = 0;
    this.aux[i] = 0;
    this.yaw[i] = 0;
    this.next[i] = -1;
    this.adj[i] = [];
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
      if (skipKinds & (1 << this.kind[i])) continue;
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
function streetMain(net: GasNet, e: RoadEdge, A: number, B: number, ox: number, oz: number, salt: number): void {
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
  const valve = edges >= 3 && Rng.from(CONFIG.game.seed, id + salt, 9).next() < GAS.valveChance;
  g = net.add(valve ? K_VALVE : K_MAN, NET_CITY, p.x + ox, p.y, p.z + oz);
  if (valve) net.counts.valves++;
  else net.counts.city++;
  map.set(id, g);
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

/** Incremental: town streets (mains) + highway pipelines from the highway graph's new edges. */
export class HighwayIngest {
  private done = 0;
  private graph: RoadGraph | null = null;
  private hubs = new Map<number, number>();
  private juncs = new Map<number, number>();

  constructor(private net: GasNet, private ctx: GameContext) {}

  private it: Generator<void, void, void> | null = null;

  pending(): boolean {
    const g = this.ctx.highways?.graph;
    if (!g) return false;
    if (g !== this.graph) {
      this.graph = g;
      this.done = 0;
      this.hubs.clear();
      this.juncs.clear();
      this.it = null;
    }
    return !!this.it || this.done < g.edges.length;
  }

  /** One slice of work (≤ ~24 terrain samples): ctx.tasks calls it until pending() is false. */
  step(): void {
    if (!this.it) this.it = this.run();
    if (this.it.next().done) this.it = null;
  }

  /** New edges in order; the graph is LOCAL, read with the offset of the frame the edge starts in (→ ABSOLUTE). */
  private *run(): Generator<void, void, void> {
    const g = this.graph;
    if (!g) return;
    while (this.done < g.edges.length) {
      const e = g.edges[this.done++];
      if (!e || e.points.length < 2) continue;
      const o = this.ctx.origin.offset;
      try {
        if (e.kind === 'street2' && e.sidewalk > 0) {
          const na = g.nodes[e.a], nb = g.nodes[e.b];
          if (!na || !nb) continue;
          const A = hubNode(this.net, this.hubs, na.id, na.p, na.edges.length, o.x, o.z, 100000);
          const B = hubNode(this.net, this.hubs, nb.id, nb.p, nb.edges.length, o.x, o.z, 100000);
          streetMain(this.net, e, A, B, o.x, o.z, 100000);
          yield;
        } else if (e.kind === 'highway') {
          yield* this.pipeline(g, e, o.x, o.z);
        }
      } catch {
        /* a malformed edge: skip it */
      }
    }
  }

  private junc(g: RoadGraph, id: number, ox: number, oz: number): number {
    let j = this.juncs.get(id);
    if (j !== undefined) return j;
    const p = g.nodes[id]?.p;
    if (!p) return -1;
    j = this.net.add(K_JUNC, NET_PIPE, p.x + ox, p.y - 2, p.z + oz);
    this.net.state[j] = S_HIDDEN;
    this.juncs.set(id, j);
    return j;
  }

  private inFlat(ax: number, az: number): boolean {
    const c = CONFIG.world.cityBounds, a = CONFIG.world.airportBounds;
    const m = 30;
    return (ax > c.minX - m && ax < c.maxX + m && az > c.minZ - m && az < c.maxZ + m)
      || (ax > a.minX - m && ax < a.maxX + m && az > a.minZ - m && az < a.maxZ + m);
  }

  private ground(ax: number, az: number): number {
    const o = this.ctx.origin.offset;
    try {
      const h = this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
      return Number.isFinite(h) ? h : NaN;
    } catch {
      return NaN;
    }
  }

  private wet(ax: number, az: number): boolean {
    const o = this.ctx.origin.offset;
    try {
      return this.ctx.world.isDeepWater(ax - o.x, az - o.z);
    } catch {
      return false;
    }
  }

  /** A pipeline 25 m to the right of the highway on H-frames every 18 m; maybe a pumping station with spheres. */
  private *pipeline(g: RoadGraph, e: RoadEdge, ox: number, oz: number): Generator<void, void, void> {
    const net = this.net;
    const p = poly(e.points, ox, oz);
    if (p.L < 40) return;
    const rng = Rng.from(CONFIG.game.seed, Math.round(p.x[0]), Math.round(p.z[0]), 8);
    const off = GAS.pipeOffset + e.width * 0.5;
    const step = GAS.frameSpacing;
    const n = Math.max(2, Math.round(p.L / step));
    const J0 = this.junc(g, e.a, ox, oz);
    const J1 = this.junc(g, e.b, ox, oz);
    let prev = J0, prevVis = -1, prevGy = NaN;
    let mid = -1;
    for (let k = 1; k < n; k++) {
      const s = (k / n) * p.L;
      const a = sample(p, s);
      const x = a.x - a.tz * off, z = a.z + a.tx * off;
      const gy = this.ground(x, z);
      const i = net.add(K_PIPE, NET_PIPE, x, (Number.isFinite(gy) ? gy : a.y) + GAS.pipeHeight, z);
      net.aux[i] = Number.isFinite(gy) ? gy : a.y;
      net.yaw[i] = Math.atan2(a.tx, a.tz);
      const hidden = !Number.isFinite(gy) || this.inFlat(x, z) || this.wet(x, z) || Math.abs(gy - a.y) > 14;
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
        const gy = this.ground(x, z);
        if (!Number.isFinite(gy) || this.wet(x, z) || this.inFlat(x, z)) continue;
        const i = net.add(K_STATION, NET_PIPE, x, gy + R * 1.4, z);
        net.aux[i] = R;
        net.yaw[i] = Math.atan2(a.tx, a.tz);
        net.link(link, i);
        link = i;
        net.counts.stations++;
      }
    }
  }
}
