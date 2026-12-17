import * as THREE from 'three';

/**
 * T2-N03 · one recorded take: ONE Float32Array of fixed-stride samples (game time, position relative to the take's
 * ABSOLUTE anchor, quaternion, linear + angular velocity, per-kind extras, flags), plus a short list of key events.
 * Sampling = cubic Hermite on position (pos + vel) and slerp on rotation into caller-owned objects (no allocation).
 */

export type TakeKind = 'car' | 'plane' | 'char';

/** Floats per sample. */
export const STRIDE = 18;
// layout
const T = 0, PX = 1, PY = 2, PZ = 3, QX = 4, QY = 5, QZ = 6, QW = 7, VX = 8, VY = 9, VZ = 10, WX = 11, WY = 12, WZ = 13;
/** car: steer (rad) · plane: throttle 0..1 · char: clip index (src/npc/clips CLIP). */
export const E1 = 14;
/** car: speed (m/s, signed) · plane: gear 0..1 · char: 1 = hero. */
export const E2 = 15;
export const FLAGS = 16;

export const F_TURBO = 1;
export const F_AIR = 2;
export const F_DEAD = 4;
/** The blocked-path probe hit something at this moment of the take (the world as it was then). */
export const F_PROBE = 8;

export type TakeEventKind = 'explode' | 'crash' | 'horn' | 'turbo' | 'fire';

export interface TakeEvent {
  t: number;
  kind: TakeEventKind;
  /** Crash strength / horn on (1) / off (0)… */
  v: number;
}

/** What the take was: enough to rebuild the past self. */
export interface TakeLook {
  /** V01 def for car-kind takes (null = sedan). */
  defId: string | null;
  scale: number;
  color: string | undefined;
  /** Plane type for plane takes. */
  planeType: string | null;
  /** Characters: the hero (else the on-foot body). */
  hero: boolean;
  /** Its name in lists ("Sports car", "Viper", "Kestrel"). */
  name: string;
  icon: string;
}

export const TAKE_COLORS = [0xff5a4e, 0x4ec3ff, 0xffd84e, 0x7dff6a, 0xd57bff, 0xff9a3c, 0x4effd2, 0xff6ad5] as const;
export const TAKE_CSS = ['#ff5a4e', '#4ec3ff', '#ffd84e', '#7dff6a', '#d57bff', '#ff9a3c', '#4effd2', '#ff6ad5'] as const;

let nextId = 1;

export class Take {
  readonly id = nextId++;
  readonly data: Float32Array;
  readonly cap: number;
  count = 0;
  readonly events: TakeEvent[] = [];
  /** ABSOLUTE x / z the positions are stored relative to (keeps float32 precise 700 km out). */
  ax = 0;
  az = 0;
  colorIdx = 0;
  muted = false;
  solo = false;
  /** Knocked off in the last loop (and why), for lists / agent state. */
  knocked = '';
  /** Half extents (m) of the body it was: probes, markers, the director's subject size. */
  readonly half = new THREE.Vector3(1, 0.7, 2.3);
  /** Mass (kg), scales the knock thresholds. */
  mass = 1500;

  constructor(
    readonly kind: TakeKind,
    readonly playable: string,
    readonly look: TakeLook,
    seconds: number,
    hz: number,
  ) {
    this.cap = Math.max(8, Math.ceil(seconds * hz) + 4);
    this.data = new Float32Array(this.cap * STRIDE);
  }

  get seconds(): number {
    return this.count ? this.data[(this.count - 1) * STRIDE + T] : 0;
  }

  get full(): boolean {
    return this.count >= this.cap;
  }

  /** Append one sample (LOCAL pose → stored relative to the anchor; `offX/offZ` = origin offset). */
  push(t: number, p: THREE.Vector3, offX: number, offZ: number, q: THREE.Quaternion, v: THREE.Vector3, w: THREE.Vector3, e1: number, e2: number, flags: number): void {
    if (this.count >= this.cap) return;
    const d = this.data;
    const o = this.count++ * STRIDE;
    d[o + T] = t;
    d[o + PX] = p.x + offX - this.ax;
    d[o + PY] = p.y;
    d[o + PZ] = p.z + offZ - this.az;
    d[o + QX] = q.x;
    d[o + QY] = q.y;
    d[o + QZ] = q.z;
    d[o + QW] = q.w;
    d[o + VX] = v.x;
    d[o + VY] = v.y;
    d[o + VZ] = v.z;
    d[o + WX] = w.x;
    d[o + WY] = w.y;
    d[o + WZ] = w.z;
    d[o + E1] = e1;
    d[o + E2] = e2;
    d[o + FLAGS] = flags;
  }

  /** Set a flag bit on the last `n` samples (the probe runs at 10 Hz, samples at 30). */
  flagLast(bit: number, n: number): void {
    const d = this.data;
    for (let i = Math.max(0, this.count - n); i < this.count; i++) d[i * STRIDE + FLAGS] = (d[i * STRIDE + FLAGS] | bit);
  }

