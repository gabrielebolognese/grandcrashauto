/**
 * T6-N08 · The bored line: an ABSOLUTE 3D polyline in a ring buffer (Float64, 1 node per lining ring = 1.5 m of 3D
 * arc length). Node i sits at s = i · step, so sampling is O(1). Before the first node (the start portal) and past the
 * last one the line extrapolates straight along the end node's direction (the gantry train hangs behind the start).
 */

export interface PathSample {
  /** ABSOLUTE position. */
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

export const newSample = (): PathSample => ({ x: 0, y: 0, z: 0, yaw: 0, pitch: 0 });

export class MolePath {
  readonly cap: number;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly z: Float64Array;
  readonly yaw: Float64Array;
  readonly pitch: Float64Array;
  /** Ground height (ABSOLUTE) over the node when it was bored. */
  readonly g: Float64Array;
  /** Oldest node kept / next node to write (absolute indices, they grow forever). */
  first = 0;
  n = 0;

  constructor(cap: number, readonly step: number) {
    this.cap = cap;
    this.x = new Float64Array(cap);
    this.y = new Float64Array(cap);
    this.z = new Float64Array(cap);
    this.yaw = new Float64Array(cap);
    this.pitch = new Float64Array(cap);
    this.g = new Float64Array(cap);
  }

  get count(): number {
    return this.n - this.first;
  }

  slot(i: number): number {
    return i % this.cap;
  }

  has(i: number): boolean {
    return i >= this.first && i < this.n;
  }

  /** Start a fresh line whose node `i0` sits at the given pose. */
  reset(i0: number): void {
    this.first = this.n = Math.max(0, i0);
  }

  /** Append node n. Returns the node index pushed out of the ring (-1 = none). */
  push(x: number, y: number, z: number, yaw: number, pitch: number, g: number): number {
    let dropped = -1;
    if (this.n - this.first >= this.cap) {
      dropped = this.first;
      this.first++;
    }
    const k = this.n % this.cap;
    this.x[k] = x;
    this.y[k] = y;
    this.z[k] = z;
    this.yaw[k] = yaw;
    this.pitch[k] = pitch;
    this.g[k] = g;
    this.n++;
    return dropped;
  }

  /** Pose at arc length s (ABSOLUTE); extrapolates straight beyond the ends. False = empty line. */
  sample(s: number, out: PathSample): boolean {
    if (this.n <= this.first) return false;
    const f = s / this.step;
    let i = Math.floor(f);
    if (i < this.first) return this.extrapolate(this.first, s - this.first * this.step, out);
    if (i >= this.n - 1) return this.extrapolate(this.n - 1, s - (this.n - 1) * this.step, out);
    const t = f - i;
    const a = i % this.cap, b = (i + 1) % this.cap;
    out.x = this.x[a] + (this.x[b] - this.x[a]) * t;
    out.y = this.y[a] + (this.y[b] - this.y[a]) * t;
    out.z = this.z[a] + (this.z[b] - this.z[a]) * t;
    let dy = this.yaw[b] - this.yaw[a];
    if (dy > Math.PI) dy -= Math.PI * 2;
    else if (dy < -Math.PI) dy += Math.PI * 2;
    out.yaw = this.yaw[a] + dy * t;
    out.pitch = this.pitch[a] + (this.pitch[b] - this.pitch[a]) * t;
    return true;
  }

  private extrapolate(i: number, ds: number, out: PathSample): boolean {
    const k = i % this.cap;
    const yaw = this.yaw[k], p = this.pitch[k];
    const c = Math.cos(p);
    out.x = this.x[k] + Math.sin(yaw) * c * ds;
    out.y = this.y[k] + Math.sin(p) * ds;
    out.z = this.z[k] + Math.cos(yaw) * c * ds;
    out.yaw = yaw;
    out.pitch = p;
    return true;
  }

  /** Nearest node to an ABSOLUTE point among every `stride`-th node (coarse; -1 = empty). */
  nearest(ax: number, az: number, stride = 4): number {
    let best = -1, bd = Infinity;
    for (let i = this.first; i < this.n; i += stride) {
      const k = i % this.cap;
      const dx = this.x[k] - ax, dz = this.z[k] - az;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best;
  }
}
