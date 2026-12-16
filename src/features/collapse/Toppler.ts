import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { DebrisLook } from '../damage/types';
import { COLLAPSE } from './config';
import { S_FALLING, type Structure } from './Structure';
import { len3 } from '../../core/math';

export const P_HINGE = 0, P_FREE = 1, P_LANDED = 2, P_DONE = 3;
/** Boxes per block: ground samples, sweep probes and the rigid body's cuboids. */
export const MAXB = 16;

const _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();

/** What a block moves when it is not a D03 structure (D02 buildings: the chunks above the failed slab). */
export interface BlockSink {
  /** Still the same object (a pooled building may be released and reused). */
  alive(): boolean;
  /** This frame's block transform (LOCAL, x' = Q x + T). */
  setBlock(Q: THREE.Quaternion, T: THREE.Vector3): void;
  /** The block hit the ground (cancelled = restore / release: just drop the state). */
  landed(t: Toppler, cancelled: boolean): void;
  /** D01 sourceRef of its own pieces (its own crush never hits itself). */
  readonly ref: unknown;
  readonly kind: string;
  readonly look: DebrisLook;
  readonly color?: number;
}

/**
 * One falling block (D03): segments (or a D02 stack) moving as one rigid transform x' = Q·x + T.
 *  - hinge: rotation θ about a horizontal axis through `pivot` (the block's fall-side bottom edge or its support's
 *    edge), a rod about its base: θ'' = (3 g / 2 L) sin(φ0 + θ + tilt0) − c θ' (φ0 = the CoM lever's angle from
 *    vertical, tilt0 = the imperfection that starts it; θ starts at 0 so the lean grows out of vertical), plus a
 *    vertical `drop` of `gap` m (the block falls onto its stump first);
 *  - rigid (≤ 120 m near the player): the same hinge drives a kinematic Rapier body until `releaseDeg`, then the body
 *    turns dynamic and collides for real; the transform is read back from its pose.
 * Up to 16 rest boxes cover the block: ground samples (a kinematic fall ends when one reaches the ground beyond 30 %
 * of the block from the pivot), sweep probes (crush what it passes through) and the rigid body's cuboids.
 */
export class Toppler {
  serial = 0;
  st: Structure | null = null;
  sink: BlockSink | null = null;
  /** Segment indices moving with this block (structures). */
  readonly members: number[] = [];
  readonly pivot = new THREE.Vector3();
  readonly axis = new THREE.Vector3(1, 0, 0);
  readonly dir = new THREE.Vector3(0, 0, 1);
  theta = 0;
  omega = 0;
  tilt0 = 0;
  /** Angle of the CoM lever from vertical at rest (0 = a tower over its pivot, π/2 = a span hanging off its pier). */
  phi0 = 0;
  /** The same angle unclamped (< 0: the CoM is behind the hinge; rigid blocks release only past it). */
  phiRaw = 0;
  drop = 0;
  dropV = 0;
  gap = 0;
  /** Rod length (2 × CoM lever), farthest box point from the pivot (tip radius), mass (kg). */
  L = 1;
  tipR = 1;
  mass = 1;
  g = 9.81;
  damp = 0.05;
  cap = 1;
  phase = P_HINGE;
  mode: 'kinematic' | 'rigid' = 'kinematic';
  /** Vertical drop only (balanced failure): no rotation, crumbles on landing. */
  dropOnly = false;
  t = 0;
  /** Transform: previous / current fixed step, and the interpolated one written this frame. */
  readonly Qp = new THREE.Quaternion();
  readonly Tp = new THREE.Vector3();
  readonly Qc = new THREE.Quaternion();
  readonly Tc = new THREE.Vector3();
  readonly Q = new THREE.Quaternion();
  readonly T = new THREE.Vector3();
  // ── boxes (rest pose, LOCAL) ──
  nb = 0;
  readonly bx = new Float64Array(MAXB);
  readonly by = new Float64Array(MAXB);
  readonly bz = new Float64Array(MAXB);
  readonly bh = new Float32Array(MAXB * 3);
  readonly bq = new Float32Array(MAXB * 4);
  readonly bR = new Float32Array(MAXB);
  readonly bm = new Float32Array(MAXB);
  readonly bGx = new Float64Array(MAXB);
  readonly bGz = new Float64Array(MAXB);
  readonly bG = new Float64Array(MAXB);
  /** Index of the box whose centre is the farthest from the pivot (the tip). */
  tipBox = 0;
  crushT = 0;
  boomed = false;
  stumpHit = false;
  /** Domino chain link (1 = the first fall). */
  chainN = 1;
  /** Director subject at the tip (top-level object, shifted by core). */
  readonly subject = new THREE.Object3D();
  /** Tip speed (m/s) and position (LOCAL) after the last step. */
  tipSpeed = 0;
  readonly tip = new THREE.Vector3();
  /** Height (m) of the falling block above its pivot (slow-mo, director). */
  height = 0;
  /** Something solid was in the way during the last sweep. */
  touching = false;
  // ── rigid ──
  body: RAPIER.RigidBody | null = null;
  readonly cols: number[] = [];
  /** Release angle (rad): past it the body is dynamic. */
  releaseAt = 0.5;
  freeT = 0;
  settleT = 0;
  lastHitT = -1;
  /** A forced landing reason for the system (rigid: ground hit / settled / timeout). */
  landNow = false;

