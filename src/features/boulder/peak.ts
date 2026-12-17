import { BOULDER } from './config';

/** ABSOLUTE ground height (m) at (ax, az). */
export type HeightFn = (ax: number, az: number) => number;

export interface PeakResult {
  ax: number;
  az: number;
  /** Ground height at the peak. */
  h: number;
  /** Height lost along the downhill run (m) and the run length (m). */
  drop: number;
  run: number;
}

/**
 * Y03 · peak finder (pure maths over a height function, ABSOLUTE coords), time-sliced: `step(ms)` until it returns
 * the result. 1 · a coarse grid within `searchR` keeps the highest `candidates` points (≥ 2 steps apart); 2 · each is
 * hill-climbed (8 directions, step 120 → 8 m); 3 · each peak's steepest-descent run (`descend`, 20 m steps, 2 km) gives
 * its drop; the best = drop (≥ minDrop preferred, a run ≥ minRun preferred) minus a little for distance.
 */
export class PeakSearch {
  private phase = 0;
  private gi = -1;
  private gn = 0;
  private cand: number[] = []; // x, z, h
  private peaks: number[] = []; // x, z, h
  private ci = 0;
  private best: PeakResult | null = null;
  private bestScore = -Infinity;
  private path: number[] = [];
  done = false;

  constructor(
    private H: HeightFn,
    readonly cx: number,
    readonly cz: number,
    private wet: (ax: number, az: number) => boolean,
  ) {
    const n = Math.ceil(BOULDER.searchR / BOULDER.searchStep);
    this.gn = 2 * n + 1;
    this.gi = 0;
  }

  /** Work for ~ms; returns the result when finished (null = still working or nothing found → `done`). */
  step(ms: number): PeakResult | null {
    const t0 = performance.now();
    while (!this.done && performance.now() - t0 < ms) {
      if (this.phase === 0) this.grid();
      else if (this.phase === 1) this.climb();
      else this.score();
    }
    return this.done ? this.best : null;
  }

  private grid(): void {
    const S = BOULDER.searchStep, R = BOULDER.searchR, gn = this.gn, half = (gn - 1) / 2;
    for (let k = 0; k < 16 && this.gi < gn * gn; k++, this.gi++) {
      const i = (this.gi % gn) - half, j = Math.floor(this.gi / gn) - half;
      if (i * i + j * j > (R / S) * (R / S)) continue;
      const x = this.cx + i * S, z = this.cz + j * S;
      const h = this.H(x, z);
      if (!(h > 2)) continue;
      this.keep(x, z, h);
    }
    if (this.gi >= gn * gn) {
      this.phase = 1;
      this.ci = 0;
    }
  }

  /** Keep the top N candidates, at least 2 grid steps apart. */
  private keep(x: number, z: number, h: number): void {
    const C = this.cand, N = Math.max(1, BOULDER.candidates), sep = BOULDER.searchStep * 2.2;
    for (let i = 0; i < C.length; i += 3) {
      const dx = C[i] - x, dz = C[i + 1] - z;
      if (dx * dx + dz * dz < sep * sep) {
        if (h > C[i + 2]) {
          C[i] = x;
          C[i + 1] = z;
          C[i + 2] = h;
        }
        return;
      }
    }
    if (C.length < N * 3) {
      C.push(x, z, h);
      return;
    }
    let lo = 0;
    for (let i = 3; i < C.length; i += 3) if (C[i + 2] < C[lo + 2]) lo = i;
    if (h > C[lo + 2]) {
      C[lo] = x;
      C[lo + 1] = z;
      C[lo + 2] = h;
    }
  }

