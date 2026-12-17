import type { GameContext } from '../../game/contracts';
import { GAS } from './config';
import type { GasFx } from './Effects';

/**
 * D08 slice C · gas leaks: an n × n grid of 8 m cells (ABSOLUTE origin) around a leaking valve. Gas is released at the
 * source, diffuses and drifts with the wind at 10 Hz. Any spark in a cell ≥ `leakIgnite` (explosion, fire, bullet,
 * scrape, lightning, turbo backfire) detonates every CONNECTED cell over the threshold within 0.3 s: a fuel-air
 * explosion (one fireball per cell, ≤ 40, one combined shock + D01 damage over the volume).
 */

export interface Leak {
  id: number;
  live: boolean;
  /** ABSOLUTE grid corner (min x / min z) and centre. */
  x0: number;
  z0: number;
  cx: number;
  cz: number;
  y: number;
  n: number;
  c: Float32Array;
  tmp: Float32Array;
  src: number;
  rate: number;
  spread: number;
  t: number;
  acc: number;
  node: number;
  /** stats (refreshed at 10 Hz) */
  over: number;
  max: number;
}

export interface Detonation {
  /** ABSOLUTE cells over the threshold, BFS order from the spark (x, z pairs) + their BFS depth 0..1. */
  xs: Float64Array;
  zs: Float64Array;
  depth: Float32Array;
  count: number;
  y: number;
  node: number;
  cx: number;
  cz: number;
  extent: number;
}

let ids = 0;

export class Leaks {
  readonly list: Leak[] = [];
  private queue = new Int32Array(256);
  private seen = new Uint8Array(256);
  private dep = new Int32Array(256);
  private shimmerAcc = 0;

  constructor(private ctx: GameContext, private fx: GasFx) {}

  private side(): number {
    const g = GAS.leakGrid;
    const l = this.ctx.quality.level;
    return l === 'low' ? g.low : l === 'medium' ? g.medium : g.high;
  }

  /** New leak centred at ABSOLUTE ax/az (street level y). */
  add(ax: number, y: number, az: number, size: 'small' | 'big', node: number): Leak {
    while (this.list.length >= GAS.maxLeaks) this.list.shift();
    const n = this.side();
    const cell = GAS.leakCell;
    const L: Leak = {
      id: ++ids, live: true, x0: ax - (n * cell) / 2, z0: az - (n * cell) / 2, cx: ax, cz: az, y, n,
      c: new Float32Array(n * n), tmp: new Float32Array(n * n), src: (n >> 1) * n + (n >> 1),
      rate: size === 'big' ? GAS.leakRate.big : GAS.leakRate.small, spread: size === 'big' ? 1 : 0, t: 0, acc: 0, node, over: 0, max: 0,
    };
    this.list.push(L);
    return L;
  }

  clear(): void {
    this.list.length = 0;
  }

  /** Z08-e: the network freed node i (far away): leaks keep their cloud but no longer point at it. */
  forgetNode(i: number): void {
    for (const L of this.list) if (L.node === i) L.node = -1;
  }

  update(dt: number): void {
    const wind = this.ctx.env.wind;
    const wx = wind ? wind.x : 0, wz = wind ? wind.z : 0;
    const o = this.ctx.origin.offset;
    for (let li = this.list.length - 1; li >= 0; li--) {
      const L = this.list[li];
      if (!L.live) {
        this.list.splice(li, 1);
        continue;
      }
      L.t += dt;
      L.acc += dt;
      while (L.acc >= 0.1) {
        L.acc -= 0.1;
        this.tick(L, wx, wz);
      }
      if (L.t > 240) L.rate = 0; // the line empties after 4 min: the cloud thins out
    }
    // shimmer: a few puffs per frame over the densest cells (the nearest leak first)
    this.shimmerAcc += dt * 14;
    while (this.shimmerAcc >= 1 && this.list.length) {
      this.shimmerAcc -= 1;
      const L = this.list[(Math.random() * this.list.length) | 0];
      for (let tries = 0; tries < 4; tries++) {
        const i = (Math.random() * L.n * L.n) | 0;
        const v = L.c[i];
        if (v < 0.08) continue;
        const ix = i % L.n, iz = (i / L.n) | 0;
        const cell = GAS.leakCell;
        this.fx.shimmer(L.x0 + (ix + 0.5) * cell - o.x, L.y, L.z0 + (iz + 0.5) * cell - o.z, Math.min(1, v), cell * 0.8);
        break;
      }
    }
    if (this.shimmerAcc > 4) this.shimmerAcc = 0;
  }

