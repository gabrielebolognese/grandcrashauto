import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { CONFIG } from '../../config';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { rectDist } from '../../terrain/gen/height';
import { newWaterInfo, waterInfoAbs, type WaterInfo } from '../../terrain/gen/water';
import { setUpdateRange } from '../../core/nogc';
import { ICE } from './config';
import { createIceMaterial, newSheetUniforms, type SheetUniforms } from './shader';

/**
 * T6-N05 · one frozen sheet: a grid of 16 m tiles over a lake / sea bay, anchored at an ABSOLUTE corner (never
 * shifted). Tile arrays (stress, crack, thickness, depth, state), one merged mesh (4 verts per tile, aIce updated by
 * ranges), fixed cuboid colliders merged along X runs of standing tiles (rebuilt per row, queued).
 * The group is top-level (core shifts it); colliders are parentless (core shifts them).
 */

export const SOLID = 0;
export const CRACKED = 1;
export const BROKEN = 2;

const WI: WaterInfo = newWaterInfo();
const _m = new THREE.Matrix4();

/** T6-N05-b · a pressure ridge pushing the sheet up (ABSOLUTE centre, ring radius, height, rise 0..1). */
export interface RidgeLift {
  cx: number;
  cz: number;
  R: number;
  H: number;
  k: number;
}

export interface FreezeSpec {
  ax: number;
  az: number;
  thickness: number;
  /** explicit thickness everywhere (no ice-road strip) */
  uniform?: boolean;
  auto?: boolean;
  /** an artificial pond: circle of this radius at `level` (no real water) */
  pond?: { radius: number; level: number; ground: number };
  name?: string;
  key?: string;
}

let sheetIds = 0;

export class Sheet {
  readonly id = ++sheetIds;
  readonly group = new THREE.Group();
  readonly uniforms: SheetUniforms = newSheetUniforms();
  name = 'Frozen lake';
  key = '';
  auto = false;
  pond: FreezeSpec['pond'] | null = null;
  // grid (ABSOLUTE anchor = the corner of cell (0, 0))
  ax0 = 0;
  az0 = 0;
  nx = 0;
  nz = 0;
  level = 0;
  top = 0;
  kind: 'lake' | 'sea' | 'pond' = 'lake';
  bodyId = '';
  cellTile: Int32Array = new Int32Array(0); // cell → tile index, -1 = no ice
  // tiles
  n = 0;
  ti: Int16Array = new Int16Array(0);
  tj: Int16Array = new Int16Array(0);
  stress: Float32Array = new Float32Array(0);
  crack: Float32Array = new Float32Array(0);
  thick: Float32Array = new Float32Array(0);
  depth: Float32Array = new Float32Array(0);
  shore: Float32Array = new Float32Array(0); // 0..1 from the shore (freeze front)
  state: Uint8Array = new Uint8Array(0);
  brokeAt: Float32Array = new Float32Array(0); // game time the tile broke (refreeze)
  active: Uint8Array = new Uint8Array(0); // in the active list
  activeList: number[] = [];
  // ice road (ABSOLUTE): centre line a → b
  road: { ax: number; az: number; bx: number; bz: number } | null = null;
  // build
  ready = false;
  failed = '';
  grow = 0; // 0..1 freeze animation
  thawing = false;
  thawT = 0;
  // render
  mesh: THREE.Mesh | null = null;
  geo: THREE.BufferGeometry | null = null;
  private aIce: THREE.BufferAttribute | null = null;
  /** T6-N05-b · the vertex lift channel (m, per vertex): pressure ridges buckle the sheet up. */
  private aLift: THREE.BufferAttribute | null = null;
  /** Pressure ridges on this sheet (Ridges.ts writes k while they rise). */
  readonly ridges: RidgeLift[] = [];
  private dirtyLo = Infinity;
  private dirtyHi = -1;
  private mat: THREE.MeshStandardMaterial | null = null;
  // colliders per row: handles (plain numbers: Rapier handles are bit-cast f64)
  rowCols: number[][] = [];
  rowQueue: number[] = [];
  private rowQueued: Uint8Array = new Uint8Array(0);
  /** collider handle → this sheet (for the grip hook / contact checks) */
  colSet = new Set<number>();
  // flood fill state
  private queue: Int32Array = new Int32Array(0);
  private qh = 0;
  private qt = 0;
  private visited: Uint8Array = new Uint8Array(0);
  private cellWater: Uint8Array = new Uint8Array(0);
  private seedI = 0;
  private seedJ = 0;
  private T = 16;
  thickness = 0.5;
  uniform = false;

