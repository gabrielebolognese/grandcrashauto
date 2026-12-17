import { CONFIG } from '../../config';

/**
 * T7-N01 · fire control: a flat-earth range table with quadratic drag (a = g − k |v| v) per muzzle speed, inverted for
 * the LOW arc, then refined twice against the real height difference. The shells (Shells.ts) integrate the same model
 * at 60 Hz, so a laid gun lands where the table says (± the dispersion it adds on purpose).
 */

const STEP = 0.25; // deg
const N = Math.round(45 / STEP) + 1;
const DT = 1 / 30;
const DEG = Math.PI / 180;

export interface Solution {
  /** elevation (rad) above the horizon */
  elev: number;
  /** time of flight (s) */
  tof: number;
  /** metres of range per radian of elevation here (dispersion → elevation jitter) */
  dRdE: number;
}

class Table {
  readonly range = new Float32Array(N);
  readonly tof = new Float32Array(N);
  /** index of the longest range (the low-arc branch is 0 … best) */
  best = 0;
  constructor(readonly v: number, readonly k: number) {
    const g = -CONFIG.physics.gravity || 9.81;
    for (let i = 0; i < N; i++) {
      const e = i * STEP * DEG;
      let x = 0;
      let y = 0;
      let vx = v * Math.cos(e);
      let vy = v * Math.sin(e);
      let t = 0;
      // to the moment it falls back through y = 0 (i = 0: a flat shot falls from the first step)
      while (t < 400) {
        const s = Math.sqrt(vx * vx + vy * vy);
        vx -= k * s * vx * DT;
        vy -= (Math.abs(g) + k * s * vy) * DT;
        const py = y;
        x += vx * DT;
        y += vy * DT;
        t += DT;
        if (y < 0 && py >= 0 && t > DT * 1.5) {
          const f = py / (py - y);
          x -= vx * DT * (1 - f);
          t -= DT * (1 - f);
          break;
        }
        if (y < 0 && i === 0) break;
      }
      this.range[i] = x;
      this.tof[i] = t;
      if (x > this.range[this.best]) this.best = i;
    }
  }

  get maxRange(): number {
    return this.range[this.best];
  }

  /** Low-arc elevation (deg) for a horizontal range on the y = 0 plane; NaN = out of range. */
  elevFor(r: number): number {
    if (r > this.range[this.best]) return NaN;
    let lo = 0;
    let hi = this.best;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (this.range[m] < r) lo = m;
      else hi = m;
    }
    const r0 = this.range[lo];
    const r1 = this.range[hi];
    const f = r1 > r0 ? (r - r0) / (r1 - r0) : 0;
    return (lo + Math.max(0, Math.min(1, f))) * STEP;
  }

  tofFor(eDeg: number): number {
    const i = Math.max(0, Math.min(N - 2, Math.floor(eDeg / STEP)));
    const f = eDeg / STEP - i;
    return this.tof[i] + (this.tof[i + 1] - this.tof[i]) * f;
  }

  slope(eDeg: number): number {
    const i = Math.max(0, Math.min(this.best - 1, Math.floor(eDeg / STEP)));
    return (this.range[i + 1] - this.range[i]) / (STEP * DEG);
  }
}

const tables = new Map<string, Table>();

function table(v: number, k: number): Table {
  const key = `${v.toFixed(1)}|${k.toExponential(3)}`;
  let t = tables.get(key);
  if (!t) {
    t = new Table(v, k);
    tables.set(key, t);
    if (tables.size > 16) tables.delete(tables.keys().next().value as string);
  }
  return t;
}

export function maxRange(v: number, k: number): number {
  return table(v, k).maxRange;
}

/** Where a shell fired at elevation e (rad) crosses height dy on its way down: horizontal distance (m) + time. */
function flyTo(v: number, k: number, e: number, dy: number, out: { x: number; t: number }): boolean {
  const g = Math.abs(CONFIG.physics.gravity || 9.81);
  let x = 0;
  let y = 0;
  let vx = v * Math.cos(e);
  let vy = v * Math.sin(e);
  let t = 0;
  while (t < 400) {
    const s = Math.sqrt(vx * vx + vy * vy);
    vx -= k * s * vx * DT;
    vy -= (g + k * s * vy) * DT;
    const py = y;
    x += vx * DT;
    y += vy * DT;
    t += DT;
    if (vy < 0 && y < dy && py >= dy) {
      const f = (py - dy) / (py - y);
      out.x = x - vx * DT * (1 - f);
      out.t = t - DT * (1 - f);
      return true;
    }
    if (vy < 0 && y < dy) {
      // started below dy and never rose above it
      out.x = x;
      out.t = t;
      return false;
    }
  }
  return false;
}

const FT = { x: 0, t: 0 };

/**
 * Low-arc solution for a target `dist` m away (horizontal) and `dy` m above the muzzle (negative = below).
 * null = beyond the gun's reach (table max or `cap`).
 */
export function solve(v: number, k: number, dist: number, dy: number, cap: number, out: Solution): Solution | null {
  const T = table(v, k);
  if (dist > Math.min(cap, T.maxRange) || !(dist > 1)) return null;
  // first guess from the flat table (a target below the muzzle is "further" on the y = 0 plane)
  let e = T.elevFor(Math.min(T.maxRange, dist)) * DEG;
  if (!Number.isFinite(e)) return null;
  let t = T.tofFor(e / DEG);
  // two secant refinements against the real height difference
  let e0 = e;
  let r0 = flyTo(v, k, e, dy, FT) ? FT.x : 0;
  t = FT.t;
  let e1 = e + 0.2 * DEG;
  for (let it = 0; it < 3 && Math.abs(r0 - dist) > Math.max(2, dist * 0.0004); it++) {
    const r1 = flyTo(v, k, e1, dy, FT) ? FT.x : 0;
    const t1 = FT.t;
    const den = r1 - r0;
    if (Math.abs(den) < 1e-3) break;
    const en = e1 + ((dist - r1) * (e1 - e0)) / den;
    e0 = e1;
    r0 = r1;
    t = t1;
    e1 = Math.max(-5 * DEG, Math.min(T.best * STEP * DEG, en));
    e = e1;
  }
  if (flyTo(v, k, e, dy, FT)) t = FT.t;
  out.elev = e;
  out.tof = t;
  out.dRdE = Math.max(50, T.slope(Math.max(0, e / DEG)));
  return out;
}
