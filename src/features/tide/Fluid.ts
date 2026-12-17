import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

/**
 * T8-N07 · the tide's grid: a square of n × n cells (LOCAL lower corner x0 / z0, cell cs metres) that follows the
 * crowd. It holds what the crowd needs to know about the ground (floor height, deep water, building cells with their
 * top + lot index), the people density (cloud-in-cell splat of the agents each sim step) with its gradient (the
 * pressure that spreads the tide and piles it against walls), a per-cell linked list of agents (hits / blasts query it),
 * and the goal field (Dijkstra distance from the goal cells → one of 8 directions per cell, double-buffered, built on
 * ctx.tasks in ≤ 2 ms slices). Everything is a preallocated typed array; the origin shift only moves x0 / z0.
 */

export const DIRX = new Float32Array([1, 0.7071, 0, -0.7071, -1, -0.7071, 0, 0.7071]);
export const DIRZ = new Float32Array([0, 0.7071, 1, 0.7071, 0, -0.7071, -1, -0.7071]);
const NI = [1, 1, 0, -1, -1, -1, 0, 1];
const NJ = [0, 1, 1, 1, 0, -1, -1, -1];
const STEP = [1, 1.4142, 1, 1.4142, 1, 1.4142, 1, 1.4142];

/** A climbable building (one D02 lot) the grid knows. LOCAL centre. */
export interface TideLot {
  set: string;
  id: number;
  cx: number;
  cz: number;
  base: number;
  top: number;
  floorH: number;
  /** Climb front height above the base (m). */
  front: number;
  /** People climbing / on the roof now (counted each step). */
  load: number;
  /** Contact sums this step: weight, x, z, layers. */
  cw: number;
  cx2: number;
  cz2: number;
  cl: number;
  /** Next glass burst at this front height (m). */
  glassAt: number;
  fallen: boolean;
  /** Roof reached (agents may walk its cells at `top`). */
  roof: boolean;
  /** Game time of the last contact (front decays without pressure). */
  touchT: number;
  /** Game time of the last D01 crush hit on its ground floor. */
  dmgT: number;
}

export class Grid {
  readonly n: number;
  readonly cs: number;
  readonly cells: number;
  x0 = 0;
  z0 = 0;
  /** Ground / water surface height per cell (valid when known = 1). */
  readonly floor: Float32Array;
  readonly known: Uint8Array;
  readonly water: Uint8Array;
  /** Building cell: lot index + 1 (0 = open). */
  readonly wall: Int32Array;
  readonly top: Float32Array;
  /** People density (people / m²) and its gradient. */
  readonly dens: Float32Array;
  readonly gx: Float32Array;
  readonly gz: Float32Array;
  /** Agent linked lists (head per cell, -1 = none; next per agent lives in Agents). */
  readonly head: Int32Array;
  /** Goal field (current): dir 0..7, 8 = goal cell, 255 = none. */
  dir: Uint8Array;
  private dirB: Uint8Array;
  private dist: Float32Array;
  private heap: Int32Array;
  private hpos: Int32Array;
  private hn = 0;
  fieldReady = false;
  /** A build is running (its goal + generation). */
  building = false;
  private buildGen = 0;
  /** Fallback when there is no field yet: a goal point (LOCAL). */
  goalX = 0;
  goalZ = 0;
  /** Bounding box of the density this step (cells, inclusive). */
  bi0 = 0;
  bi1 = -1;
  bj0 = 0;
  bj1 = -1;
  lots: TideLot[] = [];
  private lotKey = new Map<string, number>();
  /** Raster progress: rows still to sample (ordered from the centre out). */
  private rowQ: Int32Array;
  private rowN = 0;
  private rowK = 0;
  private fallbackY = 0;