  constructor() {
    this.subject.name = 'collapse-subject';
  }

  /** Reset for a new fall. */
  begin(serial: number, st: Structure | null, sink: BlockSink | null = null): void {
    this.serial = serial;
    this.st = st;
    this.sink = sink;
    this.members.length = 0;
    this.theta = this.omega = this.tilt0 = this.phi0 = this.phiRaw = 0;
    this.drop = this.dropV = this.gap = 0;
    this.phase = P_HINGE;
    this.mode = 'kinematic';
    this.dropOnly = false;
    this.t = 0;
    this.nb = 0;
    this.tipBox = 0;
    this.crushT = 0;
    this.boomed = false;
    this.stumpHit = false;
    this.chainN = 1;
    this.tipSpeed = 0;
    this.touching = false;
    this.body = null;
    this.cols.length = 0;
    this.freeT = 0;
    this.settleT = 0;
    this.lastHitT = -1;
    this.landNow = false;
    this.Qp.identity();
    this.Qc.identity();
    this.Q.identity();
    this.Tp.set(0, 0, 0);
    this.Tc.set(0, 0, 0);
    this.T.set(0, 0, 0);
  }

  /** Add a rest box (LOCAL centre, half, rotation; null = identity). Returns false when full. */
  addBox(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, q: THREE.Quaternion | null, mass: number): boolean {
    if (this.nb >= MAXB) return false;
    const k = this.nb++;
    this.bx[k] = cx;
    this.by[k] = cy;
    this.bz[k] = cz;
    this.bh[k * 3] = Math.max(0.05, hx);
    this.bh[k * 3 + 1] = Math.max(0.05, hy);
    this.bh[k * 3 + 2] = Math.max(0.05, hz);
    const o = k * 4;
    this.bq[o] = q ? q.x : 0;
    this.bq[o + 1] = q ? q.y : 0;
    this.bq[o + 2] = q ? q.z : 0;
    this.bq[o + 3] = q ? q.w : 1;
    this.bm[k] = Math.max(1, mass);
    return true;
  }

