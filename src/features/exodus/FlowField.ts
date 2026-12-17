import type { GameContext } from '../../game/contracts';
import type { RoadGraph } from '../../world/types';

/**
 * T8-N06 · the evacuation flow field: a 2D grid over the zone (ROOT space = LOCAL − exodus root position, so the
 * floating origin never touches it), cost per cell (open 1, streets 0.7, buildings 40, deep water 250, the threat's
 * reach a growing penalty), Dijkstra from the exit cells → one of 8 directions per cell (Uint8: 8 = exit, 255 = none).
 * Built on ctx.tasks in ≤ 2 ms slices (`step()` returns true when done); the caller double-buffers (swap on done).
 */

const DX = [1, 0.7071, 0, -0.7071, -1, -0.7071, 0, 0.7071];
const DZ = [0, 0.7071, 1, 0.7071, 0, -0.7071, -1, -0.7071];
const NX = [1, 1, 0, -1, -1, -1, 0, 1];
const NZ = [0, 1, 1, 1, 0, -1, -1, -1];
const STEP = [1, 1.4142, 1, 1.4142, 1, 1.4142, 1, 1.4142];

export interface FieldSpec {
  /** Root-space centre + half extents (m). */
  cx: number;
  cz: number;
  hw: number;
  hd: number;
  cell: number;
  /** Root position (LOCAL) at build time: local = root + p. */
  rootX: number;
  rootZ: number;
  /** Exit points (root space, x/z pairs). */
  exits: number[];
  /** Threat (root space) or null; its radius (m). */
  threat: { x: number; z: number; r: number } | null;
  /** City lots / roads to rasterize (LOCAL coordinates at build time). */
  roads: RoadGraph[];
  lots: { x: number; z: number; w: number; d: number; yaw: number }[];
}

export class FlowField {
  readonly ox: number;
  readonly oz: number;
  readonly cell: number;
  readonly nx: number;
  readonly nz: number;
  readonly cost: Float32Array;
  readonly dist: Float32Array;
  readonly dir: Uint8Array;
  readonly height: Float32Array;
  ready = false;
  /** Build progress 0..1 (state). */
  progress = 0;
  private phase = 0;
  private row = 0;
  private heap: Int32Array;
  private hpos: Int32Array;
  private hn = 0;
  private done = 0;

  constructor(private ctx: GameContext, readonly spec: FieldSpec) {
    const c = spec.cell;
    this.cell = c;
    this.nx = Math.max(4, Math.ceil((spec.hw * 2) / c));
    this.nz = Math.max(4, Math.ceil((spec.hd * 2) / c));
    this.ox = spec.cx - (this.nx * c) / 2;
    this.oz = spec.cz - (this.nz * c) / 2;
    const n = this.nx * this.nz;
    this.cost = new Float32Array(n);
    this.dist = new Float32Array(n).fill(Infinity);
    this.dir = new Uint8Array(n).fill(255);
    this.height = new Float32Array(n);
    this.heap = new Int32Array(n);
    this.hpos = new Int32Array(n).fill(-1);
  }

  get cells(): number {
    return this.nx * this.nz;
  }

