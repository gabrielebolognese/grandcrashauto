import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { COLLAPSE } from './config';
import { S_FALLING, type Structure } from './Structure';

export const P_HINGE = 0, P_FREE = 1, P_LANDED = 2, P_DONE = 3;
export const MAXS = 16;

const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();

/**
 * One falling block (D03): a set of segments moving as one rigid transform x' = Q·x + T.
 *  - hinge (both modes): rotation θ about a horizontal axis through `pivot` (the block's fall-side bottom edge), a rod
 *    about its base: θ'' = (3 g / 2 L) sin(θ + tilt0) − c θ' (tilt0 = the imperfection that starts it; θ starts at 0 so
 *    the lean grows out of vertical), plus a vertical `drop` of `gap` m (the block falls onto the stump first);
 *  - free (rigid mode, slice B): the block is a Rapier body, the transform comes from its pose.
 * Ground samples (≤ 16 member boxes spread along the block) end a kinematic fall; the system owns the landing show.
 */
export class Toppler {
  serial = 0;
  st: Structure | null = null;
  /** Segment indices moving with this block. */
  readonly members: number[] = [];
  readonly pivot = new THREE.Vector3();
  readonly axis = new THREE.Vector3(1, 0, 0);
  readonly dir = new THREE.Vector3(0, 0, 1);
  theta = 0;
  omega = 0;
  tilt0 = 0;
  /** Angle of the CoM lever from vertical at rest (0 = a tower over its pivot, π/2 = a span hanging off its pier). */
  phi0 = 0;
  drop = 0;
  dropV = 0;
  gap = 0;
  /** Rod length (pivot → top), farthest member point (tip radius), mass (kg), height above the pivot. */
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
  // ground samples
  ns = 0;
  readonly sI = new Int32Array(MAXS);
  readonly sR = new Float32Array(MAXS);
  readonly sGx = new Float64Array(MAXS);
  readonly sGz = new Float64Array(MAXS);
  readonly sG = new Float64Array(MAXS);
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
  /** Seconds in contact with something solid during the last sweep. */
  touching = false;
  /** Rigid mode (slice B). */
  body: RAPIER.RigidBody | null = null;
  slot = -1;

  constructor() {
    this.subject.name = 'collapse-subject';
  }

  /** Reset for a new fall. */
  begin(serial: number, st: Structure | null): void {
    this.serial = serial;
    this.st = st;
    this.members.length = 0;
    this.theta = this.omega = this.tilt0 = this.phi0 = 0;
    this.drop = this.dropV = this.gap = 0;
    this.phase = P_HINGE;
    this.mode = 'kinematic';
    this.dropOnly = false;
    this.t = 0;
    this.ns = 0;
    this.crushT = 0;
    this.boomed = false;
    this.stumpHit = false;
    this.chainN = 1;
    this.tipSpeed = 0;
    this.touching = false;
    this.body = null;
    this.slot = -1;
    this.Qp.identity();
    this.Qc.identity();
    this.Q.identity();
    this.Tp.set(0, 0, 0);
    this.Tc.set(0, 0, 0);
    this.T.set(0, 0, 0);
  }

  /** Set the fall dynamics from the geometry (call after members / pivot / dir are set). */
  setup(tilt0: number, omega0: number): void {
    const C = COLLAPSE;
    this.axis.set(this.dir.z, 0, -this.dir.x).normalize();
    const L = Math.max(1, this.L);
    this.g = Math.max(0.1, C.g) * (1 + Math.max(0, L - C.giantFrom) / Math.max(1, C.giantPer));
    this.damp = Math.max(0, C.damping) * Math.min(1, Math.max(1, C.dampRef) / L);
    this.cap = Math.max(0.05, (C.omegaCapDeg * Math.PI) / 180);
    this.tilt0 = this.dropOnly ? 0 : tilt0;
    this.omega = this.dropOnly ? 0 : Math.min(this.cap, Math.max(0, omega0));
    this.pickSamples();
    this.compose(this.Qc, this.Tc);
    this.Qp.copy(this.Qc);
    this.Tp.copy(this.Tc);
  }