  constructor(private ctx: GameContext, readonly spec: FreezeSpec) {
    this.group.name = 'thinice.sheet';
    this.group.userData.owner = 'thinice';
    this.thickness = spec.thickness;
    this.uniform = !!spec.uniform;
    this.auto = !!spec.auto;
    this.pond = spec.pond ?? null;
    if (spec.name) this.name = spec.name;
    this.key = spec.key ?? '';
  }

  // ─────────────────────────────── geometry helpers ───────────────────────────────
  get tileSize(): number {
    return this.T;
  }
  /** Tile at a LOCAL point, -1 outside. */
  tileAtLocal(x: number, z: number): number {
    const o = this.ctx.origin.offset;
    return this.tileAtAbs(x + o.x, z + o.z);
  }
  tileAtAbs(ax: number, az: number): number {
    if (!this.ready) return -1;
    const i = Math.floor((ax - this.ax0) / this.T);
    const j = Math.floor((az - this.az0) / this.T);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.nz) return -1;
    return this.cellTile[j * this.nx + i];
  }
  tileAt(i: number, j: number): number {
    if (i < 0 || j < 0 || i >= this.nx || j >= this.nz) return -1;
    return this.cellTile[j * this.nx + i];
  }
  /** Tile centre, ABSOLUTE. */
  centreAbs(t: number, out: { x: number; z: number }): void {
    out.x = this.ax0 + (this.ti[t] + 0.5) * this.T;
    out.z = this.az0 + (this.tj[t] + 0.5) * this.T;
  }
  /** Bounds (LOCAL) for queries. */
  boundsLocal(out: THREE.Box3): THREE.Box3 {
    const o = this.ctx.origin.offset;
    out.min.set(this.ax0 - o.x, this.top - 4, this.az0 - o.z);
    out.max.set(this.ax0 + this.nx * this.T - o.x, this.top + 8, this.az0 + this.nz * this.T - o.z);
    return out;
  }
  centreLocal(out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(this.ax0 + (this.seedI + 0.5) * this.T - o.x, this.top, this.az0 + (this.seedJ + 0.5) * this.T - o.z);
  }
  get seedAbs(): { x: number; z: number } {
    return { x: this.ax0 + (this.seedI + 0.5) * this.T, z: this.az0 + (this.seedJ + 0.5) * this.T };
  }

  // ─────────────────────────────── water queries ───────────────────────────────
  private waterAbs(ax: number, az: number): WaterInfo | null {
    if (this.pond) return null;
    const W = CONFIG.world;
    try {
      const flat = rectDist(ax, az, W.cityBounds) < 0 || rectDist(ax, az, W.airportBounds) < 0;
      if (flat && this.ctx.terrain?.waterInfo) {
        const o = this.ctx.origin.offset;
        return this.ctx.terrain.waterInfo(ax - o.x, az - o.z, WI);
      }
      return waterInfoAbs(ax, az, WI);
    } catch {
      return null;
    }
  }

  private isIceCell(ax: number, az: number): boolean {
    if (this.pond) {
      const s = this.seedAbs;
      const dx = ax - s.x;
      const dz = az - s.z;
      return dx * dx + dz * dz < this.pond.radius * this.pond.radius;
    }
    const I = this.waterAbs(ax, az);
    if (!I || I.kind === 'none' || I.kind === 'river') return false;
    if (I.bodyId !== this.bodyId || Math.abs(I.level - this.level) > 0.4) return false;
    return I.depth > 0.6;
  }

  /** Validate the seed and set up the grid. Returns an error string or ''. */
  begin(): string {
    const T = (this.T = ICE.tile);
    const s = this.spec;
    if (this.pond) {
      this.kind = 'pond';
      this.level = this.pond.level;
      this.bodyId = 'pond';
    } else {
      const I = this.waterAbs(s.ax, s.az);
      if (!I || I.kind === 'none') return 'no water here';
      if (I.kind === 'river') return 'rivers flow: pick a lake or the sea';
      this.kind = I.kind === 'sea' ? 'sea' : 'lake';
      this.level = I.level;
      this.bodyId = I.bodyId;
    }
    this.top = this.level + (this.kind === 'sea' ? ICE.freeboardSea : ICE.freeboardLake);
    const R = this.pond ? this.pond.radius + T : ICE.maxRadius;
    const half = Math.ceil(R / T);
    this.nx = this.nz = half * 2 + 1;
    this.ax0 = Math.floor(s.ax / T) * T - half * T;
    this.az0 = Math.floor(s.az / T) * T - half * T;
    this.seedI = half;
    this.seedJ = half;
    const cells = this.nx * this.nz;
    this.cellTile = new Int32Array(cells).fill(-1);
    this.visited = new Uint8Array(cells);
    this.cellWater = new Uint8Array(cells);
    this.queue = new Int32Array(cells);
    this.qh = this.qt = 0;
    const c0 = this.seedJ * this.nx + this.seedI;
    this.visited[c0] = 1;
    this.queue[this.qt++] = c0;
    // tile arrays at max size, trimmed later
    const M = Math.min(ICE.maxTiles, cells);
    this.ti = new Int16Array(M);
    this.tj = new Int16Array(M);
    this.depth = new Float32Array(M);
    return '';
  }

  /** One slice of the flood fill (≤ budget ms). True when finished. */
  fillStep(budgetMs: number): boolean {
    const t0 = performance.now();
    const T = this.T;
    const R2 = (this.pond ? this.pond.radius : ICE.maxRadius) ** 2;
    const max = this.ti.length;
    while (this.qh < this.qt) {
      if (performance.now() - t0 > budgetMs) return false;
      const c = this.queue[this.qh++];
      const i = c % this.nx;
      const j = (c / this.nx) | 0;
      const ax = this.ax0 + (i + 0.5) * T;
      const az = this.az0 + (j + 0.5) * T;
      const dx = i - this.seedI;
      const dz = j - this.seedJ;
      if ((dx * dx + dz * dz) * T * T > R2) continue;
      if (!this.isIceCell(ax, az)) continue;
      if (this.n >= max) break;
      const t = this.n++;
      this.cellTile[c] = t;
      this.cellWater[c] = 1;
      this.ti[t] = i;
      this.tj[t] = j;
      this.depth[t] = this.pond ? Math.max(0.6, this.pond.level - this.pond.ground) : Math.max(0.5, WI.depth);
      // 4-neighbours
      if (i > 0) this.push(c - 1);
      if (i < this.nx - 1) this.push(c + 1);
      if (j > 0) this.push(c - this.nx);
      if (j < this.nz - 1) this.push(c + this.nx);
    }
    return true;
  }

  private push(c: number): void {
    if (this.visited[c]) return;
    this.visited[c] = 1;
    this.queue[this.qt++] = c;
  }

  /** After the fill: tile arrays, shore distance, the ice road, thickness, mesh. Returns '' or an error. */
  finish(): string {
    const n = this.n;
    if (n < 4) return 'that water is too small to freeze';
    this.ti = this.ti.slice(0, n);
    this.tj = this.tj.slice(0, n);
    this.depth = this.depth.slice(0, n);
    this.stress = new Float32Array(n);
    this.crack = new Float32Array(n);
    this.thick = new Float32Array(n);
    this.shore = new Float32Array(n);
    this.state = new Uint8Array(n);
    this.brokeAt = new Float32Array(n);
    this.active = new Uint8Array(n);
    this.visited = new Uint8Array(0);
    this.cellWater = new Uint8Array(0);
    this.queue = new Int32Array(0);
    this.shoreDistances();
    this.pickRoad();
    this.setThickness(this.thickness, this.uniform);
    this.buildMesh();
    this.rowCols = [];
    for (let j = 0; j < this.nz; j++) this.rowCols.push([]);
    this.rowQueued = new Uint8Array(this.nz);
    for (let j = 0; j < this.nz; j++) this.rebuildRow(j);
    this.ready = true;
    return '';
  }

  /** Multi-source BFS from the shore tiles → 0..1 (the freeze grows from the shore inward). */
  private shoreDistances(): void {
    const n = this.n;
    const d = new Int32Array(n).fill(-1);
    const q = new Int32Array(n);
    let h = 0;
    let t = 0;
    for (let k = 0; k < n; k++) {
      const i = this.ti[k];
      const j = this.tj[k];
      if (this.tileAt(i - 1, j) < 0 || this.tileAt(i + 1, j) < 0 || this.tileAt(i, j - 1) < 0 || this.tileAt(i, j + 1) < 0) {
        d[k] = 0;
        q[t++] = k;
      }
    }
    let maxD = 1;
    while (h < t) {
      const k = q[h++];
      const i = this.ti[k];
      const j = this.tj[k];
      for (let s = 0; s < 4; s++) {
        const nb = this.tileAt(i + (s === 0 ? 1 : s === 1 ? -1 : 0), j + (s === 2 ? 1 : s === 3 ? -1 : 0));
        if (nb < 0 || d[nb] >= 0) continue;
        d[nb] = d[k] + 1;
        if (d[nb] > maxD) maxD = d[nb];
        q[t++] = nb;
      }
    }
    for (let k = 0; k < n; k++) this.shore[k] = Math.max(0, d[k]) / maxD;
  }

  /** The longest straight chord through the seed (8 directions) = the ice road. */
  private pickRoad(): void {
    const T = this.T;
    let best = 0;
    let bi0 = 0, bj0 = 0, bi1 = 0, bj1 = 0;
    for (let a = 0; a < 8; a++) {
      const ang = (a / 8) * Math.PI;
      const dx = Math.cos(ang);
      const dz = Math.sin(ang);
      const end = (sgn: number): [number, number, number] => {
        let k = 0;
        let li = this.seedI, lj = this.seedJ;
        for (;;) {
          const i = Math.round(this.seedI + dx * k * sgn);
          const j = Math.round(this.seedJ + dz * k * sgn);
          if (this.tileAt(i, j) < 0) break;
          li = i;
          lj = j;
          k++;
        }
        return [li, lj, k];
      };
      const [i0, j0, k0] = end(-1);
      const [i1, j1, k1] = end(1);
      if (k0 + k1 > best) {
        best = k0 + k1;
        bi0 = i0; bj0 = j0; bi1 = i1; bj1 = j1;
      }
    }
    if (best < 6) {
      this.road = null;
      return;
    }
    // pull the ends one tile in from the shore
    this.road = {
      ax: this.ax0 + (bi0 + 0.5) * T, az: this.az0 + (bj0 + 0.5) * T,
      bx: this.ax0 + (bi1 + 0.5) * T, bz: this.az0 + (bj1 + 0.5) * T,
    };
  }

  /** Distance (m) from an ABSOLUTE point to the ice road line (Infinity without a road). */
  roadDist(ax: number, az: number): number {
    const r = this.road;
    if (!r) return Infinity;
    const vx = r.bx - r.ax;
    const vz = r.bz - r.az;
    const L2 = vx * vx + vz * vz || 1;
    const t = Math.max(0, Math.min(1, ((ax - r.ax) * vx + (az - r.az) * vz) / L2));
    const px = r.ax + vx * t - ax;
    const pz = r.az + vz * t - az;
    return Math.sqrt(px * px + pz * pz);
  }

  /** Thickness everywhere (uniform) or road strip + sides. */
  setThickness(th: number, uniform: boolean): void {
    this.thickness = th;
    this.uniform = uniform;
    const T = this.T;
    for (let k = 0; k < this.n; k++) {
      let t = th;
      if (!uniform && this.road && !this.pond) {
        const ax = this.ax0 + (this.ti[k] + 0.5) * T;
        const az = this.az0 + (this.tj[k] + 0.5) * T;
        t = this.roadDist(ax, az) < ICE.roadHalf + T * 0.5 ? Math.max(th, ICE.roadThickness) : Math.min(th, ICE.roadSide);
      }
      // the shore rim is thinner (the jumbo punches through at the edge)
      if (this.shore[k] < 0.08 && th >= 1) t *= 0.55;
      this.thick[k] = t;
    }
    if (this.aIce) {
      for (let k = 0; k < this.n; k++) this.writeTile(k);
    }
  }

  // ─────────────────────────────── mesh ───────────────────────────────
  private buildMesh(): void {
    const n = this.n;
    const T = this.T;
    const pos = new Float32Array(n * 4 * 3);
    const nor = new Float32Array(n * 4 * 3);
    const ice = new Float32Array(n * 4 * 4);
    const idx = n * 4 > 65535 ? new Uint32Array(n * 6) : new Uint16Array(n * 6);
    const y = 0;
    for (let k = 0; k < n; k++) {
      const x0 = this.ti[k] * T;
      const z0 = this.tj[k] * T;
      const v = k * 4;
      const p = v * 3;
      pos[p] = x0; pos[p + 1] = y; pos[p + 2] = z0;
      pos[p + 3] = x0 + T; pos[p + 4] = y; pos[p + 5] = z0;
      pos[p + 6] = x0; pos[p + 7] = y; pos[p + 8] = z0 + T;
      pos[p + 9] = x0 + T; pos[p + 10] = y; pos[p + 11] = z0 + T;
      for (let q = 0; q < 4; q++) nor[p + q * 3 + 1] = 1;
      const ii = k * 6;
      idx[ii] = v; idx[ii + 1] = v + 2; idx[ii + 2] = v + 1;
      idx[ii + 3] = v + 1; idx[ii + 4] = v + 2; idx[ii + 5] = v + 3;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    const a = new THREE.BufferAttribute(ice, 4);
    a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aIce', a);
    const lf = new THREE.BufferAttribute(new Float32Array(n * 4), 1);
    lf.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aLift', lf);
    this.aLift = lf;
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    this.geo = g;
    this.aIce = a;
    for (let k = 0; k < n; k++) this.writeTile(k);
    this.dirtyLo = Infinity;
    this.dirtyHi = -1;
    a.needsUpdate = true;
    lf.needsUpdate = true;
    this.mat = createIceMaterial(this.uniforms);
    const mesh = new THREE.Mesh(g, this.mat);
    mesh.name = 'thinice.ice';
    mesh.receiveShadow = true;
    mesh.userData.owner = 'thinice';
    this.mesh = mesh;
    this.group.add(mesh);
    const o = this.ctx.origin.offset;
    this.group.position.set(this.ax0 - o.x, this.top, this.az0 - o.z);
    _m.identity();
  }

  /** Corner crack = max over the tiles sharing the corner (a continuous field across tiles). */
  private cornerCrack(i: number, j: number): number {
    let c = 0;
    for (let dj = -1; dj <= 0; dj++) {
      for (let di = -1; di <= 0; di++) {
        const t = this.tileAt(i + di, j + dj);
        if (t >= 0 && this.crack[t] > c) c = this.crack[t];
      }
    }
    return c;
  }

  /** Corner lift (m) = the highest ridge swell at the corner (a smooth hump either side of the ring, jagged). */
  private cornerLift(i: number, j: number): number {
    const R = this.ridges;
    if (!R.length) return 0;
    const x = this.ax0 + i * this.T;
    const z = this.az0 + j * this.T;
    const W = this.T * 0.95;
    let best = 0;
    for (let r = 0; r < R.length; r++) {
      const g = R[r];
      if (g.k <= 0) continue;
      const dx = x - g.cx;
      const dz = z - g.cz;
      const d = Math.abs(Math.sqrt(dx * dx + dz * dz) - g.R);
      if (d >= W) continue;
      const w = 1 - d / W;
      const h = g.H * 0.5 * g.k * w * w * (3 - 2 * w);
      if (h > best) best = h;
    }
    if (best <= 0) return 0;
    // jagged: a per-corner hash (stable)
    const hsh = Math.sin(i * 127.1 + j * 311.7) * 43758.5453;
    return best * (0.7 + 0.45 * (hsh - Math.floor(hsh)));
  }

  /** Rewrite one tile's 4 vertices. */
  writeTile(k: number): void {
    const a = this.aIce;
    if (!a) return;
    const arr = a.array as Float32Array;
    const i = this.ti[k];
    const j = this.tj[k];
    const br = this.state[k] === BROKEN ? 1 : 0;
    const sh = this.shore[k];
    const th = this.thick[k];
    const o = k * 16;
    arr[o] = this.cornerCrack(i, j);
    arr[o + 4] = this.cornerCrack(i + 1, j);
    arr[o + 8] = this.cornerCrack(i, j + 1);
    arr[o + 12] = this.cornerCrack(i + 1, j + 1);
    const lf = this.aLift;
    if (lf) {
      const la = lf.array as Float32Array;
      const v = k * 4;
      la[v] = this.cornerLift(i, j);
      la[v + 1] = this.cornerLift(i + 1, j);
      la[v + 2] = this.cornerLift(i, j + 1);
      la[v + 3] = this.cornerLift(i + 1, j + 1);
    }
    for (let q = 0; q < 4; q++) {
      arr[o + q * 4 + 1] = br;
      arr[o + q * 4 + 2] = sh;
      arr[o + q * 4 + 3] = th;
    }
    if (k * 4 < this.dirtyLo) this.dirtyLo = k * 4;
    if (k * 4 + 3 > this.dirtyHi) this.dirtyHi = k * 4 + 3;
  }

  /** A tile's crack changed: its neighbours' shared corners too. */
  touchCrack(k: number): void {
    const i = this.ti[k];
    const j = this.tj[k];
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        const t = this.tileAt(i + di, j + dj);
        if (t >= 0) this.writeTile(t);
      }
    }
  }

  /** Upload the dirty vertex range (once per frame). */
  flush(): void {
    const a = this.aIce;
    if (!a || this.dirtyHi < 0) return;
    setUpdateRange(a, (this.dirtyHi - this.dirtyLo + 1) * 4, this.dirtyLo * 4);
    if (this.aLift) setUpdateRange(this.aLift, this.dirtyHi - this.dirtyLo + 1, this.dirtyLo);
    this.dirtyLo = Infinity;
    this.dirtyHi = -1;
  }

  // ─────────────────────────────── colliders ───────────────────────────────
  queueRow(j: number): void {
    if (j < 0 || j >= this.nz || this.rowQueued[j]) return;
    this.rowQueued[j] = 1;
    this.rowQueue.push(j);
  }

  /** Rebuild queued rows (≤ max per call). Returns the rows done (the caller spawns floes after). */
  processRows(max: number, done: number[]): number {
    let c = 0;
    while (c < max && this.rowQueue.length) {
      const j = this.rowQueue.shift()!;
      this.rowQueued[j] = 0;
      this.rebuildRow(j);
      done.push(j);
      c++;
    }
    return c;
  }

  private removeRow(j: number): void {
    const w = this.ctx.physics.world;
    const list = this.rowCols[j];
    for (let k = 0; k < list.length; k++) {
      const c = w.getCollider(list[k]);
      this.colSet.delete(list[k]);
      if (c) w.removeCollider(c, false);
    }
    list.length = 0;
  }

  private rebuildRow(j: number): void {
    this.removeRow(j);
    if (this.thawing) return;
    const T = this.T;
    const o = this.ctx.origin.offset;
    const ph = this.ctx.physics;
    const list = this.rowCols[j];
    const hy = 0.5;
    let i = 0;
    while (i < this.nx) {
      const t = this.tileAt(i, j);
      if (t < 0 || this.state[t] === BROKEN) {
        i++;
        continue;
      }
      let e = i;
      while (e + 1 < this.nx) {
        const u = this.tileAt(e + 1, j);
        if (u < 0 || this.state[u] === BROKEN) break;
        e++;
      }
      const x0 = this.ax0 + i * T - o.x;
      const x1 = this.ax0 + (e + 1) * T - o.x;
      const zc = this.az0 + (j + 0.5) * T - o.z;
      const desc = R.ColliderDesc.cuboid((x1 - x0) / 2, hy, T / 2)
        .setTranslation((x0 + x1) / 2, this.top - hy, zc)
        .setFriction(ICE.iceFriction)
        .setRestitution(0.05)
        .setCollisionGroups(groups(G.WORLD));
      const c = ph.world.createCollider(desc);
      ph.tag(c, { kind: 'ground', material: 'snow', data: { thinice: this.id } });
      list.push(c.handle);
      this.colSet.add(c.handle);
      i = e + 1;
    }
  }

  // ─────────────────────────────── state ───────────────────────────────
  activate(k: number): void {
    if (this.active[k]) return;
    this.active[k] = 1;
    this.activeList.push(k);
  }

  /** A broken tile closes again (settled floes refreeze): a white scar of cracks stays. */
  refreezeTile(k: number): void {
    if (this.state[k] !== BROKEN || this.thawing) return;
    this.state[k] = CRACKED;
    this.crack[k] = 0.5;
    this.stress[k] = 0;
    this.touchCrack(k);
    this.queueRow(this.tj[k]);
  }

  isRowPending(j: number): boolean {
    return this.rowQueued[j] === 1;
  }

  /** Capacity (kg) of a tile now. */
  capacity(k: number): number {
    const cm = this.thick[k] * 100;
    return ICE.gold * cm * cm * (1 - ICE.crackedWeak * this.crack[k]);
  }

  /** Mesh range uploads + the group pose (anchored ABSOLUTE, so a shift never drifts it). */
  sync(): void {
    const o = this.ctx.origin.offset;
    this.group.position.set(this.ax0 - o.x, this.top, this.az0 - o.z);
    this.flush();
  }

  dispose(): void {
    for (let j = 0; j < this.rowCols.length; j++) this.removeRow(j);
    this.group.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.geo = null;
    this.aIce = null;
    this.aLift = null;
    this.ridges.length = 0;
    this.mesh = null;
  }

  /** Remove every collider at once (thaw). */
  dropColliders(): void {
    for (let j = 0; j < this.rowCols.length; j++) this.removeRow(j);
  }

  colliderHandles(): number {
    return this.colSet.size;
  }
}
