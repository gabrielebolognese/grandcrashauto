/**
 * T6-N04 · The laid line: an ABSOLUTE polyline in a ring buffer (Float64, 8 000 nodes = 16 km at 2 m). Node i sits at
 * arc length s = i · step (horizontal metres: grades ≤ 5 % make the 3D error < 0.2 %), so sampling is O(1): no
 * search, no cursor. Node indices grow forever; the ring keeps [first, n). Flags per node: broken (a blast gap),
 * piece start (laying resumed after a CUT), trestle / pontoon under it (drawn by TrackMesh).
 */

export const F_BROKEN = 1;
export const F_START = 2;
export const F_TRESTLE = 4;
export const F_PONTOON = 8;
export const F_NOTCH = 16;

export interface PathPoint {
  x: number;
  y: number;
  z: number;
  /** Unit horizontal tangent (+s). */
  tx: number;
  tz: number;
  /** Grade (dy/ds). */
  gy: number;
  /** Signed curvature 1/m (+ = turns toward +X, the left of a car facing +Z). */
  k: number;
  /** Node index (floor). */
  i: number;
}

export const newPathPoint = (): PathPoint => ({ x: 0, y: 0, z: 0, tx: 0, tz: 1, gy: 0, k: 0, i: 0 });

export class Path {
  readonly cap: number;
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly z: Float64Array;
  /** Heading (yaw: 0 = +Z, forward = (sin h, cos h)). */
  readonly h: Float64Array;
  readonly k: Float64Array;
  /** Ground height under the node (ABSOLUTE y; for trestles). */
  readonly g: Float64Array;
  readonly flags: Uint8Array;
  /** Oldest node kept, next node to write (absolute indices). */
  first = 0;
  n = 0;
  /** Bumped on every structural change (lift, gaps) so meshes / ghost lines can refresh. */
  version = 0;

  constructor(cap: number, readonly step: number) {
    this.cap = cap;
    this.x = new Float64Array(cap);
    this.y = new Float64Array(cap);
    this.z = new Float64Array(cap);
    this.h = new Float64Array(cap);
    this.k = new Float64Array(cap);
    this.g = new Float64Array(cap);
    this.flags = new Uint8Array(cap);
  }

  get count(): number {
    return this.n - this.first;
  }

  get last(): number {
    return this.n - 1;
  }

  /** Arc length of the first / last node. */
  get s0(): number {
    return this.first * this.step;
  }

  get s1(): number {
    return (this.n - 1) * this.step;
  }

  slot(i: number): number {
    return i % this.cap;
  }

  has(i: number): boolean {
    return i >= this.first && i < this.n;
  }

  /** Append a node; the oldest drops when the ring is full (returns the dropped index or -1). */
  push(x: number, y: number, z: number, h: number, k: number, g: number, flags: number): number {
    let dropped = -1;
    if (this.n - this.first >= this.cap) dropped = this.first++;
    const j = this.n % this.cap;
    this.x[j] = x;
    this.y[j] = y;
    this.z[j] = z;
    this.h[j] = h;
    this.k[j] = k;
    this.g[j] = g;
    this.flags[j] = flags;
    this.n++;
    return dropped;
  }

  /** Empty, the next node gets index `start` (a fresh line keeps growing indices so nothing aliases old meshes). */
  reset(start = this.n): void {
    this.first = this.n = start;
    this.version++;
  }

  flag(i: number): number {
    return this.has(i) ? this.flags[i % this.cap] : F_BROKEN;
  }

  /** Is the rail under arc length s missing (past the end or a blast gap)? */
  brokenAt(s: number): boolean {
    const i = Math.floor(s / this.step);
    if (i < this.first) return false; // behind the start: virtual straight track (wagons added at the tail)
    if (i >= this.n - 1) return true;
    return ((this.flags[i % this.cap] | this.flags[(i + 1) % this.cap]) & F_BROKEN) !== 0;
  }

  /** Position / tangent / curvature at s (clamped to the line). */
  sample(s: number, out: PathPoint): PathPoint {
    const st = this.step;
    let i = Math.floor(s / st);
    let f = s / st - i;
    if (i < this.first) {
      i = this.first;
      f = 0;
    }
    if (i >= this.n - 1) {
      i = Math.max(this.first, this.n - 2);
      f = this.n - 1 > this.first ? 1 : 0;
    }
    const a = i % this.cap, b = (i + 1) % this.cap;
    const x0 = this.x[a], y0 = this.y[a], z0 = this.z[a];
    const dx = this.x[b] - x0, dy = this.y[b] - y0, dz = this.z[b] - z0;
    out.x = x0 + dx * f;
    out.y = y0 + dy * f;
    out.z = z0 + dz * f;
    const l = Math.sqrt(dx * dx + dz * dz);
    if (l > 1e-6) {
      out.tx = dx / l;
      out.tz = dz / l;
      out.gy = dy / l;
    } else {
      out.tx = Math.sin(this.h[a]);
      out.tz = Math.cos(this.h[a]);
      out.gy = 0;
    }
    out.k = this.k[a] + (this.k[b] - this.k[a]) * f;
    out.i = i;
    return out;
  }
}
