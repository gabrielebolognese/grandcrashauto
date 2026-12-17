import type RAPIER from '@dimforge/rapier3d-compat';
import { REWIND_PLAYER_FLOATS } from './types';

/**
 * T2-N05 · Rewind: the body ring. Every sample (30 Hz game time) stores up to `slots` AWAKE dynamic Rapier bodies as
 * {handle, pos, quat, linvel, angvel} in ONE preallocated Float64Array (handles stay f64: they are bit-cast floats,
 * never Int arrays). A body keeps its slot while it stays awake (stable slot → the same column in neighbouring
 * frames: interpolation is a same-slot compare). Empty = NaN handle (0 is a valid handle).
 * Per frame also: game time, cut flag, fx clock, the physics budget's creation serial (born-after detection) and the
 * player block (PL floats). Positions are LOCAL; `shift()` follows the floating origin.
 */

export const BV = 14; // handle, p xyz, q xyzw, v xyz, w xyz
export const B_P = 1;
export const B_Q = 4;
export const B_V = 8;
export const B_W = 11;

// player block
export const PL = 12;
export const P_KIND = 0; // 0 none · 1 car · 2 other playable (foot, hero, ship…) · 3 plane
export const P_EXPL = 1; // car exploded
export const P_POS = 2; // xyz
export const P_VEL = 5; // xyz
export const P_YAW = 8;
export const P_PITCH = 9;
export const P_AGL = 10;
export const P_GROUND = 11;

export class BodyRing {
  readonly data: Float64Array;
  readonly ft: Float64Array; // game time per frame
  readonly ffx: Float64Array; // fx clock per frame
  readonly fser: Float64Array; // physics-budget creation serial per frame
  readonly fcut: Uint8Array; // 1 = discontinuity right before this frame
  readonly pl: Float64Array;
  /** IRewindable owner state per frame: [n, … n floats] (REWIND_PLAYER_FLOATS + 1 per frame). */
  readonly px: Float64Array;
  head = 0;
  count = 0;
  /** Bodies in the newest frame. */
  bodies = 0;
  private readonly slotH: Float64Array; // handle per slot (NaN = free)
  private readonly stamp: Uint32Array;
  private readonly slotOf = new Map<number, number>();
  private tick = 0;
  private freeHint = 0;
  // awake collection (filled inside Rapier's iteration: no WASM calls there)
  private readonly aw: Float64Array;
  private awN = 0;
  private readonly visit = (h: number): void => {
    if (this.awN < this.aw.length) this.aw[this.awN++] = h;
  };

  constructor(
    readonly cap: number,
    readonly slots: number,
  ) {
    this.data = new Float64Array(cap * slots * BV).fill(NaN);
    this.ft = new Float64Array(cap);
    this.ffx = new Float64Array(cap);
    this.fser = new Float64Array(cap);
    this.fcut = new Uint8Array(cap);
    this.pl = new Float64Array(cap * PL);
    this.px = new Float64Array(cap * (REWIND_PLAYER_FLOATS + 1));
    this.slotH = new Float64Array(slots).fill(NaN);
    this.stamp = new Uint32Array(slots);
    this.aw = new Float64Array(4096);
  }

  /** Physical index of logical frame i (0 = oldest). */
  idx(i: number): number {
    return (this.head - this.count + i + this.cap * 2) % this.cap;
  }
  time(i: number): number {
    return this.ft[this.idx(i)];
  }
  get first(): number {
    return this.count ? this.time(0) : 0;
  }
  get last(): number {
    return this.count ? this.time(this.count - 1) : 0;
  }
  /** Offset of (logical frame i, slot s) in `data`. */
  at(i: number, s: number): number {
    return (this.idx(i) * this.slots + s) * BV;
  }
  /** Offset of logical frame i's player block in `pl`. */
  plAt(i: number): number {
    return this.idx(i) * PL;
  }

  /** Offset of logical frame i's owner block in `px` ([n, floats…]). */
  pxAt(i: number): number {
    return this.idx(i) * (REWIND_PLAYER_FLOATS + 1);
  }

  /** Logical frame i with time(i) ≤ t < time(i+1) (clamped), walking from a hint. */
  frameAt(t: number, hint = 0): number {
    let i = hint < 0 ? 0 : hint > this.count - 1 ? this.count - 1 : hint;
    while (i < this.count - 1 && this.time(i + 1) <= t) i++;
    while (i > 0 && this.time(i) > t) i--;
    return i;
  }