  constructor(private ctx: GameContext, n: number, cs: number) {
    this.n = n;
    this.cs = cs;
    const c = (this.cells = n * n);
    this.floor = new Float32Array(c);
    this.known = new Uint8Array(c);
    this.water = new Uint8Array(c);
    this.wall = new Int32Array(c);
    this.top = new Float32Array(c);
    this.dens = new Float32Array(c);
    this.gx = new Float32Array(c);
    this.gz = new Float32Array(c);
    this.head = new Int32Array(c).fill(-1);
    this.dir = new Uint8Array(c).fill(255);
    this.dirB = new Uint8Array(c).fill(255);
    this.dist = new Float32Array(c);
    this.heap = new Int32Array(c);
    this.hpos = new Int32Array(c).fill(-1);
    this.rowQ = new Int32Array(n);
  }

  get size(): number {
    return this.n * this.cs;
  }

  /** Cell index of a LOCAL point, -1 outside. */
  cellAt(x: number, z: number): number {
    const i = Math.floor((x - this.x0) / this.cs), j = Math.floor((z - this.z0) / this.cs);
    if (i < 0 || j < 0 || i >= this.n || j >= this.n) return -1;
    return j * this.n + i;
  }

  /** Floor height at cell c (fallback while unsampled). */
  floorOf(c: number): number {
    return this.known[c] ? this.floor[c] : this.fallbackY;
  }

  /** Pile height (m) of a density (people / m²). */
  static pileH(d: number, layer: number, layerH: number): number {
    const l = d / layer - 1;
    return l > 0 ? l * layerH : 0;
  }

  // ─────────────────────────────── placement / re-centre ───────────────────────────────

  /** Centre the grid on a LOCAL point (whole cells) and start sampling it. keep = shift the known data. */
  centre(x: number, z: number, groundY: number): void {
    const n = this.n, cs = this.cs;
    const nx0 = Math.round((x - (n * cs) / 2) / cs) * cs;
    const nz0 = Math.round((z - (n * cs) / 2) / cs) * cs;
    const di = Math.round((nx0 - this.x0) / cs), dj = Math.round((nz0 - this.z0) / cs);
    const first = this.rowN === 0 && !this.known.some((v) => v === 1);
    this.fallbackY = groundY;
    if (!first && Math.abs(di) < n && Math.abs(dj) < n && (di !== 0 || dj !== 0)) {
      this.shiftArrays(di, dj);
    } else if (first || di !== 0 || dj !== 0) {
      this.known.fill(0);
      this.wall.fill(0);
      this.top.fill(0);
      this.water.fill(0);
    }
    this.x0 = nx0;
    this.z0 = nz0;
    // rows from the centre out
    const mid = Math.floor(n / 2);
    let k = 0;
    this.rowQ[k++] = mid;
    for (let d = 1; k < n; d++) {
      if (mid + d < n) this.rowQ[k++] = mid + d;
      if (k < n && mid - d >= 0) this.rowQ[k++] = mid - d;
    }
    this.rowN = n;
    this.rowK = 0;
    this.fieldReady = false;
    this.dir.fill(255);
  }

  /** Move the per-cell ground data by whole cells (new cells unknown). */
  private shiftArrays(di: number, dj: number): void {
    const n = this.n;
    const move = (a: Float32Array | Uint8Array | Int32Array, zero: number) => {
      // dst (i, j) = src (i + di, j + dj)
      const jStart = dj >= 0 ? 0 : n - 1, jEnd = dj >= 0 ? n : -1, jStep = dj >= 0 ? 1 : -1;
      const iStart = di >= 0 ? 0 : n - 1, iEnd = di >= 0 ? n : -1, iStep = di >= 0 ? 1 : -1;
      for (let j = jStart; j !== jEnd; j += jStep) {
        const sj = j + dj;
        for (let i = iStart; i !== iEnd; i += iStep) {
          const si = i + di;
          a[j * n + i] = si >= 0 && si < n && sj >= 0 && sj < n ? a[sj * n + si] : zero;
        }
      }
    };
    move(this.known, 0);
    move(this.floor, 0);
    move(this.water, 0);
    move(this.wall, 0);
    move(this.top, 0);
  }