  /** One slice (≤ budget ms). True when the field is ready. */
  step(budgetMs = 2): boolean {
    if (this.ready) return true;
    const t0 = performance.now();
    const S = this.spec;
    const nx = this.nx, nz = this.nz, c = this.cell;
    const world = this.ctx.world;
    while (performance.now() - t0 < budgetMs) {
      if (this.phase === 0) {
        // ground + water, one row at a time
        const j = this.row;
        const lz = S.rootZ + this.oz + (j + 0.5) * c;
        for (let i = 0; i < nx; i++) {
          const lx = S.rootX + this.ox + (i + 0.5) * c;
          const k = j * nx + i;
          let deep = false;
          let h = 0;
          try {
            h = world.groundHeightAt(lx, lz);
            deep = world.isDeepWater(lx, lz);
          } catch {
            /* streaming */
          }
          this.height[k] = Number.isFinite(h) ? h : 0;
          this.cost[k] = deep ? 250 : 1;
        }
        if (++this.row >= nz) {
          this.phase = 1;
          this.row = 0;
        }
        this.progress = 0.4 * (this.row / nz);
      } else if (this.phase === 1) {
        this.rasterize();
        this.phase = 2;
        this.progress = 0.45;
      } else if (this.phase === 2) {
        // seeds: the exit cells
        const ex = S.exits;
        for (let e = 0; e + 1 < ex.length; e += 2) {
          const i = Math.floor((ex[e] - this.ox) / c), j = Math.floor((ex[e + 1] - this.oz) / c);
          for (let dj = -1; dj <= 1; dj++)
            for (let di = -1; di <= 1; di++) {
              const ii = Math.min(nx - 1, Math.max(0, i + di)), jj = Math.min(nz - 1, Math.max(0, j + dj));
              const k = jj * nx + ii;
              this.dist[k] = 0;
              if (this.hpos[k] === -1) this.push(k);
              else if (this.hpos[k] >= 0) this.up(this.hpos[k]);
            }
        }
        this.phase = 3;
      } else if (this.phase === 3) {
        // Dijkstra, a batch of pops per check of the clock
        for (let b = 0; b < 256; b++) {
          if (this.hn === 0) {
            this.phase = 4;
            break;
          }
          const k = this.pop();
          this.done++;
          const i = k % nx, j = (k - i) / nx;
          const dk = this.dist[k];
          for (let d = 0; d < 8; d++) {
            const ii = i + NX[d], jj = j + NZ[d];
            if (ii < 0 || jj < 0 || ii >= nx || jj >= nz) continue;
            const kk = jj * nx + ii;
            const nd = dk + STEP[d] * 0.5 * (this.cost[k] + this.cost[kk]);
            if (nd < this.dist[kk]) {
              this.dist[kk] = nd;
              if (this.hpos[kk] < 0) this.push(kk);
              else this.up(this.hpos[kk]);
            }
          }
        }
        this.progress = 0.45 + 0.5 * Math.min(1, this.done / (nx * nz));
      } else if (this.phase === 4) {
        const dist = this.dist;
        for (let j = 0; j < nz; j++)
          for (let i = 0; i < nx; i++) {
            const k = j * nx + i;
            const dk = dist[k];
            if (!Number.isFinite(dk)) continue;
            if (dk === 0) {
              this.dir[k] = 8;
              continue;
            }
            let best = dk, bd = 255;
            for (let d = 0; d < 8; d++) {
              const ii = i + NX[d], jj = j + NZ[d];
              if (ii < 0 || jj < 0 || ii >= nx || jj >= nz) continue;
              const v = dist[jj * nx + ii];
              if (v < best) {
                best = v;
                bd = d;
              }
            }
            this.dir[k] = bd;
          }
        this.heap = new Int32Array(0);
        this.hpos = new Int32Array(0);
        this.ready = true;
        this.progress = 1;
        return true;
      }
    }
    return false;
  }

  /** Buildings, streets and the threat's reach into the cost grid (LOCAL → root at build time). */
  private rasterize(): void {
    const S = this.spec, c = this.cell, nx = this.nx, nz = this.nz;
    const rx = S.rootX, rz = S.rootZ;
    const gx0 = this.ox, gz0 = this.oz, gx1 = this.ox + nx * c, gz1 = this.oz + nz * c;
    // streets: cheaper
    for (const g of S.roads) {
      for (const e of g.edges) {
        const pts = e.points;
        const half = e.width * 0.5 + (e.sidewalk || 0);
        for (let p = 0; p + 1 < pts.length; p++) {
          const ax = pts[p].x - rx, az = pts[p].z - rz, bx = pts[p + 1].x - rx, bz = pts[p + 1].z - rz;
          if (Math.max(ax, bx) + half < gx0 || Math.min(ax, bx) - half > gx1 || Math.max(az, bz) + half < gz0 || Math.min(az, bz) - half > gz1) continue;
          const L = Math.sqrt((bx - ax) * (bx - ax) + (bz - az) * (bz - az));
          const n = Math.max(1, Math.ceil(L / (c * 0.5)));
          for (let s = 0; s <= n; s++) {
            const x = ax + ((bx - ax) * s) / n, z = az + ((bz - az) * s) / n;
            const i0 = Math.floor((x - half - this.ox) / c), i1 = Math.floor((x + half - this.ox) / c);
            const j0 = Math.floor((z - half - this.oz) / c), j1 = Math.floor((z + half - this.oz) / c);
            if (i1 < 0 || j1 < 0 || i0 >= nx || j0 >= nz) continue;
            for (let j = Math.max(0, j0); j <= Math.min(nz - 1, j1); j++)
              for (let i = Math.max(0, i0); i <= Math.min(nx - 1, i1); i++) {
                const k = j * nx + i;
                if (this.cost[k] < 2) this.cost[k] = 0.7;
              }
          }
        }
      }
    }
    // buildings: blocked-ish (people inside still find a way out)
    for (const b of S.lots) {
      const x = b.x - rx, z = b.z - rz;
      const cs = Math.cos(b.yaw), sn = Math.sin(b.yaw);
      const ext = 0.5 * (Math.abs(b.w * cs) + Math.abs(b.d * sn)), extz = 0.5 * (Math.abs(b.w * sn) + Math.abs(b.d * cs));
      const i0 = Math.floor((x - ext - this.ox) / c), i1 = Math.floor((x + ext - this.ox) / c);
      const j0 = Math.floor((z - extz - this.oz) / c), j1 = Math.floor((z + extz - this.oz) / c);
      if (i1 < 0 || j1 < 0 || i0 >= nx || j0 >= nz) continue;
      for (let j = Math.max(0, j0); j <= Math.min(nz - 1, j1); j++)
        for (let i = Math.max(0, i0); i <= Math.min(nx - 1, i1); i++) {
          const px = this.ox + (i + 0.5) * c - x, pz = this.oz + (j + 0.5) * c - z;
          // into the lot frame (yaw about Y: local X = (cos, -sin))
          const lx = px * cs - pz * sn, lz = px * sn + pz * cs;
          if (Math.abs(lx) <= b.w * 0.5 && Math.abs(lz) <= b.d * 0.5) this.cost[j * nx + i] = 40;
        }
    }
    // the threat: a penalty growing toward it
    const t = S.threat;
    if (t) {
      const R = t.r * 1.4;
      for (let j = 0; j < nz; j++)
        for (let i = 0; i < nx; i++) {
          const px = this.ox + (i + 0.5) * c - t.x, pz = this.oz + (j + 0.5) * c - t.z;
          const d = Math.sqrt(px * px + pz * pz);
          if (d < R) {
            const k = 1 - d / R;
            this.cost[j * nx + i] += 30 * k * k;
          }
        }
    }
  }