  /**
   * One sample: the awake dynamic bodies (≤ slots, kept in their slots while awake), the frame fields. `skip` = a
   * handle not to record (NaN = none). Returns the physical frame index written (the caller fills the player block).
   */
  record(world: RAPIER.World, t: number, fx: number, serial: number, cut: boolean, skip: number): number {
    const p = this.head;
    this.ft[p] = t;
    this.ffx[p] = fx;
    this.fser[p] = serial;
    this.fcut[p] = cut ? 1 : 0;
    const tick = ++this.tick;
    this.awN = 0;
    world.islands.forEachActiveRigidBodyHandle(this.visit);
    const D = this.data;
    const S = this.slots;
    const base = p * S * BV;
    let n = 0;
    for (let k = 0; k < this.awN; k++) {
      const h = this.aw[k];
      if (h === skip) continue;
      let s = this.slotOf.get(h);
      if (s === undefined) {
        const b = world.getRigidBody(h);
        if (!b || !b.isDynamic() || !b.isEnabled()) continue;
        s = this.freeSlot();
        if (s < 0) continue; // full: the bodies already in keep their slots
        this.slotH[s] = h;
        this.slotOf.set(h, s);
      }
      const b = world.getRigidBody(h);
      if (!b) continue;
      this.stamp[s] = tick;
      const o = base + s * BV;
      const tr = b.translation(_v);
      D[o] = h;
      D[o + 1] = tr.x;
      D[o + 2] = tr.y;
      D[o + 3] = tr.z;
      const r = b.rotation(_q);
      D[o + 4] = r.x;
      D[o + 5] = r.y;
      D[o + 6] = r.z;
      D[o + 7] = r.w;
      const v = b.linvel(_v);
      D[o + 8] = v.x;
      D[o + 9] = v.y;
      D[o + 10] = v.z;
      const w = b.angvel(_v);
      D[o + 11] = w.x;
      D[o + 12] = w.y;
      D[o + 13] = w.z;
      n++;
    }
    // slots whose body went to sleep / away: free
    for (let s = 0; s < S; s++) {
      if (this.stamp[s] === tick) continue;
      D[base + s * BV] = NaN;
      const h = this.slotH[s];
      if (h === h) {
        this.slotOf.delete(h);
        this.slotH[s] = NaN;
      }
    }
    this.bodies = n;
    this.head = (p + 1) % this.cap;
    if (this.count < this.cap) this.count++;
    return p;
  }

  private freeSlot(): number {
    const S = this.slots;
    for (let k = 0; k < S; k++) {
      const s = (this.freeHint + k) % S;
      if (this.slotH[s] !== this.slotH[s]) {
        this.freeHint = (s + 1) % S;
        return s;
      }
    }
    return -1;
  }

  /** Keep logical frames 0..i (the future after i is gone); slots restart on the next sample. */
  truncate(i: number): void {
    if (i < 0) {
      this.clear();
      return;
    }
    const keep = Math.min(this.count, i + 1);
    this.head = (this.head - (this.count - keep) + this.cap * 2) % this.cap;
    this.count = keep;
    this.resetSlots();
  }

  /** Slot assignment restarts (after a branch the same bodies get new columns: the frames stay consistent). */
  resetSlots(): void {
    this.slotOf.clear();
    this.slotH.fill(NaN);
    this.stamp.fill(0);
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
    this.bodies = 0;
    this.resetSlots();
  }

  /** A body got a new handle (rebuilt): every frame follows. */
  rehandle(from: number, to: number): void {
    const D = this.data;
    for (let o = 0; o < D.length; o += BV) if (D[o] === from) D[o] = to;
    const s = this.slotOf.get(from);
    if (s !== undefined) {
      this.slotOf.delete(from);
      this.slotOf.set(to, s);
      this.slotH[s] = to;
    }
  }

  /** Floating origin: every stored position moves by -delta. */
  shift(dx: number, dz: number): void {
    const D = this.data;
    for (let i = 0; i < this.count; i++) {
      const fo = this.idx(i) * this.slots * BV;
      for (let s = 0; s < this.slots; s++) {
        const o = fo + s * BV;
        if (D[o] !== D[o]) continue;
        D[o + 1] -= dx;
        D[o + 3] -= dz;
      }
      const q = this.idx(i) * PL;
      this.pl[q + P_POS] -= dx;
      this.pl[q + P_POS + 2] -= dz;
    }
  }
}

const _v = { x: 0, y: 0, z: 0 };
const _q = { x: 0, y: 0, z: 0, w: 1 };
