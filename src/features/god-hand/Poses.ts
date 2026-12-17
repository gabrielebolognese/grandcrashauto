import * as THREE from 'three';

/**
 * T2-N04 · Hand of God: pure pose tables, the blend and the skeleton (hand-local, unit size = 1 wrist → fingertip).
 * Hand frame: origin = palm centre, +Z = toward the fingers, +Y = back of the hand (palm down faces −Y), the thumb on
 * +X for the right hand (mirror = −1 flips X: the clap's left hand). Fingers: 0 thumb, 1 index, 2 middle, 3 ring,
 * 4 pinky; 3 segments each. Params per finger: flex0, flex1, flex2 (rad, + = curl toward the palm), spread (rad about
 * the palm normal, + = toward the thumb). Then palm pitch (+ = fingers down) and roll (+ = thumb side up).
 */

export type PoseName = 'open' | 'point' | 'fist' | 'flat' | 'flick' | 'cup' | 'clap';
export const POSES: readonly PoseName[] = ['open', 'point', 'fist', 'flat', 'flick', 'cup', 'clap'];

/** 5 fingers × 4 + pitch + roll. */
export const NP = 22;
export const PITCH = 20;
export const ROLL = 21;

type F = [number, number, number, number];
const pose = (t: F, i: F, m: F, r: F, p: F, pitch: number, roll: number): Float32Array =>
  Float32Array.from([...t, ...i, ...m, ...r, ...p, pitch, roll]);

const CURL: F = [1.5, 1.7, 1.15, 0];
export const POSE_TABLE: Record<PoseName, Float32Array> = {
  open: pose([0.2, 0.15, 0.1, 0.5], [0.12, 0.14, 0.1, 0.12], [0.12, 0.14, 0.1, 0.02], [0.15, 0.16, 0.1, -0.08], [0.2, 0.18, 0.12, -0.18], 0.18, 0),
  point: pose([0.7, 0.55, 0.35, 0.15], [0.02, 0.02, 0, 0.03], CURL, [1.5, 1.7, 1.15, -0.02], [1.45, 1.6, 1.1, -0.06], 0.42, 0),
  fist: pose([0.95, 0.75, 0.5, 0.08], [1.55, 1.75, 1.2, 0.02], CURL, [1.55, 1.7, 1.15, -0.02], [1.5, 1.65, 1.1, -0.05], 0.05, 0),
  flat: pose([0.05, 0, 0, 0.3], [0, 0, 0, 0.06], [0, 0, 0, 0], [0, 0, 0, -0.05], [0, 0, 0, -0.12], 0, 0),
  flick: pose([0.95, 0.6, 0.45, 0.04], [1.15, 1.45, 0.95, 0.05], [0.3, 0.25, 0.12, 0], [0.45, 0.45, 0.3, -0.06], [0.5, 0.5, 0.35, -0.14], 0.32, 0),
  cup: pose([0.5, 0.3, 0.2, 0.35], [0.55, 0.6, 0.45, 0.08], [0.55, 0.62, 0.45, 0], [0.55, 0.6, 0.45, -0.06], [0.6, 0.6, 0.45, -0.14], 0.1, 0),
  clap: pose([0.05, 0, 0, 0.25], [0, 0.02, 0, 0.04], [0, 0.02, 0, 0], [0, 0.02, 0, -0.04], [0, 0.02, 0, -0.1], -0.1, 1.45),
};

/** Blend `cur` toward `target` (exponential, time constant tau, real seconds). */
export function blendPose(cur: Float32Array, target: Float32Array, dt: number, tau: number): void {
  const k = 1 - Math.exp(-dt / Math.max(0.01, tau / 3));
  for (let i = 0; i < NP; i++) cur[i] += (target[i] - cur[i]) * k;
}

// ── skeleton (unit hand) ──
/** Knuckle bases (right hand), segment lengths and radii per finger. */
const BASE: readonly [number, number, number][] = [
  [0.19, -0.03, -0.07],
  [0.15, 0.0, 0.22],
  [0.05, 0.012, 0.24],
  [-0.055, 0.0, 0.225],
  [-0.155, -0.012, 0.19],
];
const LEN: readonly [number, number, number][] = [
  [0.14, 0.11, 0.09],
  [0.2, 0.13, 0.1],
  [0.22, 0.14, 0.11],
  [0.2, 0.13, 0.1],
  [0.15, 0.1, 0.08],
];
const RAD = [0.052, 0.043, 0.045, 0.042, 0.036];