  /** Boxes from the members (≤ 16: one each, exact; more: consecutive groups by distance from the pivot, AABBs). */
  boxesFromMembers(): void {
    const st = this.st;
    const m = this.members;
    this.nb = 0;
    if (!st || !m.length) return;
    if (m.length <= MAXB) {
      for (const i of m) {
        const o = i * 4;
        _q2.set(st.rq[o], st.rq[o + 1], st.rq[o + 2], st.rq[o + 3]);
        this.addBox(st.rx[i], st.ry[i], st.rz[i], st.hx[i], st.hy[i], st.hz[i], _q2, st.mass[i]);
      }
      return;
    }
    const tmp = sortTmp;
    tmp.length = 0;
    for (const i of m) {
      const d = len3(st.rx[i] - this.pivot.x, st.ry[i] - this.pivot.y, st.rz[i] - this.pivot.z);
      // integer key: distance in 1/16 m, segment index in the low 12 bits
      tmp.push(Math.floor(d * 16) * 4096 + (i & 4095));
    }
    tmp.sort((a, b) => a - b);
    const groupsN = MAXB;
    for (let gI = 0; gI < groupsN; gI++) {
      const a = Math.floor((gI * tmp.length) / groupsN), b = Math.floor(((gI + 1) * tmp.length) / groupsN);
      if (b <= a) continue;
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity, mass = 0;
      for (let j = a; j < b; j++) {
        const i = tmp[j] % 4096;
        x0 = Math.min(x0, st.rx[i] - st.ax[i]);
        x1 = Math.max(x1, st.rx[i] + st.ax[i]);
        y0 = Math.min(y0, st.ry[i] - st.ay[i]);
        y1 = Math.max(y1, st.ry[i] + st.ay[i]);
        z0 = Math.min(z0, st.rz[i] - st.az[i]);
        z1 = Math.max(z1, st.rz[i] + st.az[i]);
        mass += st.mass[i];
      }
      this.addBox((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2, (x1 - x0) / 2, (y1 - y0) / 2, (z1 - z0) / 2, null, mass);
    }
  }

  /** Set the fall dynamics from the geometry (after boxes / pivot / dir / L / phi0 are set). */
  setup(tilt0: number, omega0: number): void {
    const C = COLLAPSE;
    this.axis.set(this.dir.z, 0, -this.dir.x).normalize();
    const L = Math.max(1, this.L);
    this.g = Math.max(0.1, C.g) * (1 + Math.max(0, L - C.giantFrom) / Math.max(1, C.giantPer));
    this.damp = Math.max(0, C.damping) * Math.min(1, Math.max(1, C.dampRef) / L);
    this.cap = Math.max(0.05, (C.omegaCapDeg * Math.PI) / 180);
    this.tilt0 = this.dropOnly ? 0 : tilt0;
    this.omega = this.dropOnly ? 0 : Math.min(this.cap, Math.max(0, omega0));
    let far = -1;
    for (let k = 0; k < this.nb; k++) {
      const r = len3(this.bx[k] - this.pivot.x, this.by[k] - this.pivot.y, this.bz[k] - this.pivot.z);
      this.bR[k] = r;
      this.bGx[k] = Infinity;
      this.bGz[k] = Infinity;
      this.bG[k] = -Infinity;
      if (r > far) {
        far = r;
        this.tipBox = k;
      }
    }
    this.compose(this.Qc, this.Tc);
    this.Qp.copy(this.Qc);
    this.Tp.copy(this.Tc);
  }

  /** Current hinge transform (θ, drop) → (Q, T). */
  compose(Q: THREE.Quaternion, T: THREE.Vector3): void {
    Q.setFromAxisAngle(this.axis, this.theta);
    // T = p' − Q p, p' = pivot − (0, drop, 0)
    _v.copy(this.pivot).applyQuaternion(Q);
    T.set(this.pivot.x - _v.x, this.pivot.y - this.drop - _v.y, this.pivot.z - _v.z);
  }

  /** One fixed step of the hinge (kinematic, or the rigid block's hinged phase). Returns true when the drop just landed. */
  stepHinge(dt: number): boolean {
    this.t += dt;
    this.Qp.copy(this.Qc);
    this.Tp.copy(this.Tc);
    let stump = false;
    if (!this.dropOnly) {
      const k = (3 * this.g) / (2 * Math.max(1, this.L));
      const a = k * Math.sin(this.phi0 + this.theta + this.tilt0) - this.damp * this.omega;
      this.omega = Math.min(this.cap, this.omega + a * dt);
      this.theta += this.omega * dt;
    }
    if (this.drop < this.gap) {
      this.dropV += this.g * dt;
      this.drop += this.dropV * dt;
      if (this.drop >= this.gap) {
        this.drop = this.gap;
        // the block slams onto the stump: part of the drop speed turns into rotation
        if (!this.dropOnly) this.omega = Math.min(this.cap, this.omega + (this.dropV * 0.25) / Math.max(1, this.L));
        this.dropV = 0;
        stump = !this.stumpHit;
        this.stumpHit = true;
      }
    }
    this.compose(this.Qc, this.Tc);
    this.tipSpeed = this.omega * this.tipR + this.dropV;
    return stump;
  }

  /** Rigid free phase: the body's pose (origin = the rest pivot) → (Qc, Tc). */
  readBody(): void {
    const b = this.body;
    if (!b) return;
    this.Qp.copy(this.Qc);
    this.Tp.copy(this.Tc);
    const r = b.rotation(), p = b.translation();
    this.Qc.set(r.x, r.y, r.z, r.w);
    _v.copy(this.pivot).applyQuaternion(this.Qc);
    this.Tc.set(p.x - _v.x, p.y - _v.y, p.z - _v.z);
    const lv = b.linvel(), av = b.angvel();
    this.tipSpeed = len3(lv.x, lv.y, lv.z) + len3(av.x, av.y, av.z) * this.tipR;
  }

  /** Interpolated transform for this frame → (Q, T). */
  interpolate(alpha: number): void {
    this.Q.slerpQuaternions(this.Qp, this.Qc, alpha);
    this.T.lerpVectors(this.Tp, this.Tc, alpha);
  }

  /** Member i's current centre with transform (Q, T) → out. */
  pointOf(i: number, Q: THREE.Quaternion, T: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const st = this.st!;
    return out.set(st.rx[i], st.ry[i], st.rz[i]).applyQuaternion(Q).add(T);
  }

  /** Rotation of member i with transform Q → out. */
  quatOf(i: number, Q: THREE.Quaternion, out: THREE.Quaternion): THREE.Quaternion {
    const st = this.st!;
    const o = i * 4;
    return out.set(st.rq[o], st.rq[o + 1], st.rq[o + 2], st.rq[o + 3]).premultiply(Q);
  }

  /** Box k's current centre with transform (Q, T) → out. */
  boxPoint(k: number, Q: THREE.Quaternion, T: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.bx[k], this.by[k], this.bz[k]).applyQuaternion(Q).add(T);
  }

