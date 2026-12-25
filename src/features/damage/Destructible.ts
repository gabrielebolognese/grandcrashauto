import * as THREE from 'three';
import type { DamageHit, DestructibleHandle, DestructibleSpec } from './types';
import type { HashItem } from './SpatialHash';
import { len2, len3 } from '../../core/math';

/** What a handle needs from the system (kept narrow so Destructible stays a plain data object). */
export interface HandleHost {
  readonly originX: number;
  readonly originZ: number;
  /** Bumped on every floating-origin shift: a handle whose `cgen` differs has a stale `spec.center`. */
  readonly shiftGen: number;
  rehash(h: Destructible): void;
  bindCollider(h: Destructible, collider: number): void;
  killHandle(h: Destructible, hit: DamageHit | null, silent?: boolean): void;
  restoreHandle(h: Destructible): void;
  unregisterHandle(h: Destructible): void;
}

/**
 * One registered destructible: a sphere or a yawed box (+ optional parts), hp, hash bookkeeping. The centre is kept
 * ABSOLUTE (ax, ay, az) so the floating origin never moves it; LOCAL = absolute − origin offset. `spec.center` is a
 * LOCAL convenience copy refreshed lazily (`syncCenter`): an origin shift only bumps the host's generation.
 */
export class Destructible implements DestructibleHandle, HashItem {
  readonly id: number;
  readonly spec: DestructibleSpec;
  hp: number;
  readonly partHp: Float32Array | null;
  // geometry
  ax = 0;
  ay = 0;
  az = 0;
  yaw = 0;
  cos = 1;
  sin = 0;
  isBox = false;
  r = 1;
  hx = 0;
  hy = 0;
  hz = 0;
  /** horizontal / 3D bounding radius */
  br = 1;
  vr = 1;
  // hash bookkeeping
  ix0 = 0;
  iz0 = 0;
  ix1 = 0;
  iz1 = 0;
  large = false;
  inHash = false;
  stamp = 0;
  // life
  colliders: number[] = [];
  registered = true;
  _dead = false;
  /** game clock of the last time the focus was near (auto-restore), death time */
  seenAt = 0;
  diedAt = -1;
  /** index in the system's dead list (-1 = not listed) */
  deadIdx = -1;
  /** push stamp (one push per apply) */
  pushStamp = 0;
  /** host.shiftGen when spec.center was last written (≠ → stale LOCAL copy) */
  cgen = 0;
  /** index in the system's handle list (-1 = not listed): O(1) unregister */
  listIdx = -1;
  /** FR-0033: a vehicle without fuel (spawned as a burnt-out wreck, burnt out long ago, or gone up in a pile-up
   *  finale): it is no part of a pile-up any more. A restore refuels it. */
  spent = false;
  /** FR-0033 scratch: squared distance from the pile's centre during a scan. */
  stamp2 = 0;

  constructor(private host: HandleHost, id: number, spec: DestructibleSpec) {
    this.id = id;
    this.spec = spec;
    // copy the centre (spec.center becomes the handle's own LOCAL vector, refreshed lazily across origin shifts)
    spec.center = spec.center.clone();
    this.ax = spec.center.x + host.originX;
    this.ay = spec.center.y;
    this.az = spec.center.z + host.originZ;
    this.cgen = host.shiftGen;
    this.setYaw(spec.yaw ?? 0);
    if (spec.half) this.setBoxBounds(spec.half);
    else this.setSphereBounds(spec.radius ?? 1);
    this.hp = spec.hp;
    const parts = spec.parts;
    if (parts && parts.length) {
      this.partHp = new Float32Array(parts.length);
      for (let i = 0; i < parts.length; i++) this.partHp[i] = parts[i].hp;
    } else this.partHp = null;
    if (spec.colliders) for (const c of spec.colliders) host.bindCollider(this, c);
  }

  get dead(): boolean {
    return this._dead;
  }

