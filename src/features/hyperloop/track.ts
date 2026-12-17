import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { LOOP } from './config';
import { lineY, type LoopLine } from './gen';

/**
 * Y09 · Runtime state of a line (sections, pylons, pods, cascades) and the pod track maths (ABSOLUTE doubles).
 * Section k spans s ∈ [k·secLen, (k+1)·secLen]; pylon k stands at s = k·secLen. Section state: 0 intact,
 * 1 shattered (glass gone, ribs + deck stay: pods still run), 2 gap (gone: pods fly out).
 */

export type PodMode = 'run' | 'dwell' | 'brake' | 'stuck' | 'fly' | 'slide' | 'wreck' | 'sunk';

export class Pod {
  /** 1..pods within its line (stable). */
  readonly no: number;
  /** Travel direction: +1 = A → B (right-hand track), −1 = B → A. */
  d: 1 | -1 = 1;
  s = 0;
  v = 0;
  mode: PodMode = 'run';
  t = 0;
  /** Scheduled cascade brake: seconds until it bites (−1 = none) and its decel. */
  brakeIn = -1;
  brakeDecel = 0;
  /** Ridden: express to the terminus, the rider's brake. */
  rider = false;
  riderBrake = false;
  // free flight (ABSOLUTE)
  px = 0;
  py = 0;
  pz = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  readonly q = new THREE.Quaternion();
  /** Tumble (rad/s about pod X / Y / Z). */
  wx = 0;
  wy = 0;
  wz = 0;
  hitT = 0;
  bounces = 0;
  fromX = 0;
  fromZ = 0;
  /** Horizontal metres from the escape point (max so far). */
  flown = 0;
  escapeV = 0;
  age = 0;
  body: RAPIER.RigidBody | null = null;
  /** BatchedMesh instance id (pods own fixed ids) */
  inst = -1;
  /** Last gouge point (ABSOLUTE) while sliding. */
  gx = NaN;
  gz = NaN;
  gy = 0;
  /** Whoosh played for the current close pass. */
  heard = false;

  constructor(
    readonly line: LineRT,
    no: number,
  ) {
    this.no = no;
  }

  get free(): boolean {
    return this.mode === 'fly' || this.mode === 'slide' || this.mode === 'wreck' || this.mode === 'sunk';
  }

  get escaped(): boolean {
    return this.free;
  }

  get speed(): number {
    return this.free ? Math.sqrt(this.vx * this.vx + this.vy * this.vy + this.vz * this.vz) : this.v;
  }
}

export interface Cascade {
  /** Break point (arc length) and the per-side reach (m) / current front (m). */
  s0: number;
  reach: [number, number];
  front: number;
  done: [boolean, boolean];
}

export class LineRT {
  ready = false;
  readonly sec: Uint8Array;
  readonly crack: Float32Array;
  readonly pyl: Uint8Array;
  readonly pods: Pod[] = [];
  readonly cascades: Cascade[] = [];
  /** Tube instance index per section in the near window (−1 = not drawn). */
  readonly inst: Int32Array;
  /** Pending shatter queue (section indices, in front order). */
  readonly queue: number[] = [];
  damaged = false;
  breaks = 0;
  shattered = 0;

  constructor(readonly L: LoopLine) {
    this.sec = new Uint8Array(L.n);
    this.crack = new Float32Array(L.n);
    this.pyl = new Uint8Array(L.n + 1);
    this.inst = new Int32Array(L.n).fill(-1);
  }

  /** Repair everything (sections, pylons, cascades). Pods are re-seeded by the system. */
  repair(): void {
    this.sec.fill(0);
    this.crack.fill(0);
    this.pyl.fill(0);
    this.cascades.length = 0;
    this.queue.length = 0;
    this.damaged = false;
    this.breaks = 0;
    this.shattered = 0;
  }

  /** Leg (between two stations) containing section k: [sMin, sMax] in metres. */
  leg(k: number, out: [number, number]): [number, number] {
    const st = this.L.stations;
    let a = 0, b = this.L.n;
    for (const ks of st) {
      if (ks <= k && ks > a) a = ks;
      if (ks > k && ks < b) b = ks;
    }
    out[0] = a * this.L.secLen;
    out[1] = b * this.L.secLen;
    return out;
  }
}

// ─────────────────────────────── trip schedule ───────────────────────────────

/** Stop point of a pod centre at the terminus (m in from the line end). */
export const STOP_IN = 40;

/** One terminus-to-terminus trip: duration of the moving part (s). */
export function tripTime(len: number): number {
  const D = Math.max(1, len - 2 * STOP_IN);
  const a = LOOP.accel, b = LOOP.decel, V = LOOP.vmax;
  const da = (V * V) / (2 * a), db = (V * V) / (2 * b);
  if (da + db <= D) return V / a + V / b + (D - da - db) / V;
  const vp = Math.sqrt((2 * D * a * b) / (a + b));
  return vp / a + vp / b;
}