  /**
   * Direction at a root-space point into out (unit, x/z). Returns 0 = steer, 1 = at an exit, 2 = outside / none.
   */
  sample(x: number, z: number, out: { x: number; z: number }): number {
    if (!this.ready) return 2;
    const i = Math.floor((x - this.ox) / this.cell), j = Math.floor((z - this.oz) / this.cell);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.nz) return 2;
    const d = this.dir[j * this.nx + i];
    if (d === 8) return 1;
    if (d > 7) return 2;
    out.x = DX[d];
    out.z = DZ[d];
    return 0;
  }

  heightAt(x: number, z: number, fallback: number): number {
    const i = Math.floor((x - this.ox) / this.cell), j = Math.floor((z - this.oz) / this.cell);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.nz) return fallback;
    return this.height[j * this.nx + i];
  }

  /** Is this root-space point on a building cell? */
  blocked(x: number, z: number): boolean {
    const i = Math.floor((x - this.ox) / this.cell), j = Math.floor((z - this.oz) / this.cell);
    if (i < 0 || j < 0 || i >= this.nx || j >= this.nz) return false;
    return this.cost[j * this.nx + i] >= 39;
  }

  // ─── indexed binary heap on dist ───
  private push(k: number): void {
    const n = this.hn++;
    this.heap[n] = k;
    this.hpos[k] = n;
    this.up(n);
  }

  private pop(): number {
    const h = this.heap;
    const top = h[0];
    this.hpos[top] = -2;
    const last = h[--this.hn];
    if (this.hn > 0) {
      h[0] = last;
      this.hpos[last] = 0;
      this.down(0);
    }
    return top;
  }

  private up(n: number): void {
    const h = this.heap, d = this.dist, p = this.hpos;
    const k = h[n];
    const v = d[k];
    while (n > 0) {
      const par = (n - 1) >> 1;
      const pk = h[par];
      if (d[pk] <= v) break;
      h[n] = pk;
      p[pk] = n;
      n = par;
    }
    h[n] = k;
    p[k] = n;
  }

  private down(n: number): void {
    const h = this.heap, d = this.dist, p = this.hpos, N = this.hn;
    const k = h[n];
    const v = d[k];
    for (;;) {
      const l = 2 * n + 1;
      if (l >= N) break;
      const r = l + 1;
      const c = r < N && d[h[r]] < d[h[l]] ? r : l;
      if (d[h[c]] >= v) break;
      h[n] = h[c];
      p[h[c]] = n;
      n = c;
    }
    h[n] = k;
    p[k] = n;
  }
}
