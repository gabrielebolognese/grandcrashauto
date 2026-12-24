import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { DamageHit, DestructibleHandle, DestructiblePart } from '../damage/types';
import type { StructureHandle, StructureSpec } from './types';

/** Segment states. DOOMED = its support dropped, it still stands (staged structures) until `doomAt`. */
export const S_INTACT = 0, S_BROKEN = 1, S_FALLING = 2, S_LANDED = 3, S_DOOMED = 4;

/** What a structure needs from the system. */
export interface StructureHost {
  queueBreak(st: Structure, i: number, hit: DamageHit | null, dir: THREE.Vector3 | null): void;
  toppleStructure(st: Structure, dir: THREE.Vector3, seg: number, tilt0?: number, omega0?: number): void;
  restoreStructure(st: Structure): void;
  unregisterStructure(st: Structure): void;
  readonly world: RAPIER.World | null;
}

const _m = new THREE.Matrix4();
const _pm = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _one = new THREE.Vector3(1, 1, 1);

/**
 * One registered structure (D03): segments as SoA (rest pose LOCAL, current pose LOCAL, state, block), links in CSR
 * (in-links by b, out-links by a), the D01 handle (one part per segment). Positions are LOCAL and shifted by the
 * system on originShift. Writes go to the owner through `write(i, m)` / `object` (segment frame, no scale).
 */
export class Structure implements StructureHandle {
  readonly id: number;
  readonly name: string;
  readonly spec: StructureSpec;
  readonly n: number;
  // rest pose (LOCAL) + size
  readonly rx: Float64Array;
  readonly ry: Float64Array;
  readonly rz: Float64Array;
  readonly rq: Float32Array;
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  readonly hz: Float32Array;
  /** Axis-aligned half extents of each rotated rest box (D01 parts, support levels). */
  readonly ax: Float32Array;
  readonly ay: Float32Array;
  readonly az: Float32Array;
  readonly mass: Float32Array;
  // current pose (LOCAL)
  readonly px: Float64Array;
  readonly py: Float64Array;
  readonly pz: Float64Array;
  readonly pq: Float32Array;
  readonly state: Uint8Array;
  /** Toppler serial moving this segment (0 = none). */
  readonly block: Int32Array;
  readonly doomAt: Float64Array;
  // links
  readonly la: Int32Array;
  readonly lb: Int32Array;
  readonly ls: Float32Array;
  readonly inOff: Int32Array;
  readonly inL: Int32Array;
  readonly outOff: Int32Array;
  readonly outL: Int32Array;
  readonly hasIdentityRest: boolean;
  handle: DestructibleHandle | null = null;
  readonly parts: DestructiblePart[] = [];
  /** Rest D01 bounds (LOCAL centre, half). */
  readonly hc = new THREE.Vector3();
  readonly hh = new THREE.Vector3();
  totalMass = 0;
  baseY = 0;
  topY = 0;
  registered = true;
  /** Segments not INTACT (broken, falling, landed, doomed). */
  nOff = 0;
  /** Landed pieces' colliders (one fixed body, a cuboid per landed segment) while the player is near. */
  landBody: RAPIER.RigidBody | null = null;
  landed = 0;
  /** LOCAL AABB of the landed pieces. */
  readonly lmin = new THREE.Vector3();
  readonly lmax = new THREE.Vector3();
  /** Domino chain link of its last fall (1 = started it). */
  chainN = 0;
  /** Seeded salt (stage delays, landing jitter): name + ABSOLUTE place (Collapse sets it), never the streaming order. */
  salt: number;
  /** Restored so many times (live: the next collapse of the same building goes differently). */
  epoch = 0;
  /** D01 crush filters, built once by Collapse.register from spec.group / spec.riders: `skipCrush` = the other
   *  structures of its group (landing, contacts), `skipSweep` = those + the riders (the falling sweep). */
  skipCrush: ((h: DestructibleHandle) => boolean) | undefined = undefined;
  skipSweep: ((h: DestructibleHandle) => boolean) | undefined = undefined;

