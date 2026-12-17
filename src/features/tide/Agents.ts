/**
 * T8-N07 · the people of the tide: SoA agents (LOCAL x / y / z, velocity, state, seed) that ARE the fluid's particles:
 * each sim step they are splatted onto the grid (density), then pushed by the density gradient (pressure: the tide
 * spreads, piles against walls), pulled by the goal field at their run speed, blocked by building cells, lifted onto
 * the pile (y = floor + pile height × their layer fraction), and they climb facades, ride roofs, swim, fly and lie.
 */

/** CPU state. */
export const ST = { none: 0, run: 1, climb: 2, roof: 3, fly: 4, fallen: 5, cheer: 6, gone: 7 } as const;
/** GPU pose (iB.w). */
export const MODE = { hidden: 0, run: 1, push: 2, climb: 3, surf: 4, swim: 5, fallen: 6, fly: 7, cheer: 8 } as const;

export class Agents {
  readonly cap: number;
  /** High-water mark: loops run 0..top. */
  top = 0;
  live = 0;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly z: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly vz: Float32Array;
  readonly yaw: Float32Array;
  /** 0..1 seeds: look / speed / layer fraction. */
  readonly seed: Float32Array;
  readonly frac: Float32Array;
  readonly speed: Float32Array;
  /** State timer (s) and the climb lot (grid lot index, -1). */
  readonly tm: Float32Array;
  readonly lot: Int32Array;
  readonly st: Uint8Array;
  /** Pose drawn now (re-anchor when it changes). */
  readonly mode: Uint8Array;
  /** T8-N07-b: soot 0..1 (blasts; fades ~1.5 %/s, drawn charcoal, passed to C03 bodies and C01 handles). */
  readonly soot: Float32Array;
  /** Fade-out end (sim clock, 0 = none). */
  readonly end: Float32Array;
  /** Per-cell linked list (Grid.head). */
  readonly next: Int32Array;
  /** Re-anchor now (pose / course changed). */
  readonly urgent: Uint8Array;
  private free: Int32Array;
  private nFree: number;

  constructor(cap: number) {
    this.cap = cap;
    this.x = new Float32Array(cap);
    this.y = new Float32Array(cap);
    this.z = new Float32Array(cap);
    this.vx = new Float32Array(cap);
    this.vy = new Float32Array(cap);
    this.vz = new Float32Array(cap);
    this.yaw = new Float32Array(cap);
    this.seed = new Float32Array(cap);
    this.frac = new Float32Array(cap);
    this.speed = new Float32Array(cap);
    this.tm = new Float32Array(cap);
    this.lot = new Int32Array(cap).fill(-1);
    this.st = new Uint8Array(cap);
    this.mode = new Uint8Array(cap);
    this.end = new Float32Array(cap);
    this.soot = new Float32Array(cap);
    this.next = new Int32Array(cap).fill(-1);
    this.urgent = new Uint8Array(cap);
    this.free = new Int32Array(cap);
    for (let i = 0; i < cap; i++) this.free[i] = cap - 1 - i;
    this.nFree = cap;
  }

  get room(): number {
    return this.nFree;
  }

  /** A new person (or -1 when full). */
  spawn(x: number, y: number, z: number, vx: number, vz: number, seed: number, runMin: number, runMax: number): number {
    if (this.nFree === 0) return -1;
    const i = this.free[--this.nFree];
    this.x[i] = x;
    this.y[i] = y;
    this.z[i] = z;
    this.vx[i] = vx;
    this.vy[i] = 0;
    this.vz[i] = vz;
    this.yaw[i] = Math.atan2(vx, vz);
    this.seed[i] = seed;
    // layer fraction (0 = the bottom of the pile, 1 = its surface): skewed up so the surface reads full
    const f = fract(seed * 7.31 + 0.137);
    this.frac[i] = Math.sqrt(f);
    this.speed[i] = runMin + fract(seed * 3.77 + 0.5) * (runMax - runMin);
    this.tm[i] = 0;
    this.lot[i] = -1;
    this.st[i] = ST.run;
    this.mode[i] = MODE.run;
    this.end[i] = 0;
    this.soot[i] = 0;
    this.urgent[i] = 1;
    this.live++;
    if (i + 1 > this.top) this.top = i + 1;
    return i;
  }

  /** Remove at once (ragdolled, vaporised, faded). */
  kill(i: number): void {
    if (this.st[i] === ST.none) return;
    this.st[i] = ST.none;
    this.mode[i] = MODE.hidden;
    this.lot[i] = -1;
    this.urgent[i] = 1;
    this.free[this.nFree++] = i;
    this.live--;
  }

  /** Shrink the high-water mark past freed tail slots. */
  trim(): void {
    let t = this.top;
    while (t > 0 && this.st[t - 1] === ST.none) t--;
    this.top = t;
  }

  clear(): void {
    this.st.fill(0);
    this.mode.fill(0);
    this.lot.fill(-1);
    for (let i = 0; i < this.cap; i++) this.free[i] = this.cap - 1 - i;
    this.nFree = this.cap;
    this.live = 0;
    this.top = 0;
  }

  shift(dx: number, dz: number): void {
    const n = this.top;
    for (let i = 0; i < n; i++) {
      this.x[i] -= dx;
      this.z[i] -= dz;
    }
  }
}

export function fract(v: number): number {
  return v - Math.floor(v);
}

/** Cheap per-person hash → 0..1. */
export function hash1(i: number, salt: number): number {
  const s = Math.sin(i * 12.9898 + salt * 78.233) * 43758.5453;
  return s - Math.floor(s);
}