  /** Vertical half extent of box k under rotation Q. */
  boxVHalf(k: number, Q: THREE.Quaternion): number {
    const o = k * 4;
    _q2.set(this.bq[o], this.bq[o + 1], this.bq[o + 2], this.bq[o + 3]).premultiply(Q);
    const x = _q2.x, y = _q2.y, z = _q2.z, w = _q2.w;
    const r10 = 2 * (x * y + w * z), r11 = 1 - 2 * (x * x + z * z), r12 = 2 * (y * z - w * x);
    return Math.abs(r10) * this.bh[k * 3] + Math.abs(r11) * this.bh[k * 3 + 1] + Math.abs(r12) * this.bh[k * 3 + 2];
  }

  /** Largest half extent of box k (sweep probe radius). */
  boxSize(k: number): number {
    return Math.max(this.bh[k * 3], this.bh[k * 3 + 1], this.bh[k * 3 + 2]);
  }

  /**
   * Ground contact of the boxes: returns the box whose bottom reached the ground (beyond 30 % of the block from the
   * pivot unless it is a drop), or -1. ground(x, z) is LOCAL; heights are cached per box until it moved.
   */
  contact(ground: (x: number, z: number) => number): number {
    const refresh = Math.max(0.5, COLLAPSE.groundRefresh);
    const minR = this.dropOnly ? -1 : 0.3 * this.L;
    let hit = -1;
    let deepest = 0;
    for (let k = 0; k < this.nb; k++) {
      if (this.bR[k] < minR) continue;
      this.boxPoint(k, this.Qc, this.Tc, _v2);
      const bottom = _v2.y - this.boxVHalf(k, this.Qc);
      if (Math.abs(_v2.x - this.bGx[k]) > refresh || Math.abs(_v2.z - this.bGz[k]) > refresh) {
        this.bGx[k] = _v2.x;
        this.bGz[k] = _v2.z;
        let g = 0;
        try {
          g = ground(_v2.x, _v2.z);
        } catch {
          g = 0;
        }
        this.bG[k] = Number.isFinite(g) ? g : 0;
      }
      const pen = this.bG[k] - bottom;
      if (pen >= -0.05 && pen + 1 > deepest) {
        deepest = pen + 1;
        hit = k;
      }
    }
    return hit;
  }