  private setYaw(yaw: number): void {
    this.yaw = yaw;
    this.cos = Math.cos(yaw);
    this.sin = Math.sin(yaw);
  }

  private setSphereBounds(r: number): void {
    this.isBox = false;
    this.r = Math.max(0.01, r);
    this.hx = this.hy = this.hz = 0;
    this.br = this.vr = this.r;
  }

  private setBoxBounds(h: THREE.Vector3): void {
    this.isBox = true;
    this.hx = Math.max(0.01, Math.abs(h.x));
    this.hy = Math.max(0.01, Math.abs(h.y));
    this.hz = Math.max(0.01, Math.abs(h.z));
    this.br = len2(this.hx, this.hz);
    this.vr = len3(this.hx, this.hy, this.hz);
    this.r = this.vr;
  }

  /** LOCAL centre (no allocation). */
  localCenter(out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.ax - this.host.originX, this.ay, this.az - this.host.originZ);
  }

  /** Bring the LOCAL `spec.center` copy up to date after origin shifts (one compare when it already is). */
  syncCenter(): void {
    const g = this.host.shiftGen;
    if (this.cgen === g) return;
    this.cgen = g;
    this.spec.center.set(this.ax - this.host.originX, this.ay, this.az - this.host.originZ);
  }

  setPose(center: THREE.Vector3, yaw?: number): void {
    this.ax = center.x + this.host.originX;
    this.ay = center.y;
    this.az = center.z + this.host.originZ;
    this.spec.center.copy(center);
    this.cgen = this.host.shiftGen;
    if (yaw !== undefined && yaw !== this.yaw) {
      this.setYaw(yaw);
      this.spec.yaw = yaw;
    }
    this.host.rehash(this);
  }

  setBounds(r: number | THREE.Vector3): void {
    if (typeof r === 'number') {
      this.setSphereBounds(r);
      this.spec.radius = r;
      this.spec.half = undefined;
    } else {
      this.setBoxBounds(r);
      this.spec.half = r.clone();
    }
    this.host.rehash(this);
  }

  bindCollider(handle: number): void {
    this.host.bindCollider(this, handle);
  }

  kill(hit?: DamageHit, o?: { silent?: boolean }): void {
    this.host.killHandle(this, hit ?? null, !!o?.silent);
  }

  restore(): void {
    this.host.restoreHandle(this);
  }

  unregister(): void {
    this.host.unregisterHandle(this);
  }

  // ─────────────────────────────── geometry (LOCAL) ───────────────────────────────

  /**
   * Closest point of the bounds to p (LOCAL) → out; returns the distance (0 inside). Box: yawed OBB.
   * `part` ≥ 0 measures against that part's box instead.
   */
  closest(px: number, py: number, pz: number, out: THREE.Vector3, part = -1): number {
    const cx = this.ax - this.host.originX, cy = this.ay, cz = this.az - this.host.originZ;
    if (part >= 0 && this.spec.parts) {
      const p = this.spec.parts[part];
      // part centre = centre + R(yaw) · offset
      const ox = p.offset.x, oz = p.offset.z;
      return boxClosest(px, py, pz, cx + ox * this.cos + oz * this.sin, cy + p.offset.y, cz - ox * this.sin + oz * this.cos, p.half.x, p.half.y, p.half.z, this.cos, this.sin, out);
    }
    if (this.isBox) return boxClosest(px, py, pz, cx, cy, cz, this.hx, this.hy, this.hz, this.cos, this.sin, out);
    const dx = px - cx, dy = py - cy, dz = pz - cz;
    const d = len3(dx, dy, dz);
    if (d <= this.r) {
      out.set(px, py, pz);
      return 0;
    }
    const k = this.r / d;
    out.set(cx + dx * k, cy + dy * k, cz + dz * k);
    return d - this.r;
  }

  /** Distance from p (LOCAL) to the farthest point of the bounds (approx: centre distance + bounding radius). */
  farthest(px: number, py: number, pz: number): number {
    const cx = this.ax - this.host.originX, cz = this.az - this.host.originZ;
    return len3(px - cx, py - this.ay, pz - cz) + this.vr;
  }

  /** Ray (LOCAL origin, unit dir) vs bounds (or part); returns the entry distance or -1. */
  rayHit(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max: number, part = -1): number {
    let cx = this.ax - this.host.originX, cy = this.ay, cz = this.az - this.host.originZ;
    if (part >= 0 && this.spec.parts) {
      const p = this.spec.parts[part];
      const px = p.offset.x, pz = p.offset.z;
      cx += px * this.cos + pz * this.sin;
      cy += p.offset.y;
      cz += -px * this.sin + pz * this.cos;
      return boxRay(ox - cx, oy - cy, oz - cz, dx, dy, dz, p.half.x, p.half.y, p.half.z, this.cos, this.sin, max);
    }
    if (this.isBox) return boxRay(ox - cx, oy - cy, oz - cz, dx, dy, dz, this.hx, this.hy, this.hz, this.cos, this.sin, max);
    // sphere
    const lx = ox - cx, ly = oy - cy, lz = oz - cz;
    const b = lx * dx + ly * dy + lz * dz;
    const c = lx * lx + ly * ly + lz * lz - this.r * this.r;
    if (c <= 0) return 0;
    if (b > 0) return -1;
    const disc = b * b - c;
    if (disc < 0) return -1;
    const t = -b - Math.sqrt(disc);
    return t <= max ? Math.max(0, t) : -1;
  }
}