  /** Origin shift: the grid moves with the world. */
  shift(dx: number, dz: number): void {
    this.x0 -= dx;
    this.z0 -= dz;
    this.goalX -= dx;
    this.goalZ -= dz;
    for (const l of this.lots) {
      l.cx -= dx;
      l.cz -= dz;
    }
  }

  /** Sample unknown rows (floor + water) until the deadline (ms). True = every row done. */
  sampleRows(deadline: number): boolean {
    const { ctx, n, cs } = this;
    const terr = ctx.terrain as unknown as { waterAt?: (x: number, z: number) => number | null };
    while (this.rowK < this.rowN) {
      const j = this.rowQ[this.rowK++];
      const z = this.z0 + (j + 0.5) * cs;
      for (let i = 0; i < n; i++) {
        const c = j * n + i;
        if (this.known[c]) continue;
        const x = this.x0 + (i + 0.5) * cs;
        let g = 0;
        let wet = 0;
        try {
          g = ctx.world.groundHeightAt(x, z);
          if (!Number.isFinite(g)) g = this.fallbackY;
          if (ctx.world.isDeepWater(x, z)) {
            wet = 1;
            const w = terr.waterAt?.(x, z);
            g = w !== null && w !== undefined && Number.isFinite(w) ? w : Math.max(g, 0);
          }
        } catch {
          g = this.fallbackY;
        }
        this.floor[c] = g;
        this.water[c] = wet;
        this.known[c] = 1;
      }
      if (performance.now() > deadline) return this.rowK >= this.rowN;
    }
    return true;
  }

  get sampling(): boolean {
    return this.rowK < this.rowN;
  }

  // ─────────────────────────────── buildings ───────────────────────────────

  /** Rasterize every D02 section over the grid (LOCAL). Cheap enough for one call (box rasters). */
  rasterBuildings(): number {
    const cd = this.ctx.cityDamage;
    this.wall.fill(0);
    this.top.fill(0);
    if (!cd) return 0;
    const n = this.n, cs = this.cs;
    const half = (n * cs) / 2;
    const cx = this.x0 + half, cz = this.z0 + half;
    let count = 0;
    const center = _c.set(cx, 0, cz);
    try {
      cd.forEachSection(center, half * 1.42 + 40, (set, lotId, s) => {
        const key = set + '#' + lotId;
        let li = this.lotKey.get(key);
        if (li === undefined) {
          li = this.lots.length;
          this.lotKey.set(key, li);
          this.lots.push({
            set, id: lotId, cx: s.cx, cz: s.cz, base: s.y, top: s.y + s.h, floorH: Math.max(2.6, s.floorH || 3.4),
            front: 0, load: 0, cw: 0, cx2: 0, cz2: 0, cl: 0, glassAt: 0, fallen: false, roof: false, touchT: -1e9, dmgT: -1e9,
          });
        }
        const L = this.lots[li];
        if (L.fallen) return;
        const t = s.y + s.h;
        if (t > L.top) {
          L.top = t;
          L.cx = s.cx;
          L.cz = s.cz;
        }
        if (s.y < L.base) L.base = s.y;
        // the rotated box → cells (lx = c dx − s dz, lz = s dx + c dz)
        const co = Math.cos(s.yaw), si = Math.sin(s.yaw);
        const hw = s.w / 2, hd = s.d / 2;
        const ex = Math.abs(co) * hw + Math.abs(si) * hd, ez = Math.abs(si) * hw + Math.abs(co) * hd;
        const i0 = Math.max(0, Math.floor((s.cx - ex - this.x0) / cs)), i1 = Math.min(n - 1, Math.floor((s.cx + ex - this.x0) / cs));
        const j0 = Math.max(0, Math.floor((s.cz - ez - this.z0) / cs)), j1 = Math.min(n - 1, Math.floor((s.cz + ez - this.z0) / cs));
        for (let j = j0; j <= j1; j++) {
          const z = this.z0 + (j + 0.5) * cs - s.cz;
          for (let i = i0; i <= i1; i++) {
            const x = this.x0 + (i + 0.5) * cs - s.cx;
            const lx = co * x - si * z, lz = si * x + co * z;
            if (lx < -hw || lx > hw || lz < -hd || lz > hd) continue;
            const c = j * n + i;
            this.wall[c] = li + 1;
            if (t > this.top[c]) this.top[c] = t;
            count++;
          }
        }
      });
    } catch {
      /* citydamage not ready */
    }
    return count;
  }