  constructor(private host: StructureHost, id: number, spec: StructureSpec) {
    this.id = id;
    this.name = spec.name || `structure-${id}`;
    this.spec = spec;
    const segs = spec.segments;
    const n = (this.n = segs.length);
    this.rx = new Float64Array(n);
    this.ry = new Float64Array(n);
    this.rz = new Float64Array(n);
    this.rq = new Float32Array(n * 4);
    this.hx = new Float32Array(n);
    this.hy = new Float32Array(n);
    this.hz = new Float32Array(n);
    this.ax = new Float32Array(n);
    this.ay = new Float32Array(n);
    this.az = new Float32Array(n);
    this.mass = new Float32Array(n);
    this.px = new Float64Array(n);
    this.py = new Float64Array(n);
    this.pz = new Float64Array(n);
    this.pq = new Float32Array(n * 4);
    this.state = new Uint8Array(n);
    this.block = new Int32Array(n);
    this.doomAt = new Float64Array(n).fill(Infinity);
    let ident = true;
    let minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const s = segs[i];
      this.rx[i] = this.px[i] = s.center.x;
      this.ry[i] = this.py[i] = s.center.y;
      this.rz[i] = this.pz[i] = s.center.z;
      const q = s.quat;
      const o = i * 4;
      if (q) {
        this.rq[o] = this.pq[o] = q.x;
        this.rq[o + 1] = this.pq[o + 1] = q.y;
        this.rq[o + 2] = this.pq[o + 2] = q.z;
        this.rq[o + 3] = this.pq[o + 3] = q.w;
        if (Math.abs(q.w) < 0.99999) ident = false;
      } else {
        this.rq[o + 3] = this.pq[o + 3] = 1;
      }
      this.hx[i] = Math.max(0.05, Math.abs(s.half.x));
      this.hy[i] = Math.max(0.05, Math.abs(s.half.y));
      this.hz[i] = Math.max(0.05, Math.abs(s.half.z));
      this.mass[i] = Math.max(1, s.mass || 1);
      this.totalMass += this.mass[i];
      // axis-aligned half extents of the rotated rest box
      aabbHalf(this.rq, o, this.hx[i], this.hy[i], this.hz[i], _s);
      this.ax[i] = _s.x;
      this.ay[i] = _s.y;
      this.az[i] = _s.z;
      minY = Math.min(minY, s.center.y - _s.y);
      maxY = Math.max(maxY, s.center.y + _s.y);
    }
    this.hasIdentityRest = ident;
    this.baseY = Number.isFinite(minY) ? minY : 0;
    this.topY = Number.isFinite(maxY) ? maxY : 0;
    // links (CSR); invalid ones dropped
    const valid = spec.links.filter((l) => l && l.b >= 0 && l.b < n && l.a >= -1 && l.a < n && l.a !== l.b && l.strength > 0);
    const nl = valid.length;
    this.la = new Int32Array(nl);
    this.lb = new Int32Array(nl);
    this.ls = new Float32Array(nl);
    for (let k = 0; k < nl; k++) {
      this.la[k] = valid[k].a;
      this.lb[k] = valid[k].b;
      this.ls[k] = valid[k].strength;
    }
    this.inOff = new Int32Array(n + 1);
    this.outOff = new Int32Array(n + 1);
    for (let k = 0; k < nl; k++) {
      this.inOff[this.lb[k] + 1]++;
      if (this.la[k] >= 0) this.outOff[this.la[k] + 1]++;
    }
    for (let i = 0; i < n; i++) {
      this.inOff[i + 1] += this.inOff[i];
      this.outOff[i + 1] += this.outOff[i];
    }
    this.inL = new Int32Array(Math.max(1, nl));
    this.outL = new Int32Array(Math.max(1, nl));
    const ci = this.inOff.slice(0, n), co = this.outOff.slice(0, n);
    for (let k = 0; k < nl; k++) {
      this.inL[ci[this.lb[k]]++] = k;
      if (this.la[k] >= 0) this.outL[co[this.la[k]]++] = k;
    }
    let h = 0;
    for (let i = 0; i < this.name.length; i++) h = (h * 31 + this.name.charCodeAt(i)) | 0;
    this.salt = (h ^ (id * 0x9e3779b1)) >>> 0;
  }

  // ─────────────────────────────── StructureHandle ───────────────────────────────
  get broken(): boolean {
    return this.nOff > 0;
  }

  alive(i: number): boolean {
    const s = this.state[i];
    return s === S_INTACT || s === S_DOOMED;
  }

  breakSegment(i: number, hit?: DamageHit): void {
    if (!this.registered || !(i >= 0 && i < this.n)) return;
    this.host.queueBreak(this, i | 0, hit ?? null, null);
  }

  topple(dir: THREE.Vector3, o?: { segment?: number; tilt0?: number; omega0?: number }): void {
    if (!this.registered) return;
    this.host.toppleStructure(this, dir, Math.max(0, Math.min(this.n - 1, Math.round(o?.segment ?? 0))), o?.tilt0, o?.omega0);
  }

  restore(): void {
    if (this.registered) this.host.restoreStructure(this);
  }

  get count(): number {
    return this.n;
  }

  segment(i: number, out: { center: THREE.Vector3; half: THREE.Vector3; quat: THREE.Quaternion }): boolean {
    if (!(i >= 0 && i < this.n)) return false;
    out.center.set(this.rx[i], this.ry[i], this.rz[i]);
    out.half.set(this.hx[i], this.hy[i], this.hz[i]);
    const o = i * 4;
    out.quat.set(this.rq[o], this.rq[o + 1], this.rq[o + 2], this.rq[o + 3]);
    return true;
  }

  bindColliders(i: number, handles: number[]): void {
    if (!(i >= 0 && i < this.n) || !handles?.length) return;
    const seg = this.spec.segments[i];
    (seg.colliders ??= []).push(...handles);
    for (const h of handles) {
      try {
        this.handle?.bindCollider(h);
      } catch {
        /* D01 gone */
      }
    }
    // a segment that is already down keeps them off
    if (!this.alive(i)) this.setColliders(i, false);
  }

  unregister(): void {
    if (this.registered) this.host.unregisterStructure(this);
  }

  // ─────────────────────────────── writes ───────────────────────────────
  /** Hand segment i's frame (or null = hidden) to its owner. */
  writeSeg(i: number, m: THREE.Matrix4 | null): void {
    const s = this.spec.segments[i];
    try {
      if (s.write) s.write(i, m);
      const obj = s.object;
      if (obj) {
        if (!m) obj.visible = false;
        else {
          obj.visible = true;
          const par = obj.parent;
          if (par && !(par as THREE.Scene).isScene) {
            par.updateWorldMatrix(true, false);
            _pm.copy(par.matrixWorld).invert().multiply(m);
            _pm.decompose(obj.position, obj.quaternion, _s);
          } else m.decompose(obj.position, obj.quaternion, _s);
        }
      }
    } catch {
      /* owner gone: its problem, not ours */
    }
  }

  /** Current pose of segment i → owner. */
  writePose(i: number): void {
    const o = i * 4;
    _q.set(this.pq[o], this.pq[o + 1], this.pq[o + 2], this.pq[o + 3]);
    _m.compose(_p.set(this.px[i], this.py[i], this.pz[i]), _q, _one);
    this.writeSeg(i, _m);
  }

  /** Rest pose → current pose + owner. */
  resetPose(i: number, write: boolean): void {
    this.px[i] = this.rx[i];
    this.py[i] = this.ry[i];
    this.pz[i] = this.rz[i];
    const o = i * 4;
    this.pq[o] = this.rq[o];
    this.pq[o + 1] = this.rq[o + 1];
    this.pq[o + 2] = this.rq[o + 2];
    this.pq[o + 3] = this.rq[o + 3];
    if (write) this.writePose(i);
  }

  /** The owner's colliders of segment i on / off. */
  setColliders(i: number, on: boolean): void {
    const cols = this.spec.segments[i].colliders;
    const w = this.host.world;
    if (!cols || !w) return;
    for (const h of cols) {
      try {
        const c = w.getCollider(h);
        if (c && c.isEnabled() !== on) c.setEnabled(on);
      } catch {
        /* removed */
      }
    }
  }

  /** Floating origin: every LOCAL position moves by -delta. */
  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.rx[i] -= dx;
      this.rz[i] -= dz;
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
    this.hc.x -= dx;
    this.hc.z -= dz;
    this.lmin.x -= dx;
    this.lmin.z -= dz;
    this.lmax.x -= dx;
    this.lmax.z -= dz;
  }

  /** Bottom centre (LOCAL) of segment i at rest. */
  restBottom(i: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.rx[i], this.ry[i] - this.ay[i], this.rz[i]);
  }
}

/** Axis-aligned half extents of a box (half h) rotated by quaternion q (array at o). */
export function aabbHalf(q: ArrayLike<number>, o: number, hx: number, hy: number, hz: number, out: THREE.Vector3): THREE.Vector3 {
  const x = q[o], y = q[o + 1], z = q[o + 2], w = q[o + 3];
  // rotation matrix rows
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  const r00 = 1 - 2 * (yy + zz), r01 = 2 * (xy - wz), r02 = 2 * (xz + wy);
  const r10 = 2 * (xy + wz), r11 = 1 - 2 * (xx + zz), r12 = 2 * (yz - wx);
  const r20 = 2 * (xz - wy), r21 = 2 * (yz + wx), r22 = 1 - 2 * (xx + yy);
  return out.set(
    Math.abs(r00) * hx + Math.abs(r01) * hy + Math.abs(r02) * hz,
    Math.abs(r10) * hx + Math.abs(r11) * hy + Math.abs(r12) * hz,
    Math.abs(r20) * hx + Math.abs(r21) * hy + Math.abs(r22) * hz,
  );
}