  private tick(L: Leak, wx: number, wz: number): void {
    const n = L.n, c = L.c, t = L.tmp;
    // release at the source (a big leak feeds the 3 × 3 around it)
    if (L.rate > 0) {
      const add = L.rate * 0.1;
      if (L.spread) {
        const sx = L.src % n, sz = (L.src / n) | 0;
        for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
          const i = (sz + dz) * n + sx + dx;
          c[i] = Math.min(1.6, c[i] + add * (dx || dz ? 0.6 : 1));
        }
      } else c[L.src] = Math.min(1.6, c[L.src] + add);
    }
    // diffusion (open boundary: outside = 0)
    const D = GAS.diffusion;
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const i = z * n + x;
        const l = x > 0 ? c[i - 1] : 0, r = x < n - 1 ? c[i + 1] : 0;
        const u = z > 0 ? c[i - n] : 0, d = z < n - 1 ? c[i + n] : 0;
        t[i] = c[i] + D * ((l + r + u + d) * 0.25 - c[i]);
      }
    }
    // wind drift (upwind, Courant ≤ 0.5) + a slow loss
    const cell = GAS.leakCell;
    const ux = Math.max(-0.5, Math.min(0.5, (wx * 0.35 * 0.1) / cell));
    const uz = Math.max(-0.5, Math.min(0.5, (wz * 0.35 * 0.1) / cell));
    let over = 0, max = 0;
    const thr = GAS.leakIgnite;
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const i = z * n + x;
        const vx = ux >= 0 ? (x > 0 ? t[i - 1] : 0) : x < n - 1 ? t[i + 1] : 0;
        const vz = uz >= 0 ? (z > 0 ? t[i - n] : 0) : z < n - 1 ? t[i + n] : 0;
        let v = t[i] - Math.abs(ux) * (t[i] - vx) - Math.abs(uz) * (t[i] - vz);
        v *= 0.998;
        c[i] = v < 1e-4 ? 0 : v;
        if (v >= thr) over++;
        if (v > max) max = v;
      }
    }
    L.over = over;
    L.max = max;
  }

  /** The leak + cell containing ABSOLUTE ax/az over the threshold, else null. */
  find(ax: number, az: number): { leak: Leak; cell: number } | null {
    const cell = GAS.leakCell;
    for (const L of this.list) {
      const ix = Math.floor((ax - L.x0) / cell), iz = Math.floor((az - L.z0) / cell);
      if (ix < 0 || iz < 0 || ix >= L.n || iz >= L.n) continue;
      const i = iz * L.n + ix;
      if (L.c[i] >= GAS.leakIgnite) return { leak: L, cell: i };
    }
    return null;
  }

  /** BFS over the connected cells ≥ threshold from `start` → out (the leak is consumed). */
  detonate(L: Leak, start: number, out: Detonation): void {
    const n = L.n, N = n * n, thr = GAS.leakIgnite, cell = GAS.leakCell;
    if (this.queue.length < N) {
      this.queue = new Int32Array(N);
      this.seen = new Uint8Array(N);
      this.dep = new Int32Array(N);
    }
    this.seen.fill(0, 0, N);
    let head = 0, tail = 0, maxD = 0;
    this.queue[tail++] = start;
    this.seen[start] = 1;
    this.dep[start] = 0;
    while (head < tail) {
      const i = this.queue[head++];
      const x = i % n, z = (i / n) | 0;
      const d = this.dep[i] + 1;
      const nb0 = x > 0 ? i - 1 : -1, nb1 = x < n - 1 ? i + 1 : -1, nb2 = z > 0 ? i - n : -1, nb3 = z < n - 1 ? i + n : -1;
      for (let k = 0; k < 4; k++) {
        const j = k === 0 ? nb0 : k === 1 ? nb1 : k === 2 ? nb2 : nb3;
        if (j < 0 || this.seen[j] || L.c[j] < thr) continue;
        this.seen[j] = 1;
        this.dep[j] = d;
        if (d > maxD) maxD = d;
        this.queue[tail++] = j;
      }
    }
    if (out.xs.length < tail) {
      out.xs = new Float64Array(N);
      out.zs = new Float64Array(N);
      out.depth = new Float32Array(N);
    }
    let sx = 0, sz = 0, ext = 0;
    for (let k = 0; k < tail; k++) {
      const i = this.queue[k];
      const x = L.x0 + ((i % n) + 0.5) * cell, z = L.z0 + (((i / n) | 0) + 0.5) * cell;
      out.xs[k] = x;
      out.zs[k] = z;
      out.depth[k] = maxD ? this.dep[i] / maxD : 0;
      sx += x;
      sz += z;
    }
    out.count = tail;
    out.cx = tail ? sx / tail : L.cx;
    out.cz = tail ? sz / tail : L.cz;
    for (let k = 0; k < tail; k++) ext = Math.max(ext, Math.abs(out.xs[k] - out.cx), Math.abs(out.zs[k] - out.cz));
    out.extent = ext + cell / 2;
    out.y = L.y;
    out.node = L.node;
    L.live = false;
    L.c.fill(0);
  }
}
