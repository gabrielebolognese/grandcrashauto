import type { LineDef } from './lines';
import type { RailLine } from './types';

/**
 * R03 · Survey of a rail line R03 builds itself (until R01 streams real ones as `ctx.rails`): the def's plan curve
 * resampled every `spacing` m of arc, the ground (or a lake surface + 1.2 m) under each point, then the profile:
 * max-filter → mean + lift (the line never dips below the terrain: embankments, no cuttings), raise-only grade clamp;
 * fill > bridgeFill = `line.bridges` (viaducts). Phase 1 samples the ground at both feet of the embankment slopes.
 * Closed lines wrap their windows, open ones clamp. Built in slices (ground samples cost).
 */

type Height = (ax: number, az: number) => number;
type Water = (ax: number, az: number) => number | null;

export class DemoLineBuilder {
  private xs: number[] = [];
  private zs: number[] = [];
  private g: Float64Array | null = null;
  private k = 0;
  done = false;
  line: RailLine | null = null;

  constructor(readonly def: LineDef, private height: Height, private water: Water) {
    const { px, pz } = def.plan();
    const N = px.length;
    const closed = def.closed;
    const segs = closed ? N : N - 1;
    let L = 0;
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % N;
      L += Math.sqrt((px[j] - px[i]) ** 2 + (pz[j] - pz[i]) ** 2);
    }
    const M = closed ? Math.round(L / def.spacing) : Math.max(2, Math.round(L / def.spacing) + 1);
    const step = closed ? L / M : L / (M - 1);
    let acc = 0, i = 0;
    for (let m = 0; m < M; m++) {
      const want = m * step;
      // walk the fine polyline to arc length `want`
      let placed = false;
      while (i < segs) {
        const j = (i + 1) % N;
        const seg = Math.sqrt((px[j] - px[i]) ** 2 + (pz[j] - pz[i]) ** 2);
        if (acc + seg >= want - 1e-6) {
          const f = seg > 0 ? Math.min(1, (want - acc) / seg) : 0;
          this.xs.push(px[i] + (px[j] - px[i]) * f);
          this.zs.push(pz[i] + (pz[j] - pz[i]) * f);
          placed = true;
          break;
        }
        acc += seg;
        i++;
      }
      if (!placed) {
        this.xs.push(px[closed ? 0 : N - 1]);
        this.zs.push(pz[closed ? 0 : N - 1]);
      }
    }
  }

  /** Neighbour index: wrapped (closed) or clamped (open). */
  private at(i: number): number {
    const n = this.xs.length;
    if (this.def.closed) return ((i % n) + n) % n;
    return i < 0 ? 0 : i > n - 1 ? n - 1 : i;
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
      const a = this.at(i - 1), b = this.at(i + 1);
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
    const D = this.def;
    const n = this.xs.length;
    const g = this.g!;
    const W = D.maxW, Wm = D.meanW;
    const mx = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let m = -Infinity;
      for (let d = -W; d <= W; d++) {
        const v = g[this.at(i + d)];
        if (v > m) m = v;
      }
      mx[i] = m;
    }
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let d = -Wm; d <= Wm; d++) s += mx[this.at(i + d)];
      y[i] = s / (2 * Wm + 1) + D.lift;
    }
    // grade limit: raise-only passes (twice on a loop, so the wrap settles)
    const dmax = D.grade * D.spacing;
    for (let pass = 0; pass < (D.closed ? 2 : 1); pass++) {
      for (let i = D.closed ? 0 : 1; i < n; i++) {
        const p = y[this.at(i - 1)] - dmax;
        if (y[i] < p) y[i] = p;
      }
      for (let i = D.closed ? n - 1 : n - 2; i >= 0; i--) {
        const p = y[this.at(i + 1)] - dmax;
        if (y[i] < p) y[i] = p;
      }
    }
    const pts = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      pts[i * 3] = this.xs[i];
      pts[i * 3 + 1] = y[i];
      pts[i * 3 + 2] = this.zs[i];
    }
    // bridges: runs higher than bridgeFill above the ground (≥ 3 points; never the first / last 2 of an open line)
    const bridges: [number, number][] = [];
    let start = -1;
    for (let i = 0; i <= n; i++) {
      const high = i < n && y[i] - g[i] > D.bridgeFill && (D.closed || (i > 1 && i < n - 2));
      if (high && start < 0) start = i;
      if (!high && start >= 0) {
        if (i - start >= 3) bridges.push([start * D.spacing, (i - 1) * D.spacing]);
        start = -1;
      }
    }
    this.line = {
      id: D.id, name: D.name, points: pts, length: (D.closed ? n : n - 1) * D.spacing, closed: D.closed,
      bridges, tunnels: [], crossings: [], speedKmh: D.speedKmh, style: D.style,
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