  /** Up to MAXS members spread along the block (by distance from the pivot), the farthest always included. */
  private pickSamples(): void {
    const st = this.st;
    const m = this.members;
    this.ns = 0;
    if (!st || !m.length) return;
    const tmp = sortTmp;
    tmp.length = 0;
    for (const i of m) {
      const d = Math.hypot(st.rx[i] - this.pivot.x, st.ry[i] - this.pivot.y, st.rz[i] - this.pivot.z);
      // integer key: distance in 1/16 m, segment index in the low 12 bits
      tmp.push(Math.floor(d * 16) * 4096 + (i & 4095));
    }
    tmp.sort((a, b) => a - b);
    const n = Math.min(MAXS, Math.max(1, Math.round(COLLAPSE.samples)), tmp.length);
    for (let k = 0; k < n; k++) {
      // k = n-1 → the farthest; spread the rest evenly
      const j = n === 1 ? tmp.length - 1 : Math.round((k / (n - 1)) * (tmp.length - 1));
      const v = tmp[j];
      this.sI[k] = v % 4096;
      this.sR[k] = Math.floor(v / 4096) / 16;
      this.sGx[k] = Infinity;
      this.sGz[k] = Infinity;
      this.sG[k] = -Infinity;
    }
    this.ns = n;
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

  /** Vertical half extent of member i's box under rotation Q. */
  vHalf(i: number, Q: THREE.Quaternion): number {
    const st = this.st!;
    this.quatOf(i, Q, _q2);
    const x = _q2.x, y = _q2.y, z = _q2.z, w = _q2.w;
    const r10 = 2 * (x * y + w * z), r11 = 1 - 2 * (x * x + z * z), r12 = 2 * (y * z - w * x);
    return Math.abs(r10) * st.hx[i] + Math.abs(r11) * st.hy[i] + Math.abs(r12) * st.hz[i];
  }

  /**
   * Ground contact of the samples (kinematic): returns the sample index whose box bottom reached the ground (beyond
   * 30 % of the block from the pivot), or -1. ground(x, z) is LOCAL; heights are cached per sample until it moved.
   */
  contact(ground: (x: number, z: number) => number): number {
    const refresh = Math.max(0.5, COLLAPSE.groundRefresh);
    const minR = 0.3 * this.L;
    let hit = -1;
    let deepest = 0;
    for (let k = 0; k < this.ns; k++) {
      if (this.sR[k] < minR && !this.dropOnly) continue;
      const i = this.sI[k];
      this.pointOf(i, this.Qc, this.Tc, _v2);
      const bottom = _v2.y - this.vHalf(i, this.Qc);
      if (Math.abs(_v2.x - this.sGx[k]) > refresh || Math.abs(_v2.z - this.sGz[k]) > refresh) {
        this.sGx[k] = _v2.x;
        this.sGz[k] = _v2.z;
        let g = 0;
        try {
          g = ground(_v2.x, _v2.z);
        } catch {
          g = 0;
        }
        this.sG[k] = Number.isFinite(g) ? g : 0;
      }
      const pen = this.sG[k] - bottom;
      if (pen >= -0.05 && pen + 1 > deepest) {
        deepest = pen + 1;
        hit = k;
      }
    }
    return hit;
  }

  /** The tip: the farthest sample's centre now (LOCAL) → this.tip. */
  updateTip(): void {
    if (!this.ns) return;
    this.pointOf(this.sI[this.ns - 1], this.Qc, this.Tc, this.tip);
  }

  /** Kinetic energy now (MJ): rotation about the pivot (rod) + the drop. */
  energyMJ(): number {
    const I = (this.mass * this.L * this.L) / 3;
    return (0.5 * I * this.omega * this.omega + 0.5 * this.mass * this.dropV * this.dropV) / 1e6;
  }

  /**
   * Floating origin: rest and current coordinates both move by -d, so x' = Q x + T becomes T + (Q d − d) (the hinge
   * rotates about a horizontal axis: Q d ≠ d).
   */
  shift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
    shiftT(this.Tp, this.Qp, dx, dz);
    shiftT(this.Tc, this.Qc, dx, dz);
    shiftT(this.T, this.Q, dx, dz);
    this.tip.x -= dx;
    this.tip.z -= dz;
    for (let k = 0; k < this.ns; k++) {
      this.sGx[k] -= dx;
      this.sGz[k] -= dz;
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
    return t < 90 ? t : -1;
  }
}

const sortTmp: number[] = [];

function shiftT(T: THREE.Vector3, Q: THREE.Quaternion, dx: number, dz: number): void {
  _v.set(dx, 0, dz).applyQuaternion(Q);
  T.x += _v.x - dx;
  T.y += _v.y;
  T.z += _v.z - dz;
}