  /** A lot came down: its cells open up. */
  clearLot(li: number): void {
    const w = li + 1;
    for (let c = 0; c < this.cells; c++) if (this.wall[c] === w) {
      this.wall[c] = 0;
      this.top[c] = 0;
    }
    const L = this.lots[li];
    if (L) L.fallen = true;
  }

  /** The nearest open (non-building) cell centre to a LOCAL point within maxR cells → out; false = none. */
  nearestOpen(x: number, z: number, maxR: number, out: { x: number; z: number }): boolean {
    const c = this.cellAt(x, z);
    if (c < 0) return false;
    if (!this.wall[c]) {
      out.x = x;
      out.z = z;
      return true;
    }
    const n = this.n, ci = c % n, cj = (c - ci) / n;
    for (let r = 1; r <= maxR; r++) {
      let best = -1, bd = Infinity;
      for (let j = cj - r; j <= cj + r; j++) {
        if (j < 0 || j >= n) continue;
        for (let i = ci - r; i <= ci + r; i++) {
          if (i < 0 || i >= n || (Math.abs(i - ci) !== r && Math.abs(j - cj) !== r)) continue;
          const k = j * n + i;
          if (this.wall[k]) continue;
          const d = (i - ci) ** 2 + (j - cj) ** 2;
          if (d < bd) {
            bd = d;
            best = k;
          }
        }
      }
      if (best >= 0) {
        out.x = this.x0 + ((best % n) + 0.5) * this.cs;
        out.z = this.z0 + (Math.floor(best / n) + 0.5) * this.cs;
        return true;
      }
    }
    return false;
  }

  lotIndex(set: string, id: number): number {
    return this.lotKey.get(set + '#' + id) ?? -1;
  }

  // ─────────────────────────────── density ───────────────────────────────

  /** Clear the density / heads inside the last bbox (+1). */
  clearDensity(): void {
    const n = this.n;
    if (this.bi1 < this.bi0) return;
    const i0 = Math.max(0, this.bi0 - 1), i1 = Math.min(n - 1, this.bi1 + 1);
    const j0 = Math.max(0, this.bj0 - 1), j1 = Math.min(n - 1, this.bj1 + 1);
    for (let j = j0; j <= j1; j++) {
      const r = j * n;
      this.dens.fill(0, r + i0, r + i1 + 1);
      this.head.fill(-1, r + i0, r + i1 + 1);
      this.gx.fill(0, r + i0, r + i1 + 1);
      this.gz.fill(0, r + i0, r + i1 + 1);
    }
    this.bi0 = n;
    this.bi1 = -1;
    this.bj0 = n;
    this.bj1 = -1;
  }

  /** Cloud-in-cell splat of one person at LOCAL (x, z) (weight w people). */
  splat(x: number, z: number, w: number): void {
    const cs = this.cs, n = this.n;
    const fx = (x - this.x0) / cs - 0.5, fz = (z - this.z0) / cs - 0.5;
    let i = Math.floor(fx), j = Math.floor(fz);
    const tx = fx - i, tz = fz - j;
    if (i < 0) i = 0;
    else if (i > n - 2) i = n - 2;
    if (j < 0) j = 0;
    else if (j > n - 2) j = n - 2;
    const k = w / (cs * cs);
    const c = j * n + i;
    this.dens[c] += k * (1 - tx) * (1 - tz);
    this.dens[c + 1] += k * tx * (1 - tz);
    this.dens[c + n] += k * (1 - tx) * tz;
    this.dens[c + n + 1] += k * tx * tz;
    if (i < this.bi0) this.bi0 = i;
    if (i + 1 > this.bi1) this.bi1 = i + 1;
    if (j < this.bj0) this.bj0 = j;
    if (j + 1 > this.bj1) this.bj1 = j + 1;
  }