/** Instances per hand: palm + 15 finger segments + forearm. */
export const SEGS = 17;
export const PALM = 0;
export const ARM = 16;
/** Palm half extents (unit hand). */
export const PALM_HALF = new THREE.Vector3(0.205, 0.06, 0.235);
/** Wrist point (unit hand). */
export const WRIST = new THREE.Vector3(0, 0.02, -0.25);
export const ARM_R = 0.13;

/** One hand's local skeleton: per instance a centre, a rotation (capsule Y axis → segment), half length, radius. */
export class Skeleton {
  readonly pos: THREE.Vector3[] = [];
  readonly quat: THREE.Quaternion[] = [];
  readonly half = new Float32Array(SEGS);
  readonly rad = new Float32Array(SEGS);
  /** Fingertips (unit hand, local). */
  readonly tips: THREE.Vector3[] = [];
  private readonly thumbQ: THREE.Quaternion;
  constructor(readonly mirror: 1 | -1) {
    for (let i = 0; i < SEGS; i++) {
      this.pos.push(new THREE.Vector3());
      this.quat.push(new THREE.Quaternion());
    }
    for (let i = 0; i < 5; i++) this.tips.push(new THREE.Vector3());
    // the thumb's frame: Z along its rest direction, X = the curl axis (toward the palm centre, under it)
    const d = new THREE.Vector3(0.72 * mirror, -0.15, 0.68).normalize();
    const t = new THREE.Vector3(-0.45 * mirror, -0.8, 0.3).normalize();
    const x = new THREE.Vector3().crossVectors(d, t).normalize();
    const y = new THREE.Vector3().crossVectors(d, x).normalize();
    const m = new THREE.Matrix4().makeBasis(x, y, d);
    this.thumbQ = new THREE.Quaternion().setFromRotationMatrix(m);
    // palm (a flattened capsule standing in for the box) + forearm
    this.pos[PALM].set(0, 0, 0);
    this.quat[PALM].setFromAxisAngle(_X, Math.PI / 2);
    this.half[PALM] = PALM_HALF.z;
    this.rad[PALM] = PALM_HALF.x;
  }

  /** Pose the fingers (params p, unit hand). armDir = forearm direction (hand-local, unit), armLen (unit sizes). */
  update(p: Float32Array, armDir: THREE.Vector3, armLen: number): void {
    const m = this.mirror;
    for (let f = 0; f < 5; f++) {
      const o = f * 4;
      // base orientation: spread about the palm normal (Y), then the thumb's own frame
      _qs.setFromAxisAngle(_Y, p[o + 3] * m);
      if (f === 0) _q.copy(_qs).multiply(this.thumbQ);
      else _q.copy(_qs);
      const b = BASE[f];
      _p.set(b[0] * m, b[1], b[2]);
      const L = LEN[f];
      for (let s = 0; s < 3; s++) {
        _qf.setFromAxisAngle(_X, p[o + s]);
        _q.multiply(_qf);
        _d.set(0, 0, 1).applyQuaternion(_q);
        const i = 1 + f * 3 + s;
        this.pos[i].copy(_p).addScaledVector(_d, L[s] * 0.5);
        this.quat[i].copy(_q).multiply(_qx90);
        this.half[i] = L[s] * 0.5;
        this.rad[i] = RAD[f] * (1 - s * 0.08);
        _p.addScaledVector(_d, L[s]);
      }
      this.tips[f].copy(_p);
    }
    // forearm: from the wrist along armDir
    this.pos[ARM].copy(WRIST).addScaledVector(armDir, armLen * 0.5);
    this.quat[ARM].setFromUnitVectors(_Y, armDir);
    this.half[ARM] = armLen * 0.5;
    this.rad[ARM] = ARM_R;
  }
}

const _X = new THREE.Vector3(1, 0, 0);
const _Y = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion();
const _qs = new THREE.Quaternion();
const _qf = new THREE.Quaternion();
const _qx90 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