/** Closest point on a yawed box (centre c, half h) to p → out; returns the distance. */
export function boxClosest(
  px: number, py: number, pz: number, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, cos: number, sin: number,
  out: THREE.Vector3,
): number {
  const dx = px - cx, dy = py - cy, dz = pz - cz;
  // world → box frame (inverse yaw)
  let lx = dx * cos - dz * sin;
  let lz = dx * sin + dz * cos;
  let ly = dy;
  lx = lx < -hx ? -hx : lx > hx ? hx : lx;
  ly = ly < -hy ? -hy : ly > hy ? hy : ly;
  lz = lz < -hz ? -hz : lz > hz ? hz : lz;
  // box frame → world
  out.set(cx + lx * cos + lz * sin, cy + ly, cz - lx * sin + lz * cos);
  return len3(px - out.x, py - out.y, pz - out.z);
}

/** Slab test of a ray (origin relative to the box centre, world axes) against a yawed box; entry t or -1. */
function boxRay(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, hx: number, hy: number, hz: number, cos: number, sin: number, max: number): number {
  const lox = ox * cos - oz * sin, loz = ox * sin + oz * cos, loy = oy;
  const ldx = dx * cos - dz * sin, ldz = dx * sin + dz * cos, ldy = dy;
  let t0 = 0, t1 = max;
  // x
  if (Math.abs(ldx) < 1e-9) {
    if (lox < -hx || lox > hx) return -1;
  } else {
    let a = (-hx - lox) / ldx, b = (hx - lox) / ldx;
    if (a > b) {
      const t = a;
      a = b;
      b = t;
    }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return -1;
  }
  if (Math.abs(ldy) < 1e-9) {
    if (loy < -hy || loy > hy) return -1;
  } else {
    let a = (-hy - loy) / ldy, b = (hy - loy) / ldy;
    if (a > b) {
      const t = a;
      a = b;
      b = t;
    }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return -1;
  }
  if (Math.abs(ldz) < 1e-9) {
    if (loz < -hz || loz > hz) return -1;
  } else {
    let a = (-hz - loz) / ldz, b = (hz - loz) / ldz;
    if (a > b) {
      const t = a;
      a = b;
      b = t;
    }
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return -1;
  }
  return t0;
}