  private climb(): void {
    const C = this.cand;
    if (this.ci >= C.length) {
      this.phase = 2;
      this.ci = 0;
      if (!this.peaks.length) this.done = true;
      return;
    }
    let x = C[this.ci], z = C[this.ci + 1], h = C[this.ci + 2];
    let s = 120;
    for (let it = 0; it < 40 && s >= 8; it++) {
      let bx = x, bz = z, bh = h;
      for (let d = 0; d < 8; d++) {
        const a = (d / 8) * Math.PI * 2;
        const nx = x + Math.cos(a) * s, nz = z + Math.sin(a) * s;
        const nh = this.H(nx, nz);
        if (nh > bh) {
          bh = nh;
          bx = nx;
          bz = nz;
        }
      }
      if (bh > h) {
        x = bx;
        z = bz;
        h = bh;
      } else s *= 0.5;
    }
    this.ci += 3;
    const P = this.peaks;
    for (let i = 0; i < P.length; i += 3) {
      const dx = P[i] - x, dz = P[i + 1] - z;
      if (dx * dx + dz * dz < 150 * 150) return;
    }
    if (!this.wet(x, z)) P.push(x, z, h);
  }

  private score(): void {
    const P = this.peaks;
    if (this.ci >= P.length) {
      this.done = true;
      return;
    }
    const x = P[this.ci], z = P[this.ci + 1], h = P[this.ci + 2];
    this.ci += 3;
    const n = descend(this.H, x, z, 100, 20, this.path);
    let lo = h;
    for (let k = 0; k < n; k++) lo = Math.min(lo, this.path[k * 3 + 1]);
    const drop = h - lo;
    const run = n * 20;
    const dx = x - this.cx, dz = z - this.cz;
    const dist = Math.sqrt(dx * dx + dz * dz);
    const score = Math.min(drop, 900) + (drop >= BOULDER.minDrop ? 400 : 0) + (run >= BOULDER.minRun ? 200 : 0) - dist * 0.04;
    if (score > this.bestScore) {
      this.bestScore = score;
      this.best = { ax: x, az: z, h, drop, run };
    }
  }
}

/**
 * Steepest descent from (x, z), resumable: `run(k)` takes up to k more steps of `step` m (gradient by central
 * differences, momentum so it crosses small dips like the rolling boulder would), points x, h, z appended to `out`.
 * `done` once n steps are taken or the ground stays flat.
 */
export class Descent {
  private dx = 0;
  private dz = 0;
  private h: number;
  private flat = 0;
  private k = 0;
  done = false;

  constructor(
    private H: HeightFn,
    private x: number,
    private z: number,
    private n: number,
    private stepM: number,
    readonly out: number[],
  ) {
    out.length = 0;
    this.h = H(x, z);
  }

  run(steps: number): boolean {
    const H = this.H, step = this.stepM, out = this.out;
    for (let s = 0; s < steps && !this.done; s++) {
      if (this.k >= this.n) {
        this.done = true;
        break;
      }
      const x = this.x, z = this.z;
      const e = step * 0.5;
      const gx = (H(x + e, z) - H(x - e, z)) / (2 * e);
      const gz = (H(x, z + e) - H(x, z - e)) / (2 * e);
      const g = Math.sqrt(gx * gx + gz * gz);
      let ux = -gx / (g || 1), uz = -gz / (g || 1);
      if (this.k > 0) {
        ux = ux * 0.55 + this.dx * 0.45;
        uz = uz * 0.55 + this.dz * 0.45;
        const l = Math.sqrt(ux * ux + uz * uz) || 1;
        ux /= l;
        uz /= l;
      } else if (!(g > 1e-4)) {
        ux = 1;
        uz = 0;
      }
      this.dx = ux;
      this.dz = uz;
      this.x = x + ux * step;
      this.z = z + uz * step;
      const nh = H(this.x, this.z);
      out.push(this.x, nh, this.z);
      this.k++;
      if (g < 0.02 && nh >= this.h - 0.2) {
        if (++this.flat > 6) this.done = true;
      } else this.flat = 0;
      this.h = nh;
    }
    return this.done;
  }
}

/** One-shot descent (see Descent). Returns the point count. */
export function descend(H: HeightFn, x: number, z: number, n: number, step: number, out: number[]): number {
  const d = new Descent(H, x, z, n, step, out);
  d.run(n);
  return out.length / 3;
}