/** Position / speed `t` s into a trip (s from the start terminus, 0..D), or dwell when t ≥ trip. */
export function tripState(len: number, t: number, out: { s: number; v: number; dwell: number }): { s: number; v: number; dwell: number } {
  const D = Math.max(1, len - 2 * STOP_IN);
  const a = LOOP.accel, b = LOOP.decel;
  let V = LOOP.vmax;
  const da0 = (V * V) / (2 * a), db0 = (V * V) / (2 * b);
  if (da0 + db0 > D) V = Math.sqrt((2 * D * a * b) / (a + b));
  const ta = V / a, tb = V / b;
  const da = (V * V) / (2 * a), db = (V * V) / (2 * b);
  const tc = Math.max(0, (D - da - db) / V);
  out.dwell = 0;
  if (t < ta) {
    out.s = 0.5 * a * t * t;
    out.v = a * t;
  } else if (t < ta + tc) {
    out.s = da + V * (t - ta);
    out.v = V;
  } else if (t < ta + tc + tb) {
    const u = t - ta - tc;
    out.s = da + V * tc + V * u - 0.5 * b * u * u;
    out.v = V - b * u;
  } else {
    out.s = D;
    out.v = 0;
    out.dwell = t - (ta + tc + tb);
  }
  return out;
}

const _ts = { s: 0, v: 0, dwell: 0 };

/** Place every pod of the line evenly over the round trip (A → B, dwell, B → A, dwell). */
export function seedPods(rt: LineRT): void {
  const L = rt.L;
  const T1 = tripTime(L.len) + LOOP.dwell;
  const n = Math.max(2, Math.round(LOOP.pods / 2) * 2);
  while (rt.pods.length < n) rt.pods.push(new Pod(rt, rt.pods.length + 1));
  rt.pods.length = n;
  for (let i = 0; i < n; i++) {
    const p = rt.pods[i];
    const ph = (i / n) * 2 * T1;
    const d: 1 | -1 = ph < T1 ? 1 : -1;
    const t = ph < T1 ? ph : ph - T1;
    tripState(L.len, t, _ts);
    p.d = d;
    p.s = d > 0 ? STOP_IN + _ts.s : L.len - STOP_IN - _ts.s;
    p.v = _ts.v;
    p.mode = _ts.dwell > 0 ? 'dwell' : 'run';
    p.t = _ts.dwell > 0 ? Math.max(1, LOOP.dwell - _ts.dwell) : 0;
    if (p.mode === 'dwell') p.d = d > 0 ? -1 : 1; // arrived: the next trip goes back
    p.brakeIn = -1;
    p.rider = false;
    p.riderBrake = false;
    p.bounces = 0;
    p.flown = 0;
    p.age = 0;
  }
}

// ─────────────────────────────── track pose ───────────────────────────────

const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _u = new THREE.Vector3();
const _m = new THREE.Matrix4();

/** ABSOLUTE centre of a pod on its track (pod not free). out.y included. */
export function trackPos(L: LoopLine, s: number, d: 1 | -1, out: { x: number; y: number; z: number }): { x: number; y: number; z: number } {
  const lat = LOOP.trackX * d; // right of travel: + right of A→B when d = +1
  out.x = L.ax + L.dx * s + -L.dz * lat;
  out.z = L.az + L.dz * s + L.dx * lat;
  out.y = lineY(L, s) - LOOP.trackY;
  return out;
}

/** Unit travel direction (with the profile slope) into out. */
export function trackDir(L: LoopLine, s: number, d: 1 | -1, out: THREE.Vector3): THREE.Vector3 {
  const h = 6;
  const dy = (lineY(L, s + h) - lineY(L, s - h)) / (2 * h);
  return out.set(L.dx * d, dy * d, L.dz * d).normalize();
}

/** Orientation whose +Z = dir (up ≈ world up). */
export function quatFromDir(dir: THREE.Vector3, out: THREE.Quaternion, roll = 0): THREE.Quaternion {
  _f.copy(dir).normalize();
  _u.set(0, 1, 0);
  // +X = left = up × forward (conventions: cars' LEFT side is +X)
  _r.crossVectors(_u, _f);
  if (_r.lengthSq() < 1e-6) _r.set(1, 0, 0);
  _r.normalize();
  _u.crossVectors(_f, _r).normalize();
  _m.makeBasis(_r, _u, _f);
  out.setFromRotationMatrix(_m);
  if (roll !== 0) {
    _q.setFromAxisAngle(_f.set(0, 0, 1), roll);
    out.multiply(_q);
  }
  return out;
}
const _q = new THREE.Quaternion();