  /** Index i with t_i ≤ t < t_{i+1} (clamped), from a hint (playback is monotonic: O(1) almost always). */
  index(t: number, hint = 0): number {
    const d = this.data, n = this.count;
    if (n < 2 || t <= d[T]) return 0;
    if (t >= d[(n - 1) * STRIDE + T]) return n - 2;
    let i = hint > 0 && hint < n - 1 ? hint : 0;
    if (d[i * STRIDE + T] <= t) {
      // forward walk (a few steps at most), then a binary search if far
      for (let k = 0; k < 4 && i < n - 2 && d[(i + 1) * STRIDE + T] <= t; k++) i++;
      if (d[(i + 1) * STRIDE + T] > t) return i;
    }
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (d[m * STRIDE + T] <= t) lo = m;
      else hi = m;
    }
    return lo;
  }

  /**
   * Pose at game time t (LOCAL = ABSOLUTE − origin offset): Hermite position + velocity, slerped rotation. Returns
   * the segment index (pass it back as the next hint). `e` gets the extras of the nearer sample.
   */
  sample(t: number, offX: number, offZ: number, pos: THREE.Vector3, quat: THREE.Quaternion, vel: THREE.Vector3, ang: THREE.Vector3 | null, hint = 0, e: Float32Array | null = null): number {
    const d = this.data;
    if (this.count === 0) return 0;
    if (this.count === 1) {
      pos.set(d[PX] + this.ax - offX, d[PY], d[PZ] + this.az - offZ);
      quat.set(d[QX], d[QY], d[QZ], d[QW]);
      vel.set(d[VX], d[VY], d[VZ]);
      ang?.set(d[WX], d[WY], d[WZ]);
      if (e) (e[0] = d[E1]), (e[1] = d[E2]), (e[2] = d[FLAGS]);
      return 0;
    }
    const i = this.index(t, hint);
    const a = i * STRIDE, b = a + STRIDE;
    const t0 = d[a + T], t1 = d[b + T];
    const h = Math.max(1e-4, t1 - t0);
    const s = Math.min(1, Math.max(0, (t - t0) / h));
    const s2 = s * s, s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
    // derivatives (velocity from the curve keeps it consistent with the position)
    const d00 = (6 * s2 - 6 * s) / h, d10 = 3 * s2 - 4 * s + 1, d01 = (-6 * s2 + 6 * s) / h, d11 = 3 * s2 - 2 * s;
    const ax = this.ax - offX, az = this.az - offZ;
    pos.set(
      h00 * d[a + PX] + h10 * h * d[a + VX] + h01 * d[b + PX] + h11 * h * d[b + VX] + ax,
      h00 * d[a + PY] + h10 * h * d[a + VY] + h01 * d[b + PY] + h11 * h * d[b + VY],
      h00 * d[a + PZ] + h10 * h * d[a + VZ] + h01 * d[b + PZ] + h11 * h * d[b + VZ] + az,
    );
    vel.set(
      d00 * d[a + PX] + d10 * d[a + VX] + d01 * d[b + PX] + d11 * d[b + VX],
      d00 * d[a + PY] + d10 * d[a + VY] + d01 * d[b + PY] + d11 * d[b + VY],
      d00 * d[a + PZ] + d10 * d[a + VZ] + d01 * d[b + PZ] + d11 * d[b + VZ],
    );
    // past the ends: hold the end pose, keep the recorded velocity
    if (t >= t1 || t <= t0) {
      const k = t >= t1 ? b : a;
      vel.set(d[k + VX], d[k + VY], d[k + VZ]);
    }
    _qa.set(d[a + QX], d[a + QY], d[a + QZ], d[a + QW]);
    _qb.set(d[b + QX], d[b + QY], d[b + QZ], d[b + QW]);
    quat.slerpQuaternions(_qa, _qb, s);
    if (ang) {
      ang.set(d[a + WX] + (d[b + WX] - d[a + WX]) * s, d[a + WY] + (d[b + WY] - d[a + WY]) * s, d[a + WZ] + (d[b + WZ] - d[a + WZ]) * s);
    }
    if (e) {
      const n = s < 0.5 ? a : b;
      // steering / throttle blend smoothly; a clip index does not
      e[0] = this.kind === 'char' ? d[n + E1] : d[a + E1] + (d[b + E1] - d[a + E1]) * s;
      e[1] = d[n + E2];
      e[2] = d[n + FLAGS];
    }
    return i;
  }

  /** Any sample within [t0, t1] carries `bit`. */
  anyFlag(bit: number, t0: number, t1: number): boolean {
    const d = this.data;
    for (let i = this.index(t0); i < this.count; i++) {
      const o = i * STRIDE;
      if (d[o + T] > t1) break;
      if (d[o + FLAGS] & bit) return true;
    }
    return false;
  }

  /** A recorded event of this kind within ±w of t. */
  eventNear(kind: TakeEventKind, t: number, w: number): boolean {
    for (const e of this.events) if (e.kind === kind && Math.abs(e.t - t) <= w) return true;
    return false;
  }

  /** ABSOLUTE position at game time t into out (x / z absolute, y as is). Cheap linear (paradox checks). */
  absAt(t: number, out: THREE.Vector3): THREE.Vector3 {
    const d = this.data;
    if (!this.count) return out.set(this.ax, 0, this.az);
    const i = this.index(t);
    const a = i * STRIDE, b = Math.min(this.count - 1, i + 1) * STRIDE;
    const h = Math.max(1e-4, d[b + T] - d[a + T]);
    const s = Math.min(1, Math.max(0, (t - d[a + T]) / h));
    return out.set(d[a + PX] + (d[b + PX] - d[a + PX]) * s + this.ax, d[a + PY] + (d[b + PY] - d[a + PY]) * s, d[a + PZ] + (d[b + PZ] - d[a + PZ]) * s + this.az);
  }

  /** Bytes held (agent state / budget line). */
  get bytes(): number {
    return this.data.byteLength;
  }
}

const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