  /** The tip box's centre now (LOCAL) → this.tip. */
  updateTip(): void {
    if (!this.nb) return;
    this.boxPoint(this.tipBox, this.Qc, this.Tc, this.tip);
  }

  /** Kinetic energy now (MJ): rotation about the pivot (rod) + the drop (rigid: from the tip speed). */
  energyMJ(): number {
    if (this.mode === 'rigid' && this.phase === P_FREE) {
      const v = this.tipSpeed * 0.5;
      return (0.5 * this.mass * v * v) / 1e6;
    }
    const I = (this.mass * this.L * this.L) / 3;
    return (0.5 * I * this.omega * this.omega + 0.5 * this.mass * this.dropV * this.dropV) / 1e6;
  }

  /**
   * Floating origin: rest and current coordinates both move by -d, so x' = Q x + T becomes T + (Q d − d) (the hinge
   * rotates about a horizontal axis: Q d ≠ d). Rigid bodies are moved by core.
   */
  shift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
    shiftT(this.Tp, this.Qp, dx, dz);
    shiftT(this.Tc, this.Qc, dx, dz);
    shiftT(this.T, this.Q, dx, dz);
    this.tip.x -= dx;
    this.tip.z -= dz;
    for (let k = 0; k < this.nb; k++) {
      this.bx[k] -= dx;
      this.bz[k] -= dz;
      this.bGx[k] -= dx;
      this.bGz[k] -= dz;
    }
  }

  /** Every member is marked falling with this block's serial. */
  claim(): void {
    const st = this.st;
    if (!st) return;
    for (const i of this.members) {
      st.state[i] = S_FALLING;
      st.block[i] = this.serial;
    }
  }

  /**
   * Dry run of the hinge from the current state until the tip reaches `groundY` (LOCAL, a flat estimate): seconds,
   * -1 if it never does within 90 s (the director's predicted impact).
   */
  predict(groundY: number): number {
    if (this.dropOnly) return Math.sqrt((2 * Math.max(0.1, this.gap - this.drop)) / this.g);
    const k = (3 * this.g) / (2 * Math.max(1, this.L));
    let th = this.theta, w = this.omega, t = 0;
    const dt = 1 / 30;
    const h = this.pivot.y - this.drop - groundY;
    // the tip's angle from vertical reaches the ground line (a flat estimate)
    const end = Math.PI / 2 + Math.asin(Math.max(-1, Math.min(1, h / Math.max(1, this.tipR)))) - this.phi0;
    while (th < end && t < 90) {
      w = Math.min(this.cap, w + (k * Math.sin(this.phi0 + th + this.tilt0) - this.damp * w) * dt);
      th += w * dt;
      t += dt;
    }
    return t < 90 ? t + Math.sqrt((2 * Math.max(0, this.gap - this.drop)) / this.g) : -1;
  }
}

const sortTmp: number[] = [];

function shiftT(T: THREE.Vector3, Q: THREE.Quaternion, dx: number, dz: number): void {
  _v.set(dx, 0, dz).applyQuaternion(Q);
  T.x += _v.x - dx;
  T.y += _v.y;
  T.z += _v.z - dz;
}
