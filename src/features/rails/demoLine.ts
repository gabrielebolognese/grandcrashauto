import type { RailLine } from './types';

/**
 * R03 · Fallback rail line (until R01 streams real ones as `ctx.rails`): the **Lakeside Loop**, a ~9.1 km closed loop
 * through the farmland north-east of the city. ABSOLUTE centre (2600, −2600), radius 1.4 km with a seeded wobble (two
 * harmonics) and two bulges whose flanks make the tight (~290 m) curves where a fast train leaves the rails.
 * Height: the ground (or a lake surface + 1.2 m) max-filtered then averaged over ±100 m (so the line never dips below
 * the terrain: embankments, no cuttings), + 0.6 m, then clamped to a 2 % grade. Built in slices (ground samples cost).
 */

export const LOOP = {
  id: 'lakeside',
  name: 'Lakeside Loop',
  cx: 2600,
  cz: -2600,
  r: 1400,
  spacing: 10,
};

type Height = (ax: number, az: number) => number;
type Water = (ax: number, az: number) => number | null;

export class DemoLineBuilder {
  private xs: number[] = [];
  private zs: number[] = [];
  private g: Float64Array | null = null;
  private k = 0;
  done = false;
  line: RailLine | null = null;

  constructor(private height: Height, private water: Water) {
    // 1 · the plan curve, finely sampled, then resampled every LOOP.spacing metres of arc
    const N = 8192;
    const px = new Float64Array(N), pz = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const t = (i / N) * Math.PI * 2;
      let r = LOOP.r + 110 * Math.sin(3 * t + 0.7) + 50 * Math.sin(5 * t + 2.1);
      for (const tb of [0.9, 3.6]) {
        const d = Math.atan2(Math.sin(t - tb), Math.cos(t - tb));
        r += 120 * Math.exp(-((d / 0.2) * (d / 0.2)));
      }
      px[i] = LOOP.cx + r * Math.cos(t);
      pz[i] = LOOP.cz + r * Math.sin(t);
    }
    let L = 0;
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      L += Math.sqrt((px[j] - px[i]) ** 2 + (pz[j] - pz[i]) ** 2);
    }
    const M = Math.round(L / LOOP.spacing);
    const step = L / M;
    let acc = 0, i = 0;
    for (let m = 0; m < M; m++) {
      const want = m * step;
      // walk the fine polyline to arc length `want`
      while (i < N) {
        const j = (i + 1) % N;
        const seg = Math.sqrt((px[j] - px[i]) ** 2 + (pz[j] - pz[i]) ** 2);
        if (acc + seg >= want) {
          const f = seg > 0 ? (want - acc) / seg : 0;
          this.xs.push(px[i] + (px[j] - px[i]) * f);
          this.zs.push(pz[i] + (pz[j] - pz[i]) * f);
          break;
        }
        acc += seg;
        i++;
      }
    }
  }

  /** Sample up to `budget` ground heights; true when the line is ready (`line` + `earth` set). */
  step(budget = 160): boolean {
    if (this.done) return true;
    const n = this.xs.length;
    if (!this.g) this.g = new Float64Array(n);
    const g = this.g;
    if (this.phase === 0) {
      const end = Math.min(n, this.k + budget);
      for (; this.k < end; this.k++) g[this.k] = this.groundAt(this.xs[this.k], this.zs[this.k]);
      if (this.k < n) return false;
      this.profile();
      this.phase = 1;
      this.k = 0;
      return false;
    }
    // phase 1: the ground at both feet of the embankment slopes (1.6 : 1 from a 6.2 m crown)
    const e = this.earth!;
    const y = this.y!;
    const end = Math.min(n, this.k + (budget >> 1));
    for (; this.k < end; this.k++) {
      const i = this.k;
      const a = (i - 1 + n) % n, b = (i + 1) % n;
      let tx = this.xs[b] - this.xs[a], tz = this.zs[b] - this.zs[a];
      const l = Math.sqrt(tx * tx + tz * tz) || 1;
      tx /= l;
      tz /= l;
      const lx = tz, lz = -tx; // left = up × tangent
      const fill = Math.max(0, y[i] - EARTH_TOP - g[i]);
      const reach = Math.min(40, EARTH_HALF + 1.6 * fill + 0.8);
      e.reach[i] = reach;
      e.sideL[i] = this.groundAt(this.xs[i] + lx * reach, this.zs[i] + lz * reach);
      e.sideR[i] = this.groundAt(this.xs[i] - lx * reach, this.zs[i] - lz * reach);
    }
    if (this.k < n) return false;
    this.done = true;
    this.xs.length = 0;
    this.zs.length = 0;
    return true;
  }

  private phase = 0;
  private y: Float64Array | null = null;

  private groundAt(x: number, z: number): number {
    let h = this.height(x, z);
    if (!Number.isFinite(h)) h = 0;
    const w = this.water(x, z);
    if (w !== null && Number.isFinite(w) && w + 1.2 > h) h = w + 1.2;
    return h;
  }

  private profile(): void {
    const n = this.xs.length;
    const g = this.g!;
    const W = 10; // ±100 m
    const mx = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let m = -Infinity;
      for (let d = -W; d <= W; d++) {
        const v = g[(i + d + n) % n];
        if (v > m) m = v;
      }
      mx[i] = m;
    }
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let d = -W; d <= W; d++) s += mx[(i + d + n) % n];
      y[i] = s / (2 * W + 1) + 0.6;
    }
    // ≤ 2 % grade: raise-only passes around the loop (twice, so the wrap settles)
    const dmax = 0.02 * LOOP.spacing;
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < n; i++) {
        const p = y[(i - 1 + n) % n] - dmax;
        if (y[i] < p) y[i] = p;
      }
      for (let i = n - 1; i >= 0; i--) {
        const p = y[(i + 1) % n] - dmax;
        if (y[i] < p) y[i] = p;
      }
    }
    const pts = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      pts[i * 3] = this.xs[i];
      pts[i * 3 + 1] = y[i];
      pts[i * 3 + 2] = this.zs[i];
    }
    // bridges: runs higher than 7 m above the ground
    const bridges: [number, number][] = [];
    let start = -1;
    for (let i = 0; i <= n; i++) {
      const high = i < n && y[i] - g[i] > 7;
      if (high && start < 0) start = i;
      if (!high && start >= 0) {
        bridges.push([start * LOOP.spacing, i * LOOP.spacing]);
        start = -1;
      }
    }
    this.line = {
      id: LOOP.id, name: LOOP.name, points: pts, length: n * LOOP.spacing, closed: true,
      bridges, tunnels: [], crossings: [],
    };
    this.y = y;
    this.earth = { ground: g, reach: new Float64Array(n), sideL: new Float64Array(n), sideR: new Float64Array(n) };
  }

  /** Earthworks data (after the survey): ground under each point, slope reach and the ground at both feet. */
  earth: Earthworks | null = null;
}

/** Embankment crown: EARTH_TOP m below the rail tops, EARTH_HALF m half-width (the ballast sits on it). */
export const EARTH_TOP = 0.82;
export const EARTH_HALF = 3.1;

export interface Earthworks {
  ground: Float64Array;
  reach: Float64Array;
  sideL: Float64Array;
  sideR: Float64Array;
}