  /** Density gradient inside the bbox (no flux across region borders: street ↔ building / roof). */
  gradient(): void {
    const n = this.n, cs = this.cs, d = this.dens, w = this.wall;
    if (this.bi1 < this.bi0) return;
    const i0 = Math.max(1, this.bi0 - 1), i1 = Math.min(n - 2, this.bi1 + 1);
    const j0 = Math.max(1, this.bj0 - 1), j1 = Math.min(n - 2, this.bj1 + 1);
    const k = 1 / (2 * cs);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const c = j * n + i;
        // a neighbour in another region (a wall from the street, the street from a roof) mirrors the centre
        const dc = d[c], wc = w[c];
        const l = w[c - 1] !== wc ? dc : d[c - 1];
        const r = w[c + 1] !== wc ? dc : d[c + 1];
        const b = w[c - n] !== wc ? dc : d[c - n];
        const t = w[c + n] !== wc ? dc : d[c + n];
        this.gx[c] = (r - l) * k;
        this.gz[c] = (t - b) * k;
      }
    }
  }

  /** Bilinear density at a LOCAL point. */
  densAt(x: number, z: number): number {
    const cs = this.cs, n = this.n;
    const fx = (x - this.x0) / cs - 0.5, fz = (z - this.z0) / cs - 0.5;
    let i = Math.floor(fx), j = Math.floor(fz);
    if (i < 0 || j < 0 || i > n - 2 || j > n - 2) return 0;
    const tx = fx - i, tz = fz - j;
    const c = j * n + i, d = this.dens;
    return (d[c] * (1 - tx) + d[c + 1] * tx) * (1 - tz) + (d[c + n] * (1 - tx) + d[c + n + 1] * tx) * tz;
  }

  // ─────────────────────────────── goal field ───────────────────────────────

  /**
   * Start a field build toward the goal cells: a LOCAL point (radius m), or a lot (its cells + a ring round them).
   * The build runs on ctx.tasks; the current field stays in use until it is done.
   */
  buildField(gx: number, gz: number, radius: number, lot: number): void {
    this.goalX = gx;
    this.goalZ = gz;
    const gen = ++this.buildGen;
    this.building = true;
    const n = this.n, cs = this.cs;
    const dist = this.dist, hpos = this.hpos;
    let phase = 0;
    let seedRow = 0;
    this.ctx.tasks.enqueue('tide', () => {
      if (gen !== this.buildGen) return true; // superseded
      const deadline = performance.now() + 1.6;
      if (phase === 0) {
        dist.fill(Infinity);
        hpos.fill(-1);
        this.hn = 0;
        phase = 1;
        seedRow = 0;
      }
      if (phase === 1) {
        // seeds: the lot's cells, else the cells within radius of the goal (clamped into the grid)
        const lw = lot + 1;
        const cxg = Math.min(this.x0 + (n - 0.5) * cs, Math.max(this.x0 + 0.5 * cs, gx));
        const czg = Math.min(this.z0 + (n - 0.5) * cs, Math.max(this.z0 + 0.5 * cs, gz));
        const r2 = Math.max(radius, cs) ** 2;
        for (; seedRow < n; seedRow++) {
          const z = this.z0 + (seedRow + 0.5) * cs;
          for (let i = 0; i < n; i++) {
            const c = seedRow * n + i;
            let seed = false;
            if (lot >= 0) seed = this.wall[c] === lw;
            else {
              const x = this.x0 + (i + 0.5) * cs;
              seed = (x - cxg) ** 2 + (z - czg) ** 2 <= r2;
            }
            if (seed) {
              dist[c] = 0;
              this.push(c);
            }
          }
          if (performance.now() > deadline) {
            seedRow++;
            return false;
          }
        }
        if (this.hn === 0) {
          // nothing seeded (lot outside the grid): the nearest cell to the goal
          const c = this.cellAt(cxg, czg);
          if (c >= 0) {
            dist[c] = 0;
            this.push(c);
          }
        }
        phase = 2;
      }
      if (phase === 2) {
        const wall = this.wall, water = this.water, lw = lot + 1;
        let k = 0;
        while (this.hn > 0) {
          const c = this.pop();
          const dc = dist[c];
          const i = c % n, j = (c - i) / n;
          for (let s = 0; s < 8; s++) {
            const ii = i + NI[s], jj = j + NJ[s];
            if (ii < 0 || jj < 0 || ii >= n || jj >= n) continue;
            const cc = jj * n + ii;
            const wv = wall[cc];
            if (wv && wv !== lw) continue;
            // no corner cutting past walls
            if (s & 1 && (wall[j * n + ii] || wall[jj * n + i])) continue;
            const nd = dc + STEP[s] * (water[cc] ? 3 : 1);
            if (nd < dist[cc]) {
              dist[cc] = nd;
              if (hpos[cc] === -1) this.push(cc);
              else if (hpos[cc] >= 0) this.up(hpos[cc]);
            }
          }
          if ((++k & 255) === 0 && performance.now() > deadline) return false;
        }
        phase = 3;
        seedRow = 0;
      }
      if (phase === 3) {
        // directions: steepest descent over the 8 neighbours
        const out = this.dirB;
        for (; seedRow < n; seedRow++) {
          const j = seedRow;
          for (let i = 0; i < n; i++) {
            const c = j * n + i;
            const dc = dist[c];
            if (dc === 0) {
              out[c] = 8;
              continue;
            }
            if (!Number.isFinite(dc)) {
              out[c] = 255;
              continue;
            }
            let best = dc, bs = 255;
            for (let s = 0; s < 8; s++) {
              const ii = i + NI[s], jj = j + NJ[s];
              if (ii < 0 || jj < 0 || ii >= n || jj >= n) continue;
              const dd = dist[jj * n + ii];
              if (dd < best) {
                best = dd;
                bs = s;
              }
            }
            out[c] = bs;
          }
          if (performance.now() > deadline) {
            seedRow++;
            return false;
          }
        }
        const t = this.dir;
        this.dir = this.dirB;
        this.dirB = t;
        this.fieldReady = true;
        this.building = false;
      }
      return true;
    }, 1);
  }

  /** Cancel builds (dispose / drain). */
  cancelField(): void {
    this.buildGen++;
    this.building = false;
  }

  // ─── indexed binary heap on dist ───
  private push(c: number): void {
    const k = this.hn++;
    this.heap[k] = c;
    this.hpos[c] = k;
    this.up(k);
  }
  private pop(): number {
    const h = this.heap, p = this.hpos;
    const top = h[0];
    p[top] = -2;
    const last = h[--this.hn];
    if (this.hn > 0) {
      h[0] = last;
      p[last] = 0;
      this.down(0);
    }
    return top;
  }
  private up(k: number): void {
    const h = this.heap, d = this.dist, p = this.hpos;
    const c = h[k], dc = d[c];
    while (k > 0) {
      const pk = (k - 1) >> 1;
      const pc = h[pk];
      if (d[pc] <= dc) break;
      h[k] = pc;
      p[pc] = k;
      k = pk;
    }
    h[k] = c;
    p[c] = k;
  }
  private down(k: number): void {
    const h = this.heap, d = this.dist, p = this.hpos, N = this.hn;
    const c = h[k], dc = d[c];
    for (;;) {
      let m = 2 * k + 1;
      if (m >= N) break;
      if (m + 1 < N && d[h[m + 1]] < d[h[m]]) m++;
      if (d[h[m]] >= dc) break;
      h[k] = h[m];
      p[h[k]] = k;
      k = m;
    }
    h[k] = c;
    p[c] = k;
  }
}

const _c = new THREE.Vector3();
