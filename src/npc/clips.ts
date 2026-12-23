import * as THREE from 'three';
import { BONE, HIP_H, LIE_H, MIRROR, NUM_BONES, PARENT, PIVOTS } from './rig';
import { len2 } from '../core/math';

/**
 * Procedural animation clips for the pedestrian rig, authored in code and baked into a float texture
 * (3 texels = one 3x4 skin matrix per bone per frame) for instanced GPU skinning.
 *
 * Angle conventions (degrees, Euler order ZXY = twist first, then pitch, then roll in the parent frame):
 *  - legs:  ULeg rx < 0 swings the thigh forward, LLeg rx > 0 bends the knee, Foot rx > 0 points the toes down.
 *           Left leg out = rz > 0, right leg out = rz < 0.
 *  - arms:  UArm rx < 0 raises the arm forward, LArm rx < 0 bends the elbow. Left arm out = rz > 0, right = rz < 0.
 *           UArm ry twists the arm about its own axis (left arm: ry < 0 turns a bent forearm across the body).
 *  - spine / chest / head / pelvis: rx > 0 bends forward, ry > 0 turns left, rz > 0 leans to the character's right.
 *  - root = absolute pelvis pivot position in model space (standing: 0, HIP_H, 0).
 */

export const CLIP = {
  idle: 0,
  walk: 1,
  run: 2,
  flee: 3,
  talk: 4,
  phone: 5,
  lookAround: 6,
  armsCrossed: 7,
  sit: 8,
  sitPhone: 9,
  sitDown: 10,
  standUp: 11,
  dive: 12,
  hopL: 13,
  hopR: 14,
  stumble: 15,
  fallBack: 16,
  tumble: 17,
  relaxB: 18,
  relaxF: 19,
  lieBack: 20,
  lieFront: 21,
  getUpBack: 22,
  getUpFront: 23,
  flinch: 24,
  cheer: 25,
  clap: 26,
  jump: 27,
  sway: 28,
  // plane passengers (user request): seated reactions
  sitPanic: 29,
  sitBrace: 30,
  sitLookPX: 31,
  sitLookNX: 32,
  // part 4 (C01): heroes, fighters, skydivers, pilots, spectators
  hover: 33,
  flyFwd: 34,
  jabL: 35,
  jabR: 36,
  hook: 37,
  uppercut: 38,
  kick: 39,
  roundhouse: 40,
  charge: 41,
  fireBeam: 42,
  raiseOrb: 43,
  skydive: 44,
  flail: 45,
  sitPilot: 46,
  phoneFilm: 47,
  dance: 48,
  march: 49,
  wave: 50,
  cower: 51,
  guard: 52,
  // H01 the ki hero
  heroLand: 53,
  // H03 combos: the two-handed hammer-fist finisher
  hammer: 54,
  // H04 forms: the hovering power-up (loop) and the release at the burst (one-shot)
  powerUp: 55,
  powerBurst: 56,
  // T8-N10 Bulwark: holding the ki dome up (legs wide, arms spread up-and-out) and its last-stand kneel
  brace: 57,
  kneel: 58,
  // FR-0002 gestures of the player on foot (src/npc/gestures.ts): one-shots that start and end standing
  lookUp: 59,
  waveHi: 60,
  shrug: 61,
  duckCover: 62,
  point: 63,
  facepalm: 64,
} as const;
export type ClipId = (typeof CLIP)[keyof typeof CLIP];
export type ClipName = keyof typeof CLIP;
/** The part-4 move set (C01), in lineup order. */
export const C01_CLIPS: readonly ClipName[] = [
  'hover', 'flyFwd', 'guard', 'jabL', 'jabR', 'hook', 'uppercut', 'kick', 'roundhouse', 'charge', 'fireBeam',
  'raiseOrb', 'skydive', 'flail', 'sitPilot', 'phoneFilm', 'dance', 'march', 'wave', 'cower',
];
/** Clip id by name (-1 = unknown). */
export function clipId(name: string): number {
  return Object.prototype.hasOwnProperty.call(CLIP, name) ? (CLIP as Record<string, number>)[name] : -1;
}

export interface ClipInfo {
  name: string;
  start: number; // first texture row
  frames: number;
  fps: number;
  duration: number;
  loop: boolean;
  /** Standing origin offset (local +Z, metres at scale 1) of the pelvis at frame 0 (clip starts from a standing pose there). */
  rootStartZ: number;
  /** Local +Z offset where the character stands at the last frame (origin moves there when the clip ends). */
  rootEndZ: number;
}

/** Stride length (m per walk cycle at scale 1) — walk clip time advances at speed / stride. */
export const WALK_STRIDE = 1.36;
export const RUN_STRIDE = 2.7;
export const FLEE_STRIDE = 2.6;
/** Height of the seat surface the sit clips were authored for (the butt touches y = SEAT_H at scale 1). */
export const SEAT_H = 0.46;
/** sitDown starts / standUp ends standing this far in front of the seat (local +Z, scale 1). */
export const SIT_STAND_Z = 0.36;
/** Butt sits this far behind the bench seat centre (so the thighs rest on the seat). */
export const SIT_BACK = 0.03;

// ───────────────────────────────────────── pose ─────────────────────────────────────────
const NCH = NUM_BONES * 3 + 3 + 6; // rotations + root + 2 ankle targets (y, z, footWorldDeg)

export class Pose {
  readonly r = new Float32Array(NUM_BONES * 3);
  readonly root = new Float32Array([0, HIP_H, 0]);
  /** Optional IK ankle targets: [y, z, footWorldDeg]; NaN = not used. */
  readonly ank = new Float32Array([NaN, NaN, NaN, NaN, NaN, NaN]);

  reset(): this {
    this.r.fill(0);
    this.root[0] = 0;
    this.root[1] = HIP_H;
    this.root[2] = 0;
    this.ank.fill(NaN);
    return this;
  }
  set(b: number, x: number, y = 0, z = 0): this {
    this.r[b * 3] = x;
    this.r[b * 3 + 1] = y;
    this.r[b * 3 + 2] = z;
    return this;
  }
  add(b: number, x: number, y = 0, z = 0): this {
    this.r[b * 3] += x;
    this.r[b * 3 + 1] += y;
    this.r[b * 3 + 2] += z;
    return this;
  }
  rx(b: number): number {
    return this.r[b * 3];
  }
  setRoot(x: number, y: number, z: number): this {
    this.root[0] = x;
    this.root[1] = y;
    this.root[2] = z;
    return this;
  }
  /** IK ankle target for a leg (side 0 = left, 1 = right): ankle height y, forward z, foot world pitch (0 = flat). */
  ankle(side: 0 | 1, y: number, z: number, footDeg = 0): this {
    this.ank[side * 3] = y;
    this.ank[side * 3 + 1] = z;
    this.ank[side * 3 + 2] = footDeg;
    return this;
  }
  copy(o: Pose): this {
    this.r.set(o.r);
    this.root.set(o.root);
    this.ank.set(o.ank);
    return this;
  }
  toArray(out: Float32Array): void {
    out.set(this.r, 0);
    out.set(this.root, NUM_BONES * 3);
    out.set(this.ank, NUM_BONES * 3 + 3);
  }
  fromArray(a: Float32Array): this {
    this.r.set(a.subarray(0, NUM_BONES * 3));
    this.root.set(a.subarray(NUM_BONES * 3, NUM_BONES * 3 + 3));
    this.ank.set(a.subarray(NUM_BONES * 3 + 3, NCH));
    return this;
  }
  mirrorFrom(o: Pose): this {
    for (let b = 0; b < NUM_BONES; b++) {
      const m = MIRROR[b];
      this.r[m * 3] = o.r[b * 3];
      this.r[m * 3 + 1] = -o.r[b * 3 + 1];
      this.r[m * 3 + 2] = -o.r[b * 3 + 2];
    }
    this.root[0] = -o.root[0];
    this.root[1] = o.root[1];
    this.root[2] = o.root[2];
    this.ank[0] = o.ank[3];
    this.ank[1] = o.ank[4];
    this.ank[2] = o.ank[5];
    this.ank[3] = o.ank[0];
    this.ank[4] = o.ank[1];
    this.ank[5] = o.ank[2];
    return this;
  }
}

type PoseFn = (t: number, p: Pose) => void;

interface ClipDef {
  id: ClipId;
  name: string;
  duration: number;
  loop: boolean;
  fps: number;
  fn: PoseFn;
  rootStartZ?: number;
  rootEndZ?: number;
}

// ───────────────────────────────────────── helpers ─────────────────────────────────────────
const TAU = Math.PI * 2;
const D2R = Math.PI / 180;
const sin = Math.sin;
const cos = Math.cos;
const pos = (v: number) => (v > 0 ? v : 0);
const sstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
/** Smooth window: 0 outside [a,d], ramps up over [a,b], 1 on [b,c], ramps down over [c,d]. */
const win = (a: number, b: number, c: number, d: number, x: number) => sstep(a, b, x) * (1 - sstep(c, d, x));

const L1 = PIVOTS[BONE.ULegL][1] - PIVOTS[BONE.LLegL][1]; // thigh length
const L2 = PIVOTS[BONE.LLegL][1] - PIVOTS[BONE.FootL][1]; // shin length
const HIP_DROP = PIVOTS[0][1] - PIVOTS[BONE.ULegL][1]; // hip joint below the pelvis pivot

/** Two-link sagittal IK for the legs (degrees). Uses pose.root + pelvis pitch; writes hip/knee/foot rx. */
function solveLegIK(p: Pose): void {
  const pr = p.rx(BONE.Pelvis) * D2R;
  for (let side = 0; side < 2; side++) {
    const ay = p.ank[side * 3];
    if (Number.isNaN(ay)) continue;
    const az = p.ank[side * 3 + 1];
    const footW = p.ank[side * 3 + 2];
    // hip joint position (pelvis pitch only)
    const hy = p.root[1] - HIP_DROP * cos(pr);
    const hz = p.root[2] - HIP_DROP * sin(pr);
    const dy = ay - hy;
    const dz = az - hz;
    let D = len2(dy, dz);
    D = Math.min(L1 + L2 - 1e-4, Math.max(Math.abs(L1 - L2) + 1e-3, D));
    const cosK = (L1 * L1 + L2 * L2 - D * D) / (2 * L1 * L2);
    const k = Math.PI - Math.acos(Math.max(-1, Math.min(1, cosK)));
    const r = Math.atan2(-dz, -dy); // pitch of the hip→ankle direction (rx convention)
    const alpha = Math.atan2(L2 * sin(k), L1 + L2 * cos(k));
    const thighW = (r - alpha) / D2R;
    const kneeDeg = k / D2R;
    const ub = side === 0 ? BONE.ULegL : BONE.ULegR;
    const lb = side === 0 ? BONE.LLegL : BONE.LLegR;
    const fb = side === 0 ? BONE.FootL : BONE.FootR;
    const pelvisDeg = pr / D2R;
    p.r[ub * 3] = thighW - pelvisDeg;
    p.r[lb * 3] = kneeDeg;
    p.r[fb * 3] = footW - (thighW + kneeDeg);
  }
}

// ── forward kinematics (allocation-free: module-scope matrices; bake time AND the live CPU pose path) ──
const _local = new THREE.Matrix4();
const _rot = new THREE.Matrix4();
const _euler = new THREE.Euler();
const _world: THREE.Matrix4[] = Array.from({ length: NUM_BONES }, () => new THREE.Matrix4());
const _skin = new THREE.Matrix4();
const _v = new THREE.Vector3();

/**
 * Forward kinematics: model-space bone matrices of a pose (bone frame at its joint pivot). Returns `out` (defaults to
 * a shared module array, valid until the next call). `rootRot` (optional) is applied to the pelvis on top of its own
 * rotation (whole-body lean about the pelvis pivot).
 */
export function fkPose(p: Pose, out: THREE.Matrix4[] = _world, rootRot?: THREE.Matrix4): THREE.Matrix4[] {
  for (let b = 0; b < NUM_BONES; b++) {
    _euler.set(p.r[b * 3] * D2R, p.r[b * 3 + 1] * D2R, p.r[b * 3 + 2] * D2R, 'ZXY');
    _rot.makeRotationFromEuler(_euler);
    const par = PARENT[b];
    if (par < 0) {
      _local.makeTranslation(p.root[0], p.root[1], p.root[2]);
      if (rootRot) _local.multiply(rootRot);
      _local.multiply(_rot);
      out[b].copy(_local);
    } else {
      const pv = PIVOTS[b];
      const pp = PIVOTS[par];
      _local.makeTranslation(pv[0] - pp[0], pv[1] - pp[1], pv[2] - pp[2]).multiply(_rot);
      out[b].multiplyMatrices(out[par], _local);
    }
  }
  return out;
}

/** Texels per bone in a skin row (one 3x4 matrix as 3 RGBA texels); a row holds every bone of one pose. */
export const SKIN_ROW_TEXELS = NUM_BONES * 3;
/** Floats per skin row. */
export const SKIN_ROW_FLOATS = SKIN_ROW_TEXELS * 4;

/**
 * Write one pose (model-space bone matrices from fkPose) as a skin row: per bone 3 texels = rows 0..2 of
 * world · T(-pivot) (bind-pose vertex → posed vertex). `data` is an RGBA32F texture buffer of width SKIN_ROW_TEXELS.
 */
export function writeSkinRow(world: readonly THREE.Matrix4[], data: Float32Array, row: number): void {
  const base = row * SKIN_ROW_FLOATS;
  for (let b = 0; b < NUM_BONES; b++) {
    const pv = PIVOTS[b];
    _skin.makeTranslation(-pv[0], -pv[1], -pv[2]).premultiply(world[b]);
    const e = _skin.elements; // column-major
    const o = base + b * 12;
    data[o] = e[0];
    data[o + 1] = e[4];
    data[o + 2] = e[8];
    data[o + 3] = e[12];
    data[o + 4] = e[1];
    data[o + 5] = e[5];
    data[o + 6] = e[9];
    data[o + 7] = e[13];
    data[o + 8] = e[2];
    data[o + 9] = e[6];
    data[o + 10] = e[10];
    data[o + 11] = e[14];
  }
}

/** World-space ankle of a pose (for keys that must match another pose exactly). Returns [y, z, footWorldDeg]. */
function ankleOf(p: Pose, side: 0 | 1): [number, number, number] {
  const w = fkPose(p);
  const fb = side === 0 ? BONE.FootL : BONE.FootR;
  _v.set(0, 0, 0).applyMatrix4(w[fb]);
  const ub = side === 0 ? BONE.ULegL : BONE.ULegR;
  const lb = side === 0 ? BONE.LLegL : BONE.LLegR;
  const footW = p.rx(BONE.Pelvis) + p.rx(ub) + p.rx(lb) + p.rx(fb);
  return [_v.y, _v.z, footW];
}

// ── keyframed clips (Catmull-Rom / Hermite through key descriptors, IK solved per frame) ──
interface Key {
  t: number;
  build: (p: Pose) => void;
}

function keyed(keys: Key[]): PoseFn {
  const n = keys.length;
  const times = keys.map((k) => k.t);
  const vals = keys.map((k) => {
    const p = new Pose();
    k.build(p);
    solveLegIK(p); // store IK-solved angles so IK → non-IK key transitions stay continuous
    const a = new Float32Array(NCH);
    p.toArray(a);
    return a;
  });
  const tmp = new Float32Array(NCH);
  return (t, p) => {
    let i = 0;
    while (i < n - 2 && t > times[i + 1]) i++;
    const t0 = times[i];
    const t1 = times[i + 1];
    const u = Math.min(1, Math.max(0, (t - t0) / Math.max(1e-6, t1 - t0)));
    const a = vals[i];
    const b = vals[i + 1];
    const pa = vals[Math.max(0, i - 1)];
    const pb = vals[Math.min(n - 1, i + 2)];
    const ta = times[Math.max(0, i - 1)];
    const tb = times[Math.min(n - 1, i + 2)];
    const h = t1 - t0;
    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = u3 - 2 * u2 + u;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = u3 - u2;
    for (let c = 0; c < NCH; c++) {
      const va = a[c];
      const vb = b[c];
      if (Number.isNaN(va) || Number.isNaN(vb)) {
        tmp[c] = NaN;
        continue;
      }
      // tangents (clamped at the ends → ease in/out on the first / last key)
      const m0 = i === 0 || Number.isNaN(pa[c]) ? 0 : ((vb - pa[c]) / Math.max(1e-6, t1 - ta)) * h;
      const m1 = i + 1 === n - 1 || Number.isNaN(pb[c]) ? 0 : ((pb[c] - va) / Math.max(1e-6, tb - t0)) * h;
      tmp[c] = h00 * va + h10 * m0 + h01 * vb + h11 * m1;
    }
    p.fromArray(tmp);
    solveLegIK(p);
  };
}

// ───────────────────────────────────────── base poses ─────────────────────────────────────────
function stand(p: Pose): void {
  p.reset();
  p.set(BONE.UArmL, 0, 0, 5).set(BONE.UArmR, 0, 0, -5);
  p.set(BONE.LArmL, -8).set(BONE.LArmR, -8);
  p.set(BONE.ULegL, 0, 0, 1.5).set(BONE.ULegR, 0, 0, -1.5);
  p.set(BONE.LLegL, 3).set(BONE.LLegR, 3).set(BONE.FootL, -3).set(BONE.FootR, -3);
  p.set(BONE.Head, 2);
}

/** Standing pose with IK feet planted under the hips at local z. */
function standAt(p: Pose, z: number): void {
  stand(p);
  p.setRoot(0, HIP_H, z);
  p.ankle(0, PIVOTS[BONE.FootL][1], z - 0.004).ankle(1, PIVOTS[BONE.FootR][1], z - 0.004);
}

function idle(t: number, p: Pose, amt = 1): void {
  const w = TAU / 4;
  const s = sin(w * t);
  stand(p);
  p.root[0] = 0.012 * s * amt;
  p.root[1] = HIP_H - 0.004 - 0.004 * Math.abs(s) * amt;
  p.set(BONE.Pelvis, 0, 2 * sin(w * t + 1) * amt, 2.4 * s * amt);
  p.set(BONE.Spine, 1, 0, -1.4 * s * amt);
  p.set(BONE.Chest, -1 + 1.2 * sin(2 * w * t), 1.5 * sin(w * t + 2), -0.8 * s * amt);
  p.set(BONE.ULegL, 0, 0, 1.5 - 2.4 * s * amt).set(BONE.ULegR, 0, 0, -1.5 - 2.4 * s * amt);
  p.set(BONE.LLegL, 3 + 5 * pos(-s) * amt).set(BONE.LLegR, 3 + 5 * pos(s) * amt);
  p.set(BONE.FootL, -3 - 2 * pos(-s) * amt).set(BONE.FootR, -3 - 2 * pos(s) * amt);
  p.set(BONE.UArmL, 2 * sin(w * t + 1), 0, 5 + sin(2 * w * t));
  p.set(BONE.UArmR, 2 * sin(w * t + 2.5), 0, -5 - sin(2 * w * t + 1));
  p.set(BONE.Head, 3 + 2 * sin(2 * w * t + 0.4), 8 * sin(w * t + 0.5) * amt, 0);
}

function walk(t: number, p: Pose): void {
  const ph = TAU * t; // 1 s cycle
  const s = sin(ph);
  const c = cos(ph);
  stand(p);
  p.root[1] = HIP_H - 0.024 + 0.024 * cos(2 * ph);
  p.set(BONE.Pelvis, 0, -6 * s, -3 * c);
  p.set(BONE.Spine, 4, 3 * s, 1.5 * c);
  p.set(BONE.Chest, -1, 6 * s, 0);
  p.set(BONE.Head, 3, -5 * s, 0);
  const legs = (side: 0 | 1, phase: number) => {
    const ls = sin(phase);
    const lc = cos(phase);
    const hip = -24 * ls - 2;
    const knee = 4 + 56 * Math.pow(pos(cos(phase + 0.3)), 1.5) + 7 * Math.pow(pos(cos(phase - 2.1)), 3);
    const foot = -10 * ls + 12 * Math.pow(pos(-sin(phase + 0.4)), 3) - 14 * pos(lc) * pos(lc);
    const ub = side === 0 ? BONE.ULegL : BONE.ULegR;
    p.set(ub, hip, 0, side === 0 ? 1 : -1);
    p.set(side === 0 ? BONE.LLegL : BONE.LLegR, knee);
    p.set(side === 0 ? BONE.FootL : BONE.FootR, foot);
  };
  legs(0, ph);
  legs(1, ph + Math.PI);
  p.set(BONE.UArmL, 16 * s + 2, 0, 6).set(BONE.UArmR, -16 * s + 2, 0, -6);
  p.set(BONE.LArmL, -14 - 12 * pos(-s)).set(BONE.LArmR, -14 - 12 * pos(s));
}

function runBase(t: number, p: Pose, period: number): number {
  const ph = (TAU * t) / period;
  const s = sin(ph);
  stand(p);
  p.root[1] = HIP_H - 0.06 + 0.04 * cos(2 * ph - 0.6);
  p.set(BONE.Pelvis, 0, -8 * s, 0);
  p.set(BONE.Spine, 10, 4 * s, 0);
  p.set(BONE.Chest, 4, 7 * s, 0);
  p.set(BONE.Head, -6, -6 * s, 0);
  const legs = (side: 0 | 1, phase: number) => {
    const ls = sin(phase);
    const lc = cos(phase);
    const hip = -38 * ls - 8;
    const knee = 15 + 85 * Math.pow(pos(cos(phase + 0.5)), 1.3) + 15 * Math.pow(pos(cos(phase - 2.0)), 3);
    const foot = -8 * ls + 18 * Math.pow(pos(-sin(phase + 0.5)), 2) - 10 * pos(lc);
    p.set(side === 0 ? BONE.ULegL : BONE.ULegR, hip, 0, side === 0 ? 1.5 : -1.5);
    p.set(side === 0 ? BONE.LLegL : BONE.LLegR, knee);
    p.set(side === 0 ? BONE.FootL : BONE.FootR, foot);
  };
  legs(0, ph);
  legs(1, ph + Math.PI);
  return ph;
}

function run(t: number, p: Pose): void {
  const ph = runBase(t, p, 0.66);
  const s = sin(ph);
  p.set(BONE.UArmL, 35 * s - 5, 0, 10).set(BONE.UArmR, -35 * s - 5, 0, -10);
  p.set(BONE.LArmL, -80 - 15 * pos(-s)).set(BONE.LArmR, -80 - 15 * pos(s));
}

function flee(t: number, p: Pose): void {
  const ph = runBase(t, p, 0.6);
  const s = sin(ph);
  const c = cos(ph);
  // cartoony panic: hands up and waving while sprinting away
  p.set(BONE.UArmL, -150 + 14 * s, 0, 28 + 10 * c).set(BONE.UArmR, -150 - 14 * s, 0, -28 + 10 * c);
  p.set(BONE.LArmL, -35 + 18 * sin(2 * ph)).set(BONE.LArmR, -35 - 18 * sin(2 * ph));
  p.set(BONE.Head, -12, 8 * s, 0);
  p.set(BONE.Chest, 0, 5 * s, 0);
}

function talk(t: number, p: Pose): void {
  idle(t, p, 0.7);
  const g1 = win(0.1, 0.45, 1.0, 1.4, t);
  const g2 = win(2.0, 2.35, 3.05, 3.45, t);
  const beat = sin(TAU * 2.5 * t);
  p.set(BONE.UArmR, -(20 * g1 + 14 * g2), -20 * g1, -(5 + 16 * g2));
  p.set(BONE.LArmR, -(8 + 72 * g1 + 52 * g2) + 9 * beat * (g1 + g2));
  p.set(BONE.UArmL, -(14 * g2) + 2 * sin(TAU * t / 4), 18 * g2, 5 + 16 * g2);
  p.set(BONE.LArmL, -(8 + 55 * g2) - 8 * beat * g2);
  p.set(BONE.Head, 3 + 4 * sin(TAU * 1.5 * t) * (0.4 + 0.6 * (g1 + g2)), 10 * sin((TAU * t) / 4 + 0.6), 3 * sin((TAU * t) / 2));
  p.add(BONE.Chest, 0, 4 * sin((TAU * t) / 4), 0);
}

function phone(t: number, p: Pose): void {
  idle(t, p, 0.5);
  const two = win(-1, -0.5, 2.0, 2.6, t) + win(3.5, 4.1, 5, 6, t);
  const tap = sin(TAU * 3 * t) * 1.5;
  p.set(BONE.UArmR, -24, 0, 9);
  p.set(BONE.LArmR, -102 + tap);
  p.set(BONE.UArmL, -12 * two + 2 * (1 - two), 0, 5 - 11 * two);
  p.set(BONE.LArmL, -8 - 80 * two);
  p.set(BONE.Head, 25 + 2 * sin((TAU * 2 * t) / 4), 3 * sin((TAU * t) / 4), 0);
  p.add(BONE.Chest, 4, 0, 0);
  p.add(BONE.Spine, 2, 0, 0);
}

const lookAroundYaw = keyedScalar([
  [0, 0],
  [0.6, 52],
  [1.6, 50],
  [2.3, -48],
  [3.2, -46],
  [3.75, 0],
  [4, 0],
]);
function lookAround(t: number, p: Pose): void {
  idle(t, p, 0.6);
  const y = lookAroundYaw(t);
  p.set(BONE.Head, -2, y * 0.75, 0);
  p.add(BONE.Chest, 0, y * 0.2, 0);
  p.add(BONE.Spine, 0, y * 0.08, 0);
}

function armsCrossed(t: number, p: Pose): void {
  idle(t, p, 0.8);
  const b = sin((TAU * t) / 4);
  p.set(BONE.UArmL, -32 + b, -72, -6).set(BONE.LArmL, -98);
  p.set(BONE.UArmR, -26 - b, 72, 6).set(BONE.LArmR, -88);
  p.add(BONE.Chest, -2, 0, 0);
}

const SIT_HIP_Y = SEAT_H + 0.084 + HIP_DROP; // pelvis pivot height when seated
function sitPose(p: Pose): void {
  p.reset();
  p.setRoot(0, SIT_HIP_Y, 0);
  p.set(BONE.Pelvis, -6);
  p.set(BONE.Spine, 3).set(BONE.Chest, 2).set(BONE.Head, 4);
  p.ankle(0, PIVOTS[BONE.FootL][1], 0.43, 0).ankle(1, PIVOTS[BONE.FootR][1], 0.43, 0);
  p.set(BONE.ULegL, 0, 0, 4).set(BONE.ULegR, 0, 0, -4);
  p.set(BONE.UArmL, -32, 0, 8).set(BONE.LArmL, -52);
  p.set(BONE.UArmR, -32, 0, -8).set(BONE.LArmR, -52);
}
function sit(t: number, p: Pose): void {
  sitPose(p);
  const w = TAU / 4;
  p.add(BONE.Chest, 1.2 * sin(2 * w * t), 0, 0);
  p.set(BONE.Head, 4 + 2 * sin(w * t + 1), 12 * sin(w * t), 0);
  p.add(BONE.UArmL, 2 * sin(w * t), 0, 0);
  // one foot taps lazily
  p.ankle(1, PIVOTS[BONE.FootR][1] + 0.025 * pos(sin(TAU * 2 * t)), 0.45, -8 * pos(sin(TAU * 2 * t)));
  solveLegIK(p);
}
function sitPhone(t: number, p: Pose): void {
  sitPose(p);
  const w = TAU / 4;
  p.set(BONE.UArmR, -28, 0, 10).set(BONE.LArmR, -92 + 1.5 * sin(TAU * 3 * t));
  p.set(BONE.UArmL, -24, 0, -8).set(BONE.LArmL, -84);
  p.set(BONE.Head, 30 + 2 * sin(2 * w * t), 4 * sin(w * t), 0);
  p.add(BONE.Chest, 5 + sin(2 * w * t), 0, 0);
  solveLegIK(p);
}

/** Seated panic (plane passengers): arms flung up over the head, shaking, head darting, rocking in the seat. */
function sitPanic(t: number, p: Pose): void {
  sitPose(p);
  const ph = TAU * t;
  p.add(BONE.Spine, 4 + 3 * sin(ph * 2.5), 0, 0).add(BONE.Chest, -6 + 4 * sin(ph * 2.5 + 1), 0, 0);
  p.set(BONE.Head, -8 + 6 * sin(ph * 3), 22 * sin(ph * 1.5), 0);
  p.set(BONE.UArmL, -150 + 16 * sin(ph * 4), 0, 20 + 8 * sin(ph * 3)).set(BONE.LArmL, -40 + 20 * sin(ph * 4 + 1));
  p.set(BONE.UArmR, -150 + 16 * sin(ph * 4 + 2), 0, -20 + 8 * sin(ph * 3)).set(BONE.LArmR, -40 + 20 * sin(ph * 4 + 3));
  solveLegIK(p);
}

/** Brace position: folded forward over the knees, hands clasped on the head, trembling. */
function sitBrace(t: number, p: Pose): void {
  sitPose(p);
  const tr = 1.5 * sin(TAU * t * 5);
  p.set(BONE.Pelvis, 8).set(BONE.Spine, 30 + tr).set(BONE.Chest, 26).set(BONE.Head, 30);
  p.set(BONE.UArmL, -125, 0, 30).set(BONE.LArmL, -120 + tr);
  p.set(BONE.UArmR, -125, 0, -30).set(BONE.LArmR, -120 - tr);
  solveLegIK(p);
}

/** Worried, staring out of the window on the model's +X side: turned, one hand gripping the armrest, the other at the mouth. */
function sitLookPX(t: number, p: Pose): void {
  sitPose(p);
  const tr = sin(TAU * t * 4);
  p.set(BONE.Spine, 3, 8, 0).set(BONE.Chest, 4, 14, 0);
  p.set(BONE.Head, 6 + 2 * tr, 55 + 4 * sin(TAU * t * 0.5), 0);
  p.set(BONE.UArmL, -28, 0, 14).set(BONE.LArmL, -50 + 2 * tr);
  p.set(BONE.UArmR, -40, 0, -6).set(BONE.LArmR, -95 + 3 * tr);
  solveLegIK(p);
}

/** Lying limb arrangement shared by the body-frame (relax*) and canonical (lie*) clips so they match exactly. */
function lieLimbs(p: Pose, t: number, front: boolean): void {
  const br = sin((TAU * t) / 2);
  if (!front) {
    p.set(BONE.Spine, 0).set(BONE.Chest, 1.5 * br).set(BONE.Head, -6, 18, 0);
    p.set(BONE.UArmL, 4, 0, 48).set(BONE.LArmL, -25);
    p.set(BONE.UArmR, -4, 0, -40).set(BONE.LArmR, -45);
    p.set(BONE.ULegL, -16, 0, 7).set(BONE.LLegL, 34).set(BONE.FootL, 18);
    p.set(BONE.ULegR, 4, 0, -5).set(BONE.LLegR, 6).set(BONE.FootR, 30);
  } else {
    p.set(BONE.Spine, -2).set(BONE.Chest, -2 + 1.2 * br).set(BONE.Head, -14, 72, 0);
    p.set(BONE.UArmL, -150, 0, 30).set(BONE.LArmL, -70);
    p.set(BONE.UArmR, 6, 0, -22).set(BONE.LArmR, -20);
    p.set(BONE.ULegL, -6, 0, 9).set(BONE.LLegL, 20).set(BONE.FootL, 55);
    p.set(BONE.ULegR, -3, 0, -6).set(BONE.LLegR, 4).set(BONE.FootR, 62);
  }
}
function relax(front: boolean): PoseFn {
  return (t, p) => {
    p.reset();
    lieLimbs(p, t, front);
  };
}
function lie(front: boolean): PoseFn {
  return (t, p) => {
    p.reset();
    p.setRoot(0, LIE_H, 0);
    p.set(BONE.Pelvis, front ? 90 : -90);
    lieLimbs(p, t, front);
  };
}

function tumble(t: number, p: Pose): void {
  const ph = (TAU * t) / 0.8;
  p.reset();
  p.set(BONE.Spine, 14 + 6 * sin(ph)).set(BONE.Chest, 6).set(BONE.Head, 12 + 10 * sin(ph + 1), 10 * sin(ph), 0);
  p.set(BONE.UArmL, -95 + 70 * sin(ph), 0, 62 + 30 * cos(ph)).set(BONE.LArmL, -40 + 30 * sin(2 * ph));
  p.set(BONE.UArmR, -95 - 70 * sin(ph + 0.7), 0, -62 - 30 * cos(ph + 0.7)).set(BONE.LArmR, -40 - 30 * sin(2 * ph + 1));
  p.set(BONE.ULegL, -45 + 35 * sin(ph + 1), 0, 10).set(BONE.LLegL, 60 + 30 * sin(ph + 2));
  p.set(BONE.ULegR, -40 - 35 * sin(ph + 1.3), 0, -10).set(BONE.LLegR, 55 - 30 * sin(ph + 2.4));
  p.set(BONE.FootL, 20).set(BONE.FootR, 20);
}

/** Scalar Catmull-Rom over [t, v] keys. */
function keyedScalar(keys: [number, number][]): (t: number) => number {
  return (t) => {
    let i = 0;
    while (i < keys.length - 2 && t > keys[i + 1][0]) i++;
    const [t0, v0] = keys[i];
    const [t1, v1] = keys[i + 1];
    const u = Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
    const vp = keys[Math.max(0, i - 1)][1];
    const vn = keys[Math.min(keys.length - 1, i + 2)][1];
    const m0 = i === 0 ? 0 : (v1 - vp) * 0.5;
    const m1 = i + 1 === keys.length - 1 ? 0 : (vn - v0) * 0.5;
    const u2 = u * u;
    const u3 = u2 * u;
    return (2 * u3 - 3 * u2 + 1) * v0 + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * v1 + (u3 - u2) * m1;
  };
}

// ───────────────────────────────────────── keyed clip definitions ─────────────────────────────────────────
const AY = PIVOTS[BONE.FootL][1]; // ankle height when the foot is flat on the ground

function lieRef(front: boolean): Pose {
  const p = new Pose();
  lie(front)(0, p);
  return p;
}
function sitRef(): Pose {
  const p = new Pose();
  sitPose(p);
  solveLegIK(p);
  return p;
}

function buildSitDown(): PoseFn {
  return keyed([
    { t: 0, build: (p) => standAt(p, SIT_STAND_Z) },
    {
      t: 0.35,
      build: (p) => {
        stand(p);
        p.setRoot(0, 0.84, 0.26).set(BONE.Pelvis, 8).set(BONE.Spine, 14).set(BONE.Chest, 8).set(BONE.Head, -4);
        p.set(BONE.UArmL, -22, 0, 10).set(BONE.UArmR, -22, 0, -10).set(BONE.LArmL, -30).set(BONE.LArmR, -30);
        p.ankle(0, AY, 0.4).ankle(1, AY, 0.4);
      },
    },
    {
      t: 0.72,
      build: (p) => {
        stand(p);
        p.setRoot(0, 0.64, 0.06).set(BONE.Pelvis, 2).set(BONE.Spine, 10).set(BONE.Chest, 5).set(BONE.Head, 0);
        p.set(BONE.UArmL, -28, 0, 9).set(BONE.UArmR, -28, 0, -9).set(BONE.LArmL, -40).set(BONE.LArmR, -40);
        p.ankle(0, AY, 0.42).ankle(1, AY, 0.42);
      },
    },
    { t: 1.0, build: (p) => p.copy(sitRef()) },
  ]);
}

function buildStandUp(): PoseFn {
  return keyed([
    { t: 0, build: (p) => p.copy(sitRef()) },
    {
      t: 0.3,
      build: (p) => {
        stand(p);
        p.setRoot(0, 0.6, 0.1).set(BONE.Pelvis, 18).set(BONE.Spine, 18).set(BONE.Chest, 8).set(BONE.Head, -8);
        p.set(BONE.UArmL, -30, 0, 10).set(BONE.UArmR, -30, 0, -10).set(BONE.LArmL, -45).set(BONE.LArmR, -45);
        p.ankle(0, AY, 0.4).ankle(1, AY, 0.4);
      },
    },
    {
      t: 0.62,
      build: (p) => {
        stand(p);
        p.setRoot(0, 0.82, 0.3).set(BONE.Pelvis, 10).set(BONE.Spine, 10).set(BONE.Chest, 4).set(BONE.Head, -3);
        p.set(BONE.UArmL, -12, 0, 8).set(BONE.UArmR, -12, 0, -8).set(BONE.LArmL, -20).set(BONE.LArmR, -20);
        p.ankle(0, AY, 0.38).ankle(1, AY, 0.37);
      },
    },
    { t: 1.0, build: (p) => standAt(p, SIT_STAND_Z) },
  ]);
}

function buildDive(): PoseFn {
  const lf = lieRef(true);
  return keyed([
    { t: 0, build: (p) => stand(p) },
    {
      t: 0.13,
      build: (p) => {
        stand(p);
        p.setRoot(0, 0.8, 0).set(BONE.Spine, 26).set(BONE.Chest, 8).set(BONE.Head, -14);
        p.set(BONE.UArmL, 40, 0, 12).set(BONE.UArmR, 40, 0, -12).set(BONE.LArmL, -20).set(BONE.LArmR, -20);
        p.ankle(0, AY, 0.02).ankle(1, AY, -0.06);
      },
    },
    {
      t: 0.32,
      build: (p) => {
        p.reset();
        p.setRoot(0, 1.0, 0).set(BONE.Pelvis, 40).set(BONE.Spine, 8).set(BONE.Head, -32);
        p.set(BONE.UArmL, -160, 0, 16).set(BONE.UArmR, -160, 0, -16).set(BONE.LArmL, -12).set(BONE.LArmR, -12);
        p.set(BONE.ULegL, 6, 0, 4).set(BONE.LLegL, 14).set(BONE.FootL, 30);
        p.set(BONE.ULegR, 14, 0, -4).set(BONE.LLegR, 40).set(BONE.FootR, 30);
      },
    },
    {
      t: 0.56,
      build: (p) => {
        p.reset();
        p.setRoot(0, 0.55, 0).set(BONE.Pelvis, 80).set(BONE.Spine, 4).set(BONE.Head, -45);
        p.set(BONE.UArmL, -168, 0, 18).set(BONE.UArmR, -168, 0, -18).set(BONE.LArmL, -10).set(BONE.LArmR, -10);
        p.set(BONE.ULegL, 4, 0, 6).set(BONE.LLegL, 16).set(BONE.FootL, 40);
        p.set(BONE.ULegR, 8, 0, -6).set(BONE.LLegR, 24).set(BONE.FootR, 40);
      },
    },
    {
      t: 0.76,
      build: (p) => {
        p.reset();
        p.setRoot(0, 0.15, 0).set(BONE.Pelvis, 88).set(BONE.Spine, -4).set(BONE.Head, -30);
        p.set(BONE.UArmL, -150, 0, 26).set(BONE.UArmR, -150, 0, -26).set(BONE.LArmL, -40).set(BONE.LArmR, -40);
        p.set(BONE.ULegL, -4, 0, 8).set(BONE.LLegL, 30).set(BONE.FootL, 50);
        p.set(BONE.ULegR, -2, 0, -6).set(BONE.LLegR, 20).set(BONE.FootR, 55);
      },
    },
    { t: 1.0, build: (p) => p.copy(lf) },
  ]);
}

function buildHopL(): PoseFn {
  return keyed([
    { t: 0, build: (p) => standAt(p, 0) },
    {
      t: 0.12,
      build: (p) => {
        standAt(p, 0);
        p.setRoot(0.02, 0.8, 0).set(BONE.Pelvis, 6, 0, -6).set(BONE.Spine, 14, 0, -4).set(BONE.Head, -6);
        p.set(BONE.UArmL, 20, 0, 30).set(BONE.UArmR, 20, 0, -30).set(BONE.LArmL, -30).set(BONE.LArmR, -30);
        p.ankle(0, AY, 0.02).ankle(1, AY, 0.02);
      },
    },
    {
      t: 0.32,
      build: (p) => {
        standAt(p, 0);
        p.setRoot(0, 1.06, 0).set(BONE.Pelvis, 0, 0, -10).set(BONE.Spine, 4, 0, -6).set(BONE.Head, 4, 0, 8);
        p.set(BONE.UArmL, -40, 0, 95).set(BONE.UArmR, -40, 0, -85).set(BONE.LArmL, -30).set(BONE.LArmR, -30);
        p.ankle(0, 0.32, 0.08).ankle(1, 0.26, -0.05);
        p.set(BONE.ULegL, 0, 0, 14).set(BONE.ULegR, 0, 0, 8);
      },
    },
    {
      t: 0.52,
      build: (p) => {
        standAt(p, 0);
        p.setRoot(-0.03, 0.82, 0).set(BONE.Pelvis, 6, 0, 6).set(BONE.Spine, 12, 0, 4).set(BONE.Head, 0);
        p.set(BONE.UArmL, -30, 0, 55).set(BONE.UArmR, -30, 0, -45).set(BONE.LArmL, -40).set(BONE.LArmR, -40);
        p.ankle(0, AY, 0.04).ankle(1, AY, -0.04);
        p.set(BONE.ULegL, 0, 0, 8).set(BONE.ULegR, 0, 0, -9);
      },
    },
    { t: 0.8, build: (p) => standAt(p, 0) },
  ]);
}

function buildStumble(): PoseFn {
  return keyed([
    { t: 0, build: (p) => standAt(p, 0) },
    {
      t: 0.15,
      build: (p) => {
        standAt(p, 0);
        p.setRoot(0, 0.92, 0).set(BONE.Pelvis, -8).set(BONE.Spine, -12).set(BONE.Chest, -8).set(BONE.Head, 22);
        p.set(BONE.UArmL, -70, 0, 35).set(BONE.UArmR, -70, 0, -35).set(BONE.LArmL, -40).set(BONE.LArmR, -40);
      },
    },
    {
      t: 0.42,
      build: (p) => {
        standAt(p, 0);
        p.setRoot(0, 0.89, -0.06).set(BONE.Pelvis, -6).set(BONE.Spine, -8).set(BONE.Chest, -4).set(BONE.Head, 10);
        p.set(BONE.UArmL, -125, 0, 40).set(BONE.UArmR, -40, 0, -50).set(BONE.LArmL, -30).set(BONE.LArmR, -50);
        p.ankle(0, AY, -0.26).ankle(1, AY + 0.04, 0.06, 20);
      },
    },
    {
      t: 0.7,
      build: (p) => {
        standAt(p, 0);
        p.setRoot(0, 0.9, -0.12).set(BONE.Pelvis, -2).set(BONE.Spine, 0).set(BONE.Head, 6);
        p.set(BONE.UArmL, -40, 0, 45).set(BONE.UArmR, -130, 0, -40).set(BONE.LArmL, -50).set(BONE.LArmR, -30);
        p.ankle(0, AY, -0.24).ankle(1, AY, -0.1);
      },
    },
    {
      t: 0.95,
      build: (p) => {
        standAt(p, 0);
        p.setRoot(0, 0.9, -0.06).set(BONE.Pelvis, 6).set(BONE.Spine, 12).set(BONE.Head, -4);
        p.set(BONE.UArmL, -20, 0, 20).set(BONE.UArmR, -20, 0, -20).set(BONE.LArmL, -30).set(BONE.LArmR, -30);
        p.ankle(0, AY, -0.06).ankle(1, AY, -0.04);
      },
    },
    { t: 1.2, build: (p) => standAt(p, 0) },
  ]);
}

function buildFallBack(): PoseFn {
  const lb = lieRef(false);
  const aL = ankleOf(lb, 0);
  const aR = ankleOf(lb, 1);
  return keyed([
    { t: 0, build: (p) => standAt(p, 0.55) },
    {
      t: 0.22,
      build: (p) => {
        standAt(p, 0.55);
        p.setRoot(0, 0.9, 0.48).set(BONE.Pelvis, -14).set(BONE.Spine, -10).set(BONE.Head, 14);
        p.set(BONE.UArmL, -70, 0, 40).set(BONE.UArmR, -60, 0, -45).set(BONE.LArmL, -40).set(BONE.LArmR, -30);
        p.ankle(0, AY, 0.62).ankle(1, AY + 0.03, 0.5);
      },
    },
    {
      t: 0.52,
      build: (p) => {
        p.reset();
        p.setRoot(0, 0.46, 0.2).set(BONE.Pelvis, -50).set(BONE.Spine, -4).set(BONE.Head, 28);
        p.set(BONE.UArmL, -40, 0, 72).set(BONE.UArmR, -50, 0, -70).set(BONE.LArmL, -30).set(BONE.LArmR, -30);
        p.ankle(0, 0.16, 0.84, 20).ankle(1, 0.1, 0.78, 10);
      },
    },
    {
      t: 0.74,
      build: (p) => {
        p.reset();
        p.setRoot(0, 0.14, 0.02).set(BONE.Pelvis, -86).set(BONE.Spine, 4).set(BONE.Head, 24);
        p.set(BONE.UArmL, 0, 0, 62).set(BONE.UArmR, 0, 0, -58).set(BONE.LArmL, -20).set(BONE.LArmR, -30);
        p.ankle(0, 0.22, 0.84, 30).ankle(1, 0.18, 0.86, 30);
      },
    },
    {
      t: 1.0,
      build: (p) => {
        p.copy(lb);
        p.ankle(0, aL[0], aL[1], aL[2]).ankle(1, aR[0], aR[1], aR[2]);
      },
    },
  ]);
}

function buildGetUpBack(): PoseFn {
  const lb = lieRef(false);
  const aL = ankleOf(lb, 0);
  const aR = ankleOf(lb, 1);
  const END = 0.42;
  return keyed([
    {
      t: 0,
      build: (p) => {
        p.copy(lb);
        p.ankle(0, aL[0], aL[1], aL[2]).ankle(1, aR[0], aR[1], aR[2]);
      },
    },
    {
      t: 0.42,
      build: (p) => {
        p.reset();
        p.setRoot(0, LIE_H, 0).set(BONE.Pelvis, -58).set(BONE.Spine, 20).set(BONE.Chest, 10).set(BONE.Head, 22);
        p.set(BONE.UArmL, 35, 0, 26).set(BONE.UArmR, 35, 0, -26).set(BONE.LArmL, -14).set(BONE.LArmR, -14);
        p.ankle(0, 0.1, 0.78, 20).ankle(1, 0.1, 0.8, 25);
      },
    },
    {
      t: 0.88,
      build: (p) => {
        p.reset();
        p.setRoot(0, LIE_H, 0.06).set(BONE.Pelvis, -15).set(BONE.Spine, 26).set(BONE.Chest, 10).set(BONE.Head, 8);
        p.set(BONE.UArmL, 22, 0, 30).set(BONE.UArmR, 22, 0, -30).set(BONE.LArmL, -10).set(BONE.LArmR, -10);
        p.ankle(0, AY, 0.42).ankle(1, AY, 0.4);
      },
    },
    {
      t: 1.32,
      build: (p) => {
        stand(p);
        p.setRoot(0, 0.42, 0.14).set(BONE.Pelvis, 34).set(BONE.Spine, 28).set(BONE.Chest, 12).set(BONE.Head, -16);
        p.set(BONE.UArmL, -58, 0, 10).set(BONE.UArmR, -58, 0, -10).set(BONE.LArmL, -40).set(BONE.LArmR, -40);
        p.ankle(0, AY, END).ankle(1, AY, END - 0.02);
      },
    },
    {
      t: 1.76,
      build: (p) => {
        stand(p);
        p.setRoot(0, 0.76, 0.31).set(BONE.Pelvis, 14).set(BONE.Spine, 12).set(BONE.Chest, 5).set(BONE.Head, -6);
        p.set(BONE.UArmL, -22, 0, 8).set(BONE.UArmR, -22, 0, -8).set(BONE.LArmL, -26).set(BONE.LArmR, -26);
        p.ankle(0, AY, END).ankle(1, AY, END - 0.01);
      },
    },
    { t: 2.2, build: (p) => standAt(p, END) },
  ]);
}

function buildGetUpFront(): PoseFn {
  const lf = lieRef(true);
  const aL = ankleOf(lf, 0);
  const aR = ankleOf(lf, 1);
  const END = -0.3;
  return keyed([
    {
      t: 0,
      build: (p) => {
        p.copy(lf);
        p.ankle(0, aL[0], aL[1], aL[2]).ankle(1, aR[0], aR[1], aR[2]);
      },
    },
    {
      t: 0.45,
      build: (p) => {
        p.reset();
        p.setRoot(0, 0.17, 0).set(BONE.Pelvis, 76).set(BONE.Spine, -10).set(BONE.Chest, -8).set(BONE.Head, -22);
        p.set(BONE.UArmL, -58, 0, 14).set(BONE.UArmR, -58, 0, -14).set(BONE.LArmL, -10).set(BONE.LArmR, -10);
        p.ankle(0, 0.1, -0.8, 60).ankle(1, 0.1, -0.82, 62);
      },
    },
    {
      t: 0.95,
      build: (p) => {
        p.reset();
        p.setRoot(0, 0.46, -0.3).set(BONE.Pelvis, 60).set(BONE.Spine, 2).set(BONE.Chest, 0).set(BONE.Head, -24);
        p.set(BONE.UArmL, -62, 0, 10).set(BONE.UArmR, -62, 0, -10).set(BONE.LArmL, -6).set(BONE.LArmR, -6);
        p.ankle(0, 0.08, -0.7, 100).ankle(1, 0.08, -0.72, 100);
      },
    },
    {
      t: 1.45,
      build: (p) => {
        stand(p);
        p.setRoot(0, 0.5, -0.22).set(BONE.Pelvis, 40).set(BONE.Spine, 20).set(BONE.Chest, 5).set(BONE.Head, -22);
        p.set(BONE.UArmL, -32, 0, 10).set(BONE.UArmR, -32, 0, -10).set(BONE.LArmL, -40).set(BONE.LArmR, -40);
        p.ankle(0, AY, -0.06).ankle(1, 0.12, -0.5, 60);
      },
    },
    {
      t: 1.85,
      build: (p) => {
        stand(p);
        p.setRoot(0, 0.78, -0.26).set(BONE.Pelvis, 14).set(BONE.Spine, 10).set(BONE.Head, -6);
        p.set(BONE.UArmL, -14, 0, 8).set(BONE.UArmR, -14, 0, -8).set(BONE.LArmL, -24).set(BONE.LArmR, -24);
        p.ankle(0, AY, -0.18).ankle(1, AY, -0.38);
      },
    },
    { t: 2.2, build: (p) => standAt(p, END) },
  ]);
}

function cheer(t: number, p: Pose): void {
  const ph = TAU * t; // 1 s cycle (loop 2 s)
  stand(p);
  p.root[1] = HIP_H - 0.02 + 0.03 * Math.abs(sin(ph));
  p.set(BONE.LLegL, 6 + 8 * Math.abs(cos(ph))).set(BONE.LLegR, 6 + 8 * Math.abs(cos(ph)));
  p.set(BONE.ULegL, -3, 0, 2).set(BONE.ULegR, -3, 0, -2);
  p.set(BONE.UArmL, -158 + 14 * sin(2 * ph), 0, 24 + 10 * sin(ph)).set(BONE.LArmL, -22 + 16 * sin(2 * ph + 1));
  p.set(BONE.UArmR, -158 + 14 * sin(2 * ph + 2), 0, -24 + 10 * sin(ph)).set(BONE.LArmR, -22 + 16 * sin(2 * ph + 3));
  p.set(BONE.Head, -10 + 4 * sin(2 * ph), 8 * sin(ph * 0.5), 0);
  p.set(BONE.Chest, -4, 6 * sin(ph * 0.5), 0);
}

function clap(t: number, p: Pose): void {
  idle(t, p, 0.4);
  const c = 0.5 + 0.5 * sin(TAU * 3 * t);
  p.set(BONE.UArmL, -42, -38, -4 + 12 * c).set(BONE.LArmL, -78);
  p.set(BONE.UArmR, -42, 38, 4 - 12 * c).set(BONE.LArmR, -78);
  p.set(BONE.Head, -2 + 2 * sin(TAU * 3 * t), 0, 0);
}

/** Concert: bouncing on the beat (120 bpm) with a fist pump — feet planted in the dip, off the ground at the top. */
function jump(t: number, p: Pose): void {
  const ph = TAU * 2 * t;
  stand(p);
  const up = pos(sin(ph));
  const dip = pos(-sin(ph));
  p.root[1] = HIP_H - 0.08 * dip + 0.14 * up;
  p.set(BONE.Pelvis, 6 * dip).set(BONE.Spine, 4 * dip).set(BONE.Head, -8 + 10 * dip);
  p.set(BONE.UArmR, -118 - 52 * up, 0, -12).set(BONE.LArmR, -34 + 26 * up);
  p.set(BONE.UArmL, -24 - 14 * up, 0, 20).set(BONE.LArmL, -70);
  p.ankle(0, AY + 0.12 * up, -0.004).ankle(1, AY + 0.12 * up, -0.004);
  solveLegIK(p);
}

/** Concert: both arms up, swaying side to side. */
function sway(t: number, p: Pose): void {
  const s = sin((TAU * t) / 2);
  stand(p);
  p.root[0] = 0.03 * s;
  p.root[1] = HIP_H - 0.01 - 0.01 * Math.abs(s);
  p.set(BONE.Pelvis, 0, 0, 4 * s).set(BONE.Spine, 0, 0, 5 * s).set(BONE.Chest, -4, 0, 5 * s);
  p.set(BONE.UArmL, -164, 0, 16 + 14 * s).set(BONE.LArmL, -10);
  p.set(BONE.UArmR, -164, 0, -16 + 14 * s).set(BONE.LArmR, -10);
  p.set(BONE.Head, -10, 0, 7 * s);
  p.ankle(0, AY, -0.004).ankle(1, AY, -0.004);
  solveLegIK(p);
}

function buildFlinch(): PoseFn {
  return keyed([
    { t: 0, build: (p) => standAt(p, 0) },
    {
      t: 0.12,
      build: (p) => {
        standAt(p, 0);
        p.setRoot(0, 0.9, -0.02).set(BONE.Pelvis, -4).set(BONE.Spine, -4).set(BONE.Chest, -6).set(BONE.Head, 12);
        p.set(BONE.UArmL, -60, 30, 22).set(BONE.UArmR, -60, -30, -22).set(BONE.LArmL, -110).set(BONE.LArmR, -110);
      },
    },
    {
      t: 0.38,
      build: (p) => {
        standAt(p, 0);
        p.setRoot(0, 0.91, -0.02).set(BONE.Spine, -2).set(BONE.Chest, -4).set(BONE.Head, 6);
        p.set(BONE.UArmL, -45, 25, 18).set(BONE.UArmR, -45, -25, -18).set(BONE.LArmL, -95).set(BONE.LArmR, -95);
      },
    },
    { t: 0.7, build: (p) => standAt(p, 0) },
  ]);
}

function mirrored(fn: PoseFn): PoseFn {
  const tmp = new Pose();
  return (t, p) => {
    tmp.reset();
    fn(t, tmp);
    p.mirrorFrom(tmp);
  };
}

// ═════════════════════ part 4 (C01): heroes, fighters, skydivers, pilots, spectators ═════════════════════
// Limb poses here are authored with small IK helpers (allocation-free: they also run live in evalClip):
//  aim()   points a limb bone along a direction (parent frame) with its front side toward a vector,
//  reach() places a fist (2-bone arm IK, CHEST frame, rest-model coordinates: shoulder at PIVOTS[UArm]),
//  legTo() places an ankle (2-bone leg IK, PELVIS frame), reachW()/legToW() take MODEL-space targets (build time).

/** Fist centre height in the rest pose (hand tube 0.80–0.90 under the elbow). */
const FIST_Y = 0.845;
/** Upper arm (shoulder → elbow) and forearm (elbow → fist centre) lengths at scale 1. */
export const ARM_A = PIVOTS[BONE.UArmL][1] - PIVOTS[BONE.LArmL][1];
export const ARM_B = PIVOTS[BONE.LArmL][1] - FIST_Y;

const _ax = new THREE.Vector3();
const _ay = new THREE.Vector3();
const _az = new THREE.Vector3();
const _mb = new THREE.Matrix4();
const _eb = new THREE.Euler();
const _ru = new THREE.Vector3();
const _rv = new THREE.Vector3();
const _re = new THREE.Vector3();
const _rf = new THREE.Vector3();
const _rt = new THREE.Vector3();
const _rp = new THREE.Vector3();
const _inv = new THREE.Matrix4();

/**
 * Point limb bone b along (dx,dy,dz) (its parent's frame; the rest limb hangs along -Y) with its local +Z toward
 * (fx,fy,fz): for arms +Z is where the forearm bends (LArm rx < 0), for legs it is the kneecap (LLeg rx > 0 bends
 * the shin away from it).
 */
function aim(p: Pose, b: number, dx: number, dy: number, dz: number, fx: number, fy: number, fz: number): void {
  _ay.set(-dx, -dy, -dz).normalize();
  _az.set(fx, fy, fz).addScaledVector(_ay, -(fx * _ay.x + fy * _ay.y + fz * _ay.z));
  if (_az.lengthSq() < 1e-8) {
    _az.set(0, 0, 1);
    if (Math.abs(_ay.z) > 0.9) _az.set(0, 1, 0);
    _az.addScaledVector(_ay, -_az.dot(_ay));
  }
  _az.normalize();
  _ax.crossVectors(_ay, _az);
  _mb.makeBasis(_ax, _ay, _az);
  _eb.setFromRotationMatrix(_mb, 'ZXY');
  p.set(b, _eb.x / D2R, _eb.y / D2R, _eb.z / D2R);
}

/**
 * Two-bone IK from root S toward target T with the middle joint pushed toward the pole. Lengths a (root → middle),
 * b (middle → end). Out: _re = first segment direction, _rf = unit direction (⊥ _re) the second segment bends toward.
 * Returns the bend angle (radians, 0 = straight).
 */
export function solveTwoBone(
  sx: number, sy: number, sz: number, tx: number, ty: number, tz: number, px: number, py: number, pz: number, a: number, b: number,
  outDir: THREE.Vector3 = _re, outBend: THREE.Vector3 = _rf,
): number {
  _ru.set(tx - sx, ty - sy, tz - sz);
  let d = _ru.length();
  if (d < 1e-6) _ru.set(0, -1, 0);
  else _ru.multiplyScalar(1 / d);
  d = Math.min(a + b - 1e-4, Math.max(Math.abs(a - b) + 1e-3, d));
  const cosA = Math.max(-1, Math.min(1, (a * a + d * d - b * b) / (2 * a * d)));
  const sinA = Math.sqrt(1 - cosA * cosA);
  _rv.set(px, py, pz).addScaledVector(_ru, -(px * _ru.x + py * _ru.y + pz * _ru.z));
  if (_rv.lengthSq() < 1e-8) {
    _rv.set(0, -1, 0);
    if (Math.abs(_ru.y) > 0.9) _rv.set(0, 0, -1);
    _rv.addScaledVector(_ru, -_rv.dot(_ru));
  }
  _rv.normalize();
  outDir.copy(_ru).multiplyScalar(cosA).addScaledVector(_rv, sinA);
  // second segment: from the middle joint to the (reach-clamped) target
  outBend.copy(_ru).multiplyScalar(d).addScaledVector(outDir, -a).multiplyScalar(1 / b);
  const c = Math.max(-1, Math.min(1, outDir.dot(outBend)));
  outBend.addScaledVector(outDir, -c);
  if (outBend.lengthSq() < 1e-6) outBend.copy(_rv).multiplyScalar(-1).addScaledVector(outDir, _rv.dot(outDir));
  outBend.normalize();
  return Math.acos(c);
}

/** Fist (side 0 = left) to (tx,ty,tz) in the CHEST frame (rest-model coords), elbow toward the pole. */
function reach(p: Pose, side: 0 | 1, tx: number, ty: number, tz: number, px: number, py: number, pz: number): void {
  const ub = side === 0 ? BONE.UArmL : BONE.UArmR;
  const s = PIVOTS[ub];
  const bend = solveTwoBone(s[0], s[1], s[2], tx, ty, tz, px, py, pz, ARM_A, ARM_B);
  aim(p, ub, _re.x, _re.y, _re.z, _rf.x, _rf.y, _rf.z);
  p.set(ub + 1, -bend / D2R);
}

/** Ankle (side 0 = left) to (tx,ty,tz) in the PELVIS frame (rest-model coords), kneecap toward the pole. */
function legTo(p: Pose, side: 0 | 1, tx: number, ty: number, tz: number, px: number, py: number, pz: number, footDeg = 0): void {
  const ub = side === 0 ? BONE.ULegL : BONE.ULegR;
  const h = PIVOTS[ub];
  const bend = solveTwoBone(h[0], h[1], h[2], tx, ty, tz, px, py, pz, L1, L2);
  aim(p, ub, _re.x, _re.y, _re.z, -_rf.x, -_rf.y, -_rf.z);
  p.set(ub + 1, bend / D2R);
  p.set(ub + 2, footDeg);
  p.ank[side * 3] = NaN;
}

/** Model-space point/pole → the frame of bone `b` as rest-model coordinates (uses the pose's current FK). */
function toBoneFrame(p: Pose, b: number, x: number, y: number, z: number, px: number, py: number, pz: number): void {
  const w = fkPose(p);
  _inv.copy(w[b]).invert();
  const pv = PIVOTS[b];
  _rt.set(x, y, z).applyMatrix4(_inv).add(_v.set(pv[0], pv[1], pv[2]));
  _rp.set(px, py, pz).transformDirection(_inv);
}
/** reach() with a MODEL-space fist target and pole (build time: runs FK). */
function reachW(p: Pose, side: 0 | 1, x: number, y: number, z: number, px: number, py: number, pz: number): void {
  toBoneFrame(p, BONE.Chest, x, y, z, px, py, pz);
  reach(p, side, _rt.x, _rt.y, _rt.z, _rp.x, _rp.y, _rp.z);
}
/** legTo() with a MODEL-space ankle target and kneecap pole (build time: runs FK). */
function legToW(p: Pose, side: 0 | 1, x: number, y: number, z: number, px: number, py: number, pz: number, footDeg = 0): void {
  toBoneFrame(p, BONE.Pelvis, x, y, z, px, py, pz);
  legTo(p, side, _rt.x, _rt.y, _rt.z, _rp.x, _rp.y, _rp.z, footDeg);
}

/** Floating, legs trailing, toes pointed, one knee a little more bent (a heroic hover). 2 s loop. */
function hover(t: number, p: Pose): void {
  const ph = (TAU * t) / 2;
  const s = sin(ph);
  const c = cos(ph);
  p.reset();
  p.setRoot(0, HIP_H + 0.035 * s, 0);
  p.set(BONE.Pelvis, 5 + 1.5 * c, 0, 1.2 * s);
  p.set(BONE.Spine, 2 + s).set(BONE.Chest, -4 + 1.2 * sin(ph + 0.6)).set(BONE.Head, -3 + 1.5 * c);
  p.set(BONE.ULegL, 10 + 3 * s, 0, 3).set(BONE.LLegL, 20 + 5 * sin(ph + 0.8)).set(BONE.FootL, 42);
  p.set(BONE.ULegR, -4 + 3 * sin(ph + 0.9), 0, -4).set(BONE.LLegR, 44 + 5 * sin(ph + 1.7)).set(BONE.FootR, 48);
  p.set(BONE.UArmL, -8 + 2 * c, 0, 16 + 3 * s).set(BONE.LArmL, -28 - 4 * s);
  p.set(BONE.UArmR, -8 + 2 * sin(ph + 1), 0, -16 - 3 * s).set(BONE.LArmR, -28 - 4 * sin(ph + 1));
}

/** Flying forward: body horizontal (belly down), right fist leading, left arm swept back, legs trailing. 1 s loop. */
function flyFwd(t: number, p: Pose): void {
  const ph = TAU * t;
  const s = sin(ph);
  p.reset();
  p.setRoot(0, HIP_H, 0);
  p.set(BONE.Pelvis, 84 + 1.5 * s, 0, 2 * sin(ph + 0.5));
  p.set(BONE.Spine, -6).set(BONE.Chest, -9 + s).set(BONE.Head, -62);
  reach(p, 1, -0.08, 2.02, 0.1, -1, 0, -0.4); // fist ahead of the head (body frame: "overhead")
  p.set(BONE.UArmL, 24, 0, 12 + 2 * s).set(BONE.LArmL, -14);
  p.set(BONE.ULegL, 6 + 2 * s, 0, 2).set(BONE.LLegL, 6 + 4 * sin(ph + 1)).set(BONE.FootL, 55);
  p.set(BONE.ULegR, 2 + 2 * sin(ph + 2), 0, -3).set(BONE.LLegR, 22 + 5 * sin(ph + 2.5)).set(BONE.FootR, 52);
}

/** Fighting stance (left foot forward), fists up by the chin. */
function guard(p: Pose): void {
  stand(p);
  p.setRoot(0, HIP_H - 0.06, 0.01);
  p.set(BONE.Pelvis, 3, -16, 0).set(BONE.Spine, 7, -5, 0).set(BONE.Chest, 4, -5, 0).set(BONE.Head, 4, 24, 0);
  p.set(BONE.ULegL, 0, 0, 5).set(BONE.ULegR, 0, 0, -7);
  p.ankle(0, AY, 0.17).ankle(1, AY, -0.15, 6);
  reachW(p, 0, 0.1, 1.5, 0.3, 0.4, -1, 0);
  reachW(p, 1, -0.1, 1.47, 0.18, -0.4, -1, -0.2);
}

let GUARD_POSE: Pose | null = null;
/** Fighting stance loop: bouncing lightly on the balls of the feet, fists up (the strikes start and end here). */
function guardLoop(t: number, p: Pose): void {
  if (!GUARD_POSE) {
    GUARD_POSE = new Pose();
    guard(GUARD_POSE);
  }
  const ph = (TAU * t) / 1.25;
  p.copy(GUARD_POSE);
  p.root[1] += 0.014 * sin(2 * ph);
  p.add(BONE.Chest, 0.8 * sin(2 * ph + 0.5), 1.5 * sin(ph), 0).add(BONE.Head, 0, -1.5 * sin(ph), 0);
  p.add(BONE.UArmL, 2 * sin(2 * ph + 1), 0, 0).add(BONE.UArmR, 2 * sin(2 * ph + 2), 0, 0);
  solveLegIK(p);
}

/** Lead (left) jab: snap out, snap back. */
function buildJab(): PoseFn {
  return keyed([
    { t: 0, build: (p) => guard(p) },
    {
      t: 0.1,
      build: (p) => {
        guard(p);
        p.root[2] += 0.05;
        p.set(BONE.Pelvis, 3, -24, 0).set(BONE.Spine, 8, -8, 0).set(BONE.Chest, 4, -10, 0).set(BONE.Head, 2, 40, 0);
        p.ankle(0, AY, 0.21).ankle(1, AY + 0.015, -0.14, 12);
        reachW(p, 0, 0.03, 1.5, 0.66, 0.3, -1, 0);
        reachW(p, 1, -0.1, 1.47, 0.18, -0.4, -1, -0.2);
      },
    },
    { t: 0.28, build: (p) => guard(p) },
  ]);
}

/** Rear (right) hook: hips and shoulders whip round, elbow up, fist sweeps across. */
function buildHook(): PoseFn {
  return keyed([
    { t: 0, build: (p) => guard(p) },
    {
      t: 0.12,
      build: (p) => {
        guard(p);
        p.set(BONE.Pelvis, 3, -26, 0).set(BONE.Spine, 6, -9, 0).set(BONE.Chest, 4, -10, 0).set(BONE.Head, 4, 42, 0);
        reachW(p, 0, 0.08, 1.5, 0.28, 0.4, -1, 0);
        reachW(p, 1, -0.36, 1.38, 0.08, -0.6, -1, -0.4);
      },
    },
    {
      t: 0.22,
      build: (p) => {
        guard(p);
        p.root[2] += 0.03;
        p.set(BONE.Pelvis, 3, 20, 0).set(BONE.Spine, 6, 10, 0).set(BONE.Chest, 2, 16, 0).set(BONE.Head, 4, -42, 0);
        p.ankle(0, AY, 0.18).ankle(1, AY + 0.03, -0.14, 26);
        reachW(p, 0, 0.12, 1.48, 0.2, 0.4, -1, 0);
        reachW(p, 1, 0.06, 1.46, 0.46, -1, 0.15, -0.2);
      },
    },
    { t: 0.4, build: (p) => guard(p) },
  ]);
}

/** Rear (right) uppercut: dip, drive up from the legs, fist rises past the chin. */
function buildUppercut(): PoseFn {
  return keyed([
    { t: 0, build: (p) => guard(p) },
    {
      t: 0.16,
      build: (p) => {
        guard(p);
        p.root[1] = HIP_H - 0.17;
        p.set(BONE.Pelvis, 8, -20, 0).set(BONE.Spine, 12, -6, 0).set(BONE.Chest, 6, -6, 0).set(BONE.Head, -6, 30, 0);
        reachW(p, 0, 0.1, 1.38, 0.28, 0.4, -1, 0);
        reachW(p, 1, -0.14, 0.98, 0.28, -0.4, -1, -0.3);
      },
    },
    {
      t: 0.28,
      build: (p) => {
        guard(p);
        p.root[1] = HIP_H - 0.02;
        p.set(BONE.Pelvis, 0, 14, 0).set(BONE.Spine, -4, 8, 0).set(BONE.Chest, -8, 10, 0).set(BONE.Head, -12, -30, 0);
        p.ankle(0, AY, 0.17).ankle(1, AY + 0.05, -0.12, 30);
        reachW(p, 0, 0.12, 1.5, 0.24, 0.4, -1, 0);
        reachW(p, 1, -0.02, 1.76, 0.38, 0, -1, 0.3);
      },
    },
    { t: 0.5, build: (p) => guard(p) },
  ]);
}

/** Front kick with the rear (right) leg: chamber, snap out at hip height, re-chamber. */
function buildKick(): PoseFn {
  const chamber = (p: Pose) => {
    guard(p);
    p.root[1] = HIP_H - 0.04;
    p.set(BONE.Pelvis, -6, -6, 0).set(BONE.Spine, -2, -4, 0).set(BONE.Head, 8, 12, 0);
    p.ankle(0, AY, 0.06);
    legToW(p, 1, -0.11, 0.52, 0.4, 0, 0.3, 1, 15);
    reachW(p, 0, 0.1, 1.5, 0.28, 0.4, -1, 0);
    reachW(p, 1, -0.14, 1.46, 0.16, -0.4, -1, -0.2);
  };
  return keyed([
    { t: 0, build: (p) => guard(p) },
    { t: 0.12, build: chamber },
    {
      t: 0.22,
      build: (p) => {
        guard(p);
        p.root[1] = HIP_H - 0.03;
        p.set(BONE.Pelvis, -14, -4, 0).set(BONE.Spine, -6, -2, 0).set(BONE.Chest, -4, 0, 0).set(BONE.Head, 16, 6, 0);
        p.ankle(0, AY, 0.04);
        legToW(p, 1, -0.1, 0.98, 0.84, 0, 1, 0.2, -18);
        reachW(p, 0, 0.12, 1.48, 0.26, 0.4, -1, 0);
        reachW(p, 1, -0.32, 1.12, -0.16, -0.2, -1, 0);
      },
    },
    { t: 0.32, build: chamber },
    { t: 0.45, build: (p) => guard(p) },
  ]);
}

/**
 * H01 superhero landing: the impact drives him into a deep crouch, left knee down, right foot planted forward, the
 * right fist on the ground, the left arm swept back; a beat of stillness, then the head comes up. 1.3 s one-shot.
 */
function buildHeroLand(): PoseFn {
  const low = (headPitch: number, rootY: number, lean: number) => (p: Pose) => {
    stand(p);
    p.setRoot(0, rootY, -0.04);
    p.set(BONE.Pelvis, 16 + lean, -6, 0).set(BONE.Spine, 14 + lean * 0.6, -4, 0).set(BONE.Chest, 10, -4, 0).set(BONE.Head, headPitch, 6, 0);
    legToW(p, 1, -0.16, 0.085, 0.34, 0, 0.6, 1, 0);
    legToW(p, 0, 0.13, 0.11, -0.5, 0, -1, 0.35, -35);
    reachW(p, 1, -0.24, 0.12 + rootY * 0.1, 0.3, -0.7, 0.4, -1);
    reachW(p, 0, 0.44, 0.74 + rootY * 0.2, -0.42, 0.8, 0.3, 0.2);
  };
  return keyed([
    { t: 0, build: low(24, 0.4, 10) },
    { t: 0.14, build: low(28, 0.36, 12) },
    { t: 0.7, build: low(26, 0.37, 11) },
    { t: 1.05, build: low(-6, 0.42, 6) },
    { t: 1.3, build: low(-10, 0.43, 5) },
  ]);
}

/**
 * H03 hammer-fist: both fists clasped and raised overhead (rising on the toes, chest arched back), then driven
 * straight down in front of the hips with the whole body folding into it (deep crouch, head down), recover. 0.4 s.
 */
function buildHammer(): PoseFn {
  return keyed([
    { t: 0, build: (p) => guard(p) },
    {
      t: 0.13,
      build: (p) => {
        guard(p);
        p.root[1] = HIP_H + 0.02;
        p.set(BONE.Pelvis, -4, -6, 0).set(BONE.Spine, -8, -2, 0).set(BONE.Chest, -10, -2, 0).set(BONE.Head, -14, 6, 0);
        p.ankle(0, AY + 0.03, 0.16, 18).ankle(1, AY + 0.04, -0.14, 22);
        reachW(p, 0, 0.05, 2.02, 0.02, 1, 0.3, -0.3);
        reachW(p, 1, -0.05, 2.02, 0.02, -1, 0.3, -0.3);
      },
    },
    {
      t: 0.23,
      build: (p) => {
        guard(p);
        p.root[1] = HIP_H - 0.16;
        p.root[2] += 0.04;
        p.set(BONE.Pelvis, 14, -4, 0).set(BONE.Spine, 16, -2, 0).set(BONE.Chest, 18, -2, 0).set(BONE.Head, 16, 4, 0);
        p.ankle(0, AY, 0.22).ankle(1, AY, -0.16, 8);
        reachW(p, 0, 0.05, 0.86, 0.52, 1, 0.2, 0.2);
        reachW(p, 1, -0.05, 0.86, 0.52, -1, 0.2, 0.2);
      },
    },
    {
      t: 0.3,
      build: (p) => {
        guard(p);
        p.root[1] = HIP_H - 0.13;
        p.set(BONE.Pelvis, 12, -6, 0).set(BONE.Spine, 12, -3, 0).set(BONE.Chest, 12, -3, 0).set(BONE.Head, 10, 8, 0);
        reachW(p, 0, 0.07, 0.92, 0.48, 1, 0.1, 0.2);
        reachW(p, 1, -0.07, 0.92, 0.48, -1, 0.1, 0.2);
      },
    },
    { t: 0.4, build: (p) => guard(p) },
  ]);
}

/** Roundhouse with the rear (right) leg: pivot, the shin whips round horizontally, recoil. */
function buildRoundhouse(): PoseFn {
  const chamber = (yaw: number) => (p: Pose) => {
    guard(p);
    p.root[1] = HIP_H - 0.04;
    p.set(BONE.Pelvis, 0, yaw, -8).set(BONE.Spine, 2, 8, 0).set(BONE.Chest, 0, 8, 0).set(BONE.Head, 0, -yaw - 14, 6);
    p.ankle(0, AY, 0.03);
    legTo(p, 1, -0.48, 0.8, -0.18, -0.3, 0.1, 1, 30);
    reachW(p, 0, 0.12, 1.5, 0.26, 0.4, -1, 0);
    reachW(p, 1, -0.28, 1.16, -0.18, -0.2, -1, 0);
  };
  return keyed([
    { t: 0, build: (p) => guard(p) },
    { t: 0.15, build: chamber(34) },
    {
      t: 0.3,
      build: (p) => {
        guard(p);
        p.root[1] = HIP_H - 0.05;
        p.set(BONE.Pelvis, 0, 72, -22).set(BONE.Spine, 0, 6, -4).set(BONE.Chest, 0, 4, 6).set(BONE.Head, 0, -62, 20);
        p.ankle(0, AY, 0.02);
        legTo(p, 1, -0.92, 1.0, 0.08, 0, 1, 0.3, 45);
        reachW(p, 0, 0.12, 1.5, 0.22, 0.4, -1, 0);
        reachW(p, 1, -0.34, 1.0, -0.26, -0.2, -1, 0);
      },
    },
    { t: 0.45, build: chamber(50) },
    { t: 0.6, build: (p) => guard(p) },
  ]);
}

/** Charging energy: deep stance, torso wound to the right, hands cupped together at the right hip, trembling. */
function charge(t: number, p: Pose): void {
  const ph = TAU * t;
  const tr = sin(TAU * 7 * t);
  stand(p);
  p.setRoot(0, HIP_H - 0.17 + 0.012 * sin(ph), -0.02);
  p.set(BONE.Pelvis, 6, -22, 0).set(BONE.Spine, 10 + 0.6 * tr, -8, 0).set(BONE.Chest, 6 + 1.2 * sin(ph), -10, 0);
  p.set(BONE.Head, 4 + 0.8 * tr, 38, 0);
  reach(p, 1, -0.2, 1.0 + 0.008 * tr, -0.04, -0.4, 0, -1);
  reach(p, 0, -0.16, 1.03 - 0.008 * tr, 0.06, 0.4, -0.2, -1);
  p.set(BONE.ULegL, 0, 0, 9).set(BONE.ULegR, 0, 0, -11);
  p.ankle(0, AY, 0.22).ankle(1, AY, -0.2);
  solveLegIK(p);
}

/**
 * H04 power-up (hovering): fists clenched at the hips, elbows driven back and out, chest forward, head bowed, legs
 * hanging apart with soft knees and pointed toes. Built once (reachW = FK), then trembled per frame.
 */
function powerPose(p: Pose): void {
  p.reset();
  p.setRoot(0, HIP_H, -0.01);
  p.set(BONE.Pelvis, 4, 0, 0).set(BONE.Spine, 7, 0, 0).set(BONE.Chest, 9, 0, 0).set(BONE.Head, 12, 0, 0);
  p.set(BONE.ULegL, 6, 0, 9).set(BONE.LLegL, 16).set(BONE.FootL, 38);
  p.set(BONE.ULegR, 4, 0, -9).set(BONE.LLegR, 20).set(BONE.FootR, 40);
  reachW(p, 0, 0.27, 1.0, 0.05, 1, -0.15, -1);
  reachW(p, 1, -0.27, 1.0, 0.05, -1, -0.15, -1);
}

let POWER_POSE: Pose | null = null;
/** H04 power-up loop (1.2 s): the power pose shaking with the gathering ki (8 Hz tremble, a slow chest heave). */
function powerUp(t: number, p: Pose): void {
  if (!POWER_POSE) {
    POWER_POSE = new Pose();
    powerPose(POWER_POSE);
  }
  const ph = (TAU * t) / 1.2;
  const tr = sin(TAU * 8 * t);
  const s = sin(ph);
  p.copy(POWER_POSE);
  p.root[1] += 0.02 * s;
  p.add(BONE.Spine, 0.7 * tr, 0, 0).add(BONE.Chest, 0.9 * tr + 1.4 * s, 0, 0).add(BONE.Head, 0.8 * tr, 0, 0);
  p.add(BONE.UArmL, 1.2 * tr, 0, 0.8 * tr).add(BONE.UArmR, -1.2 * tr, 0, -0.8 * tr);
  p.add(BONE.ULegL, 1.5 * s, 0, 0).add(BONE.ULegR, 1.5 * sin(ph + 1), 0, 0);
}

/**
 * H04 release at the burst: from the power pose the arms fling out wide and down-back, the chest arches, the head
 * goes back (the shout), the legs spread; it holds, then eases toward a hover. 0.9 s one-shot.
 */
function buildPowerBurst(): PoseFn {
  const rel = (k: number) => (p: Pose) => {
    p.reset();
    p.setRoot(0, HIP_H + 0.03 * k, 0);
    p.set(BONE.Pelvis, -3 * k, 0, 0).set(BONE.Spine, -6 * k, 0, 0).set(BONE.Chest, -12 * k, 0, 0).set(BONE.Head, -22 * k + 4 * (1 - k), 0, 0);
    p.set(BONE.ULegL, 4, 0, 8 + 7 * k).set(BONE.LLegL, 10 + 8 * (1 - k)).set(BONE.FootL, 40);
    p.set(BONE.ULegR, 2, 0, -8 - 7 * k).set(BONE.LLegR, 12 + 8 * (1 - k)).set(BONE.FootR, 42);
    reachW(p, 0, 0.3 + 0.36 * k, 1.05 + 0.1 * k, 0.03 - 0.21 * k, 0.4, -1, -0.3);
    reachW(p, 1, -0.3 - 0.36 * k, 1.05 + 0.1 * k, 0.03 - 0.21 * k, -0.4, -1, -0.3);
  };
  return keyed([
    { t: 0, build: (p) => powerPose(p) },
    { t: 0.09, build: rel(1) },
    { t: 0.55, build: rel(0.92) },
    { t: 0.9, build: rel(0.45) },
  ]);
}

/** Firing a beam: braced stance, both arms locked forward, heels of the palms together, recoil tremble. */
function fireBeam(t: number, p: Pose): void {
  const tr = sin(TAU * 9 * t);
  stand(p);
  p.setRoot(0, HIP_H - 0.12, -0.03);
  p.set(BONE.Pelvis, 2, -6, 0).set(BONE.Spine, 4 + 0.8 * tr, -2, 0).set(BONE.Chest, 2, -2, 0).set(BONE.Head, 4, 10, 0);
  reach(p, 0, 0.11, 1.5 + 0.008 * tr, 0.55, 0.5, -1, 0);
  reach(p, 1, 0.01, 1.5 - 0.008 * tr, 0.55, -0.5, -1, 0);
  p.set(BONE.ULegL, 0, 0, 7).set(BONE.ULegR, 0, 0, -9);
  p.ankle(0, AY, 0.3).ankle(1, AY, -0.3, 10);
  solveLegIK(p);
}

/** Holding up a giant orb: both arms straight up, palms toward it, head back, a slow strained sway. 2 s loop. */
function raiseOrb(t: number, p: Pose): void {
  const ph = (TAU * t) / 2;
  const tr = sin(TAU * 6 * t);
  stand(p);
  p.setRoot(0.012 * sin(ph), HIP_H - 0.025, 0);
  p.set(BONE.Pelvis, -2, 0, 1.5 * sin(ph)).set(BONE.Spine, -4).set(BONE.Chest, -8 + 1.5 * sin(ph)).set(BONE.Head, -36 + 2 * sin(ph + 1));
  reach(p, 0, 0.3, 2.05 + 0.006 * tr, 0.04, 1, 0, 0);
  reach(p, 1, -0.3, 2.05 - 0.006 * tr, 0.04, -1, 0, 0);
  p.set(BONE.ULegL, 0, 0, 6).set(BONE.ULegR, 0, 0, -6);
  p.ankle(0, AY, 0.05).ankle(1, AY, -0.05);
  solveLegIK(p);
}

/** Skydiving box position: belly down, back arched, arms out with forearms forward, knees bent. 2 s loop. */
function skydive(t: number, p: Pose): void {
  const ph = (TAU * t) / 2;
  const s = sin(ph);
  p.reset();
  p.setRoot(0, HIP_H, 0);
  p.set(BONE.Pelvis, 88, 0, 2 * s).set(BONE.Spine, -10).set(BONE.Chest, -12 + s).set(BONE.Head, -48);
  reach(p, 0, 0.5, 1.78 + 0.02 * s, -0.1, 1, -0.3, 0);
  reach(p, 1, -0.5, 1.78 - 0.02 * s, -0.1, -1, -0.3, 0);
  legTo(p, 0, 0.3, 0.46 + 0.02 * s, -0.3, 0.2, 0, 1, 30);
  legTo(p, 1, -0.3, 0.46 - 0.02 * s, -0.3, -0.2, 0, 1, 30);
}

/** Flailing in free fall: arms windmilling in opposite phase, legs bicycling, head thrown about. 0.7 s loop. */
function flail(t: number, p: Pose): void {
  const u = t / 0.7;
  const ph = TAU * u;
  p.reset();
  p.setRoot(0, HIP_H, 0);
  p.set(BONE.Pelvis, 8 + 6 * sin(ph), 6 * sin(ph + 1), 4 * sin(ph * 2));
  p.set(BONE.Spine, 4, 8 * sin(ph), 0).set(BONE.Chest, -6, 10 * sin(ph + 0.5), 0);
  p.set(BONE.Head, -14 + 10 * sin(ph * 2), 25 * sin(ph + 2), 8 * sin(ph * 2 + 1));
  p.set(BONE.UArmL, -360 * u, 0, 40 + 12 * sin(ph)).set(BONE.LArmL, -35 + 25 * sin(ph * 2));
  p.set(BONE.UArmR, -360 * u - 180, 0, -40 - 12 * sin(ph)).set(BONE.LArmR, -35 + 25 * sin(ph * 2 + 1));
  p.set(BONE.ULegL, -40 + 38 * sin(ph), 0, 8).set(BONE.LLegL, 55 + 40 * sin(ph + 1.2)).set(BONE.FootL, 25);
  p.set(BONE.ULegR, -40 - 38 * sin(ph), 0, -8).set(BONE.LLegR, 55 - 40 * sin(ph + 1.2)).set(BONE.FootR, 25);
}

/** Seated pilot: hands on the yoke horns, small corrections, eyes on the horizon. 4 s loop. */
function sitPilot(t: number, p: Pose): void {
  sitPose(p);
  const w = TAU / 4;
  const r = (3 * sin(w * t) + 1.5 * sin(w * 2 * t + 1)) * D2R; // yoke roll
  const pz = 0.42 + 0.015 * sin(w * t + 2); // pitch: push / pull
  p.set(BONE.Spine, 1).set(BONE.Chest, 1 + 0.6 * sin(w * 2 * t)).set(BONE.Head, 2 + sin(w * t * 3), 6 * sin(w * t + 0.5), 0);
  reach(p, 0, 0.16 * cos(r), 1.29 + 0.16 * sin(r), pz, 0.6, -1, 0);
  reach(p, 1, -0.16 * cos(r), 1.29 - 0.16 * sin(r), pz, -0.6, -1, 0);
  solveLegIK(p);
}

/** Filming with a phone held up landscape in both hands, eyes on the screen, a slow sway. 4 s loop. */
function phoneFilm(t: number, p: Pose): void {
  idle(t, p, 0.45);
  const w = TAU / 4;
  const sx = 0.025 * sin(w * t);
  const sy = 0.012 * sin(w * 2 * t + 1);
  p.set(BONE.Head, 10 + sin(w * 2 * t), 2 * sin(w * t), 0);
  p.add(BONE.Chest, -2, 0, 0);
  reach(p, 1, -0.03 + sx, 1.44 + sy, 0.34, -1, -0.5, -0.4);
  reach(p, 0, 0.12 + sx, 1.44 + sy, 0.34, 1, -0.5, -0.4);
}

/** Party groove (120 bpm): step-touch with bouncing knees, "raise the roof" pumps melting into a disco point. 2 s loop. */
function dance(t: number, p: Pose): void {
  const beat = TAU * 2 * t;
  const bar = (TAU * t) / 2;
  const b = sin(beat);
  const c = cos(beat);
  const side = sin(bar);
  const w = 0.5 - 0.5 * cos(bar); // 0 = pumps, 1 = disco point
  stand(p);
  p.setRoot(0.07 * side, HIP_H - 0.05 - 0.035 * pos(-c), 0);
  p.set(BONE.Pelvis, 2, 10 * side, -5 * side - 3 * b);
  p.set(BONE.Spine, 4, -6 * side, 3 * b).set(BONE.Chest, -2, -8 * side, 4 * b);
  p.set(BONE.Head, 4 * c, 10 * side + 14 * w, -6 * b);
  const pump = 0.1 * pos(b);
  // right arm: pump (palm up beside the head) → disco point up and out
  reach(p, 1, -0.32 - 0.3 * w, 1.72 + pump * (1 - w) + 0.3 * w, 0.05 + 0.12 * w, -1, -0.6, 0);
  // left arm: pump → hand on the hip
  reach(p, 0, 0.32 - 0.1 * w, 1.72 + pump * (1 - w) - 0.74 * w, 0.05 - 0.05 * w, 1, -0.6 + 0.6 * w, -0.5 * w);
  p.set(BONE.ULegL, 0, 0, 6).set(BONE.ULegR, 0, 0, -6);
  p.ankle(0, AY + 0.05 * pos(b) * (side > 0 ? 1 : 0.3), 0.02, 0).ankle(1, AY + 0.05 * pos(b) * (side < 0 ? 1 : 0.3), -0.02, 0);
  solveLegIK(p);
}

/** Parade march in place: knees high, straight arms swinging, chest proud. 1 s loop. */
function march(t: number, p: Pose): void {
  const ph = TAU * t;
  const s = sin(ph);
  stand(p);
  p.root[1] = HIP_H - 0.006;
  p.set(BONE.Pelvis, 0, -4 * s, 0).set(BONE.Spine, -2, 2 * s, 0).set(BONE.Chest, -6, 4 * s, 0).set(BONE.Head, -4, -3 * s, 0);
  const leg = (side: 0 | 1, phase: number) => {
    const up = Math.pow(pos(sin(phase)), 1.3);
    const ub = side === 0 ? BONE.ULegL : BONE.ULegR;
    p.set(ub, -72 * up, 0, side === 0 ? 2 : -2);
    p.set(ub + 1, 78 * up + 2);
    p.set(ub + 2, 18 * up - 2);
  };
  leg(0, ph);
  leg(1, ph + Math.PI);
  p.set(BONE.UArmL, 42 * s, 0, 6).set(BONE.LArmL, -10).set(BONE.UArmR, -42 * s, 0, -6).set(BONE.LArmR, -10);
}

/** A big friendly wave overhead with the right hand (2 waves per second). 2 s loop. */
function wave(t: number, p: Pose): void {
  idle(t * 2, p, 0.5);
  const w = sin(TAU * 2 * t);
  reach(p, 1, -0.44 + 0.1 * w, 1.86, 0.1, -1, -0.6, 0);
  p.add(BONE.Head, 0, -6, 4).add(BONE.Chest, 0, -3, -2);
}

/** Cowering: crouched low, hands clasped over the head, trembling. 2 s loop. */
function cower(t: number, p: Pose): void {
  const tr = sin(TAU * 6 * t);
  const ph = (TAU * t) / 2;
  stand(p);
  p.setRoot(0, 0.5 + 0.006 * tr, -0.06);
  p.set(BONE.Pelvis, 30).set(BONE.Spine, 28 + tr).set(BONE.Chest, 18).set(BONE.Head, 32 + 1.5 * tr, 8 * sin(ph), 0);
  reach(p, 0, 0.09, 1.74, 0.06, 0.3, 0, 1);
  reach(p, 1, -0.09, 1.74, 0.06, -0.3, 0, 1);
  p.set(BONE.ULegL, 0, 0, 10).set(BONE.ULegR, 0, 0, -10);
  p.ankle(0, AY, 0.18).ankle(1, AY, 0.14);
  solveLegIK(p);
}

/**
 * T8-N10 Bulwark brace: legs planted wide, knees soft, chest up, head tipped back to the shell, both arms spread up
 * and out, palms up, trembling with the load. 2 s loop.
 */
function brace(t: number, p: Pose): void {
  const ph = (TAU * t) / 2;
  const tr = sin(TAU * 7 * t);
  const s = sin(ph);
  stand(p);
  p.setRoot(0.01 * s, HIP_H - 0.1 + 0.01 * s, 0);
  p.set(BONE.Pelvis, -3, 0, 0).set(BONE.Spine, -5 + 0.6 * tr).set(BONE.Chest, -10 + 1.2 * s + 0.8 * tr).set(BONE.Head, -24 + 2 * s);
  reach(p, 0, 0.78, 1.86 + 0.008 * tr, 0.12, 1, 0.5, 0);
  reach(p, 1, -0.78, 1.86 - 0.008 * tr, 0.12, -1, 0.5, 0);
  p.set(BONE.ULegL, 0, 0, 15).set(BONE.ULegR, 0, 0, -15);
  p.ankle(0, AY, 0.06).ankle(1, AY, -0.08);
  solveLegIK(p);
}

/** T8-N10 the last stand: down on one knee (right knee to the ground), chest still up, arms up and out, shaking. 2 s loop. */
function kneel(t: number, p: Pose): void {
  const ph = (TAU * t) / 2;
  const tr = sin(TAU * 9 * t);
  stand(p);
  p.setRoot(0, 0.62 + 0.01 * sin(ph), -0.05);
  p.set(BONE.Pelvis, 6, 0, 0).set(BONE.Spine, -2 + tr).set(BONE.Chest, -8 + 1.5 * tr).set(BONE.Head, -30 + 2 * sin(ph));
  reach(p, 0, 0.7, 1.4 + 0.012 * tr, 0.18, 1, 0.45, 0.1);
  reach(p, 1, -0.7, 1.4 - 0.012 * tr, 0.18, -1, 0.45, 0.1);
  p.set(BONE.ULegL, 0, 0, 8).set(BONE.ULegR, 0, 0, -6);
  p.ankle(0, AY, 0.42).ankle(1, AY, -0.42);
  solveLegIK(p);
}

// ═════════════════════ FR-0002: gestures (one-shots, readable from 15 m; they start and end standing) ═════════════════════
/**
 * Where the live gesture layer (src/npc/gestures.ts) aims lookUp / point, and where waveHi / shrug look: degrees relative
 * to the body (yaw + = its left, pitch + = up). NaN = the clip's own default, which is also what gets baked.
 */
export const gestureAim = { yaw: NaN, pitch: NaN };
const orDef = (v: number, d: number) => (Number.isNaN(v) ? d : v);
const lim = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/** Fist from hanging (k = 0) to a CHEST-frame target (k = 1), swinging out in front so it never cuts through the body. */
function armTo(p: Pose, side: 0 | 1, k: number, x: number, y: number, z: number, px: number, py: number, pz: number, arc = 0.16): void {
  if (k <= 0.001) return;
  const s = side === 0 ? 1 : -1;
  const x0 = s * 0.25, y0 = 0.85, z0 = 0.04;
  const swing = arc * sin(Math.PI * Math.min(1, k));
  reach(p, side, x0 + (x - x0) * k + s * swing * 0.4, y0 + (y - y0) * k, z0 + (z - z0) * k + swing, px * k, py * k, pz * k - (1 - k));
}
/** armTo() with the target given on the HEAD (rest-model coords: eyes y 1.655, face z 0.12), following its nod / turn. */
function armToHead(p: Pose, side: 0 | 1, k: number, x: number, y: number, z: number, px: number, py: number, pz: number, arc = 0.16): void {
  const h = PIVOTS[BONE.Head], b = BONE.Head * 3;
  _eb.set(p.r[b] * D2R, p.r[b + 1] * D2R, p.r[b + 2] * D2R, 'ZXY');
  _rt.set(x - h[0], y - h[1], z - h[2]).applyEuler(_eb);
  armTo(p, side, k, _rt.x + h[0], _rt.y + h[1], _rt.z + h[2], px, py, pz, arc);
}

/** Head tips back to the sky, the right hand comes up to shade the eyes, a slow search left and right. 2 s. */
function lookUp(t: number, p: Pose): void {
  idle(t, p, 0.35);
  const u = win(0, 0.4, 1.6, 2, t);
  const up = lim(orDef(gestureAim.pitch, 40), 8, 72) * u;
  const yaw = lim(orDef(gestureAim.yaw, 0), -75, 75) * u;
  p.add(BONE.Spine, -0.12 * up, 0.1 * yaw, 0).add(BONE.Chest, -0.2 * up, 0.25 * yaw, 0);
  p.set(BONE.Head, 2 * (1 - u) - 0.68 * up, 0.65 * yaw + 9 * u * sin(TAU * 0.8 * (t - 0.4)), 0);
  armToHead(p, 1, win(0.15, 0.6, 1.45, 1.92, t), -0.06, 1.715, 0.165, -1, -0.45, 0.35);
}

/** One big friendly wave: arm up, three sweeps, down. 1.8 s. */
function waveHi(t: number, p: Pose): void {
  idle(t, p, 0.4);
  const k = win(0, 0.32, 1.42, 1.8, t);
  const w = sin(TAU * 2.6 * (t - 0.32)) * win(0.2, 0.4, 1.35, 1.5, t);
  const yaw = lim(orDef(gestureAim.yaw, 0), -70, 70);
  p.add(BONE.Chest, -2 * k, 0.2 * yaw * k, -3 * k);
  p.set(BONE.Head, 2 - 5 * k, (0.7 * yaw - 4) * k, 5 * k);
  p.root[1] += 0.008 * Math.abs(w);
  armTo(p, 1, k, -0.43 + 0.13 * w, 1.84 - 0.03 * Math.abs(w), 0.14, -1, -0.6, 0);
}

/** "Don't ask me": elbows in, forearms out and up, a double lift, head tilted. 1.4 s. */
function shrug(t: number, p: Pose): void {
  idle(t, p, 0.3);
  const k = win(0, 0.24, 0.98, 1.4, t);
  const b = win(0.16, 0.32, 0.42, 0.56, t) + win(0.52, 0.68, 0.92, 1.15, t);
  const yaw = lim(orDef(gestureAim.yaw, 0), -70, 70);
  p.add(BONE.Spine, -2 * k).add(BONE.Chest, 3 * b, 0.2 * yaw * k, 0);
  p.set(BONE.Head, 2 + 5 * b, (0.7 * yaw - 7) * k, 11 * k);
  p.root[1] += 0.012 * b;
  const y = 1.13 + 0.09 * b;
  armTo(p, 0, k, 0.5, y, 0.2, 0.55, -1, -0.45, 0.06);
  armTo(p, 1, k, -0.5, y, 0.2, -0.55, -1, -0.45, 0.06);
}

/** Startled: ducks at once, both arms over the head, trembles, then peeks out and stands up. 1.6 s. */
function duckCover(t: number, p: Pose): void {
  const k = sstep(0, 0.16, t) * (1 - sstep(1.12, 1.58, t));
  const peek = win(0.85, 1.05, 1.15, 1.5, t);
  const tr = sin(TAU * 8 * t) * k;
  stand(p);
  p.setRoot(0, HIP_H - 0.2 * k + 0.004 * tr, -0.05 * k);
  p.set(BONE.Pelvis, 14 * k).set(BONE.Spine, 18 * k + 0.8 * tr).set(BONE.Chest, 14 * k);
  p.set(BONE.Head, 2 + 24 * k - 26 * peek, 14 * peek, 0);
  const a = sstep(0, 0.16, t) * (1 - sstep(1.05, 1.55, t));
  armToHead(p, 0, a, 0.07, 1.79, 0, 0.55, -0.1, 1, 0.24);
  armToHead(p, 1, a, -0.07, 1.8, 0.02, -0.55, -0.1, 1, 0.24);
  p.ankle(0, AY, -0.004 + 0.09 * k).ankle(1, AY, -0.004 - 0.05 * k);
  solveLegIK(p);
}

/** "There!": the right arm shoots out straight at the target with a second jab, the head follows. 1.7 s. */
function point(t: number, p: Pose): void {
  idle(t, p, 0.3);
  const k = win(0, 0.28, 1.25, 1.7, t);
  const yaw = lim(orDef(gestureAim.yaw, 0), -110, 55);
  const el = lim(orDef(gestureAim.pitch, 5), -55, 80);
  p.add(BONE.Spine, 2 * k, 0.1 * yaw * k, 0).add(BONE.Chest, (3 - 0.12 * el) * k, (6 + 0.25 * yaw) * k, 0);
  p.set(BONE.Head, 2 - 0.5 * el * k, (0.5 * yaw - 5) * k, 0);
  const len = ARM_A + ARM_B - 0.004 - 0.12 * win(0.42, 0.54, 0.56, 0.68, t);
  const a = yaw * D2R, e = el * D2R;
  _v.setFromMatrixPosition(fkPose(p)[BONE.UArmR]);
  const x = _v.x + sin(a) * cos(e) * len, y = _v.y + sin(e) * len, z = _v.z + cos(a) * cos(e) * len;
  toBoneFrame(p, BONE.Chest, x, y, z, -0.4, -1, 0);
  armTo(p, 1, k, _rt.x, _rt.y, _rt.z, _rp.x, _rp.y, _rp.z, 0.1);
}

/** Facepalm: the hand comes up, the head drops into it, a slow shake of the head, a sigh. 1.9 s. */
function facepalm(t: number, p: Pose): void {
  idle(t, p, 0.3);
  const k = win(0.02, 0.42, 1.38, 1.88, t);
  const d = win(0.3, 0.5, 1.35, 1.85, t);
  const sigh = win(0.6, 0.95, 1.15, 1.5, t);
  p.add(BONE.Spine, 5 * d + 2 * sigh).add(BONE.Chest, 7 * d + 2 * sigh);
  p.set(BONE.Head, 2 - 5 * win(0, 0.2, 0.26, 0.4, t) + 22 * d, 8 * sin(TAU * 1.15 * (t - 0.55)) * win(0.5, 0.7, 1.2, 1.45, t), 0);
  p.root[1] -= 0.008 * d;
  armToHead(p, 1, k, -0.012, 1.672, 0.158, -0.6, -1, 0.3);
}

// ═════════════════════ FR-0004: getting into things (CPU only, src/npc/poser.ts: never baked) ═════════════════════
/** A hand / foot on a ladder: down one rung (0.3 m) while it holds, up two while it swings. v in cycles. */
const rung = (v: number): number => {
  const f = v - Math.floor(v);
  return f < 0.5 ? 0.3 * (1 - 2 * f) : 0.3 * sstep(0.5, 0.92, f);
};
const rungOut = (v: number): number => {
  const f = v - Math.floor(v);
  return f < 0.5 ? 0 : sin(TAU * (f - 0.5));
};
/** Climbing a vertical ladder 0.34 m ahead, rungs every 0.3 m: u = metres climbed / 0.6 (he moves up with it). */
export function climbPose(u: number, p: Pose): void {
  stand(p);
  const s = sin(TAU * u);
  p.setRoot(0.025 * s, HIP_H - 0.05, -0.08);
  p.set(BONE.Pelvis, 5, 0, 1.5 * s).set(BONE.Spine, 3).set(BONE.Chest, -3, 5 * s, 0).set(BONE.Head, -14, -4 * s, 0);
  reach(p, 0, 0.2, 1.28 + rung(u), 0.4 - 0.07 * rungOut(u), 0.7, -1, -0.2);
  reach(p, 1, -0.2, 1.28 + rung(u + 0.5), 0.4 - 0.07 * rungOut(u + 0.5), -0.7, -1, -0.2);
  p.set(BONE.ULegL, 0, 0, 5).set(BONE.ULegR, 0, 0, -5);
  p.ankle(1, AY + rung(u), 0.2 - 0.09 * rungOut(u), 6).ankle(0, AY + rung(u + 0.5), 0.2 - 0.09 * rungOut(u + 0.5), 6);
  solveLegIK(p);
}
/** Standing, the right hand (side 0: the left) goes out to a door handle (k 0..1). */
export function handlePose(k: number, t: number, side: 0 | 1, p: Pose): void {
  idle(t, p, 0.4);
  const s = side === 0 ? 1 : -1;
  p.add(BONE.Spine, 4 * k).add(BONE.Chest, 3 * k, -s * 6 * k, 0).add(BONE.Head, 10 * k);
  armTo(p, side, k, s * 0.14, 1.04, 0.52, s * 0.7, -1, 0, 0.08);
}
const _seat = new Pose();
/** From standing (k 0) to seated with the hands on the controls (k 1), ducking through the door / over the sill. */
export function sitInPose(k: number, t: number, p: Pose): void {
  sitPilot(t, _seat);
  stand(p);
  const e = sstep(0, 1, k), b = sin(Math.PI * Math.min(1, Math.max(0, k)));
  for (let i = 0; i < p.r.length; i++) {
    const d = _seat.r[i] - p.r[i];
    p.r[i] += (d - 360 * Math.round(d / 360)) * e;
  }
  for (let i = 0; i < 3; i++) p.root[i] += (_seat.root[i] - p.root[i]) * e;
  p.add(BONE.Spine, 16 * b).add(BONE.Chest, 10 * b).add(BONE.Head, -8 * b);
  p.add(BONE.ULegR, -34 * b).add(BONE.LLegR, 40 * b); // one leg over first
}

function defs(): ClipDef[] {
  const hopL = buildHopL();
  const jab = buildJab();
  return [
    { id: CLIP.idle, name: 'idle', duration: 4, loop: true, fps: 20, fn: (t, p) => idle(t, p) },
    { id: CLIP.walk, name: 'walk', duration: 1, loop: true, fps: 30, fn: walk },
    { id: CLIP.run, name: 'run', duration: 0.66, loop: true, fps: 30, fn: run },
    { id: CLIP.flee, name: 'flee', duration: 0.6, loop: true, fps: 30, fn: flee },
    { id: CLIP.talk, name: 'talk', duration: 4, loop: true, fps: 20, fn: talk },
    { id: CLIP.phone, name: 'phone', duration: 4, loop: true, fps: 20, fn: phone },
    { id: CLIP.lookAround, name: 'lookAround', duration: 4, loop: true, fps: 20, fn: lookAround },
    { id: CLIP.armsCrossed, name: 'armsCrossed', duration: 4, loop: true, fps: 20, fn: armsCrossed },
    { id: CLIP.sit, name: 'sit', duration: 4, loop: true, fps: 20, fn: sit },
    { id: CLIP.sitPhone, name: 'sitPhone', duration: 4, loop: true, fps: 20, fn: sitPhone },
    { id: CLIP.sitDown, name: 'sitDown', duration: 1, loop: false, fps: 30, fn: buildSitDown(), rootStartZ: SIT_STAND_Z },
    { id: CLIP.standUp, name: 'standUp', duration: 1, loop: false, fps: 30, fn: buildStandUp(), rootEndZ: SIT_STAND_Z },
    { id: CLIP.dive, name: 'dive', duration: 1, loop: false, fps: 30, fn: buildDive() },
    { id: CLIP.hopL, name: 'hopL', duration: 0.8, loop: false, fps: 30, fn: hopL },
    { id: CLIP.hopR, name: 'hopR', duration: 0.8, loop: false, fps: 30, fn: mirrored(hopL) },
    { id: CLIP.stumble, name: 'stumble', duration: 1.2, loop: false, fps: 30, fn: buildStumble() },
    { id: CLIP.fallBack, name: 'fallBack', duration: 1, loop: false, fps: 30, fn: buildFallBack(), rootStartZ: 0.55 },
    { id: CLIP.tumble, name: 'tumble', duration: 0.8, loop: true, fps: 30, fn: tumble },
    { id: CLIP.relaxB, name: 'relaxB', duration: 2, loop: true, fps: 15, fn: relax(false) },
    { id: CLIP.relaxF, name: 'relaxF', duration: 2, loop: true, fps: 15, fn: relax(true) },
    { id: CLIP.lieBack, name: 'lieBack', duration: 2, loop: true, fps: 15, fn: lie(false) },
    { id: CLIP.lieFront, name: 'lieFront', duration: 2, loop: true, fps: 15, fn: lie(true) },
    { id: CLIP.getUpBack, name: 'getUpBack', duration: 2.2, loop: false, fps: 30, fn: buildGetUpBack(), rootEndZ: 0.42 },
    { id: CLIP.getUpFront, name: 'getUpFront', duration: 2.2, loop: false, fps: 30, fn: buildGetUpFront(), rootEndZ: -0.3 },
    { id: CLIP.flinch, name: 'flinch', duration: 0.7, loop: false, fps: 30, fn: buildFlinch() },
    { id: CLIP.cheer, name: 'cheer', duration: 2, loop: true, fps: 24, fn: cheer },
    { id: CLIP.clap, name: 'clap', duration: 1, loop: true, fps: 24, fn: clap },
    { id: CLIP.jump, name: 'jump', duration: 1, loop: true, fps: 24, fn: jump },
    { id: CLIP.sway, name: 'sway', duration: 2, loop: true, fps: 20, fn: sway },
    { id: CLIP.sitPanic, name: 'sitPanic', duration: 2, loop: true, fps: 24, fn: sitPanic },
    { id: CLIP.sitBrace, name: 'sitBrace', duration: 2, loop: true, fps: 15, fn: sitBrace },
    { id: CLIP.sitLookPX, name: 'sitLookPX', duration: 4, loop: true, fps: 15, fn: sitLookPX },
    { id: CLIP.sitLookNX, name: 'sitLookNX', duration: 4, loop: true, fps: 15, fn: mirrored(sitLookPX) },
    // part 4 (C01)
    { id: CLIP.hover, name: 'hover', duration: 2, loop: true, fps: 15, fn: hover },
    { id: CLIP.flyFwd, name: 'flyFwd', duration: 1, loop: true, fps: 20, fn: flyFwd },
    { id: CLIP.jabL, name: 'jabL', duration: 0.28, loop: false, fps: 60, fn: jab },
    { id: CLIP.jabR, name: 'jabR', duration: 0.28, loop: false, fps: 60, fn: mirrored(jab) },
    { id: CLIP.hook, name: 'hook', duration: 0.4, loop: false, fps: 50, fn: buildHook() },
    { id: CLIP.uppercut, name: 'uppercut', duration: 0.5, loop: false, fps: 50, fn: buildUppercut() },
    { id: CLIP.kick, name: 'kick', duration: 0.45, loop: false, fps: 50, fn: buildKick() },
    { id: CLIP.roundhouse, name: 'roundhouse', duration: 0.6, loop: false, fps: 50, fn: buildRoundhouse() },
    { id: CLIP.charge, name: 'charge', duration: 1, loop: true, fps: 24, fn: charge },
    { id: CLIP.fireBeam, name: 'fireBeam', duration: 1, loop: true, fps: 24, fn: fireBeam },
    { id: CLIP.raiseOrb, name: 'raiseOrb', duration: 2, loop: true, fps: 15, fn: raiseOrb },
    { id: CLIP.skydive, name: 'skydive', duration: 2, loop: true, fps: 15, fn: skydive },
    { id: CLIP.flail, name: 'flail', duration: 0.7, loop: true, fps: 30, fn: flail },
    { id: CLIP.sitPilot, name: 'sitPilot', duration: 4, loop: true, fps: 10, fn: sitPilot },
    { id: CLIP.phoneFilm, name: 'phoneFilm', duration: 4, loop: true, fps: 10, fn: phoneFilm },
    { id: CLIP.dance, name: 'dance', duration: 2, loop: true, fps: 24, fn: dance },
    { id: CLIP.march, name: 'march', duration: 1, loop: true, fps: 24, fn: march },
    { id: CLIP.wave, name: 'wave', duration: 2, loop: true, fps: 20, fn: wave },
    { id: CLIP.cower, name: 'cower', duration: 2, loop: true, fps: 15, fn: cower },
    { id: CLIP.guard, name: 'guard', duration: 1.25, loop: true, fps: 20, fn: guardLoop },
    { id: CLIP.heroLand, name: 'heroLand', duration: 1.3, loop: false, fps: 30, fn: buildHeroLand() },
    { id: CLIP.hammer, name: 'hammer', duration: 0.4, loop: false, fps: 50, fn: buildHammer() },
    { id: CLIP.powerUp, name: 'powerUp', duration: 1.2, loop: true, fps: 24, fn: powerUp },
    { id: CLIP.powerBurst, name: 'powerBurst', duration: 0.9, loop: false, fps: 30, fn: buildPowerBurst() },
    { id: CLIP.brace, name: 'brace', duration: 2, loop: true, fps: 15, fn: brace },
    { id: CLIP.kneel, name: 'kneel', duration: 2, loop: true, fps: 15, fn: kneel },
    { id: CLIP.lookUp, name: 'lookUp', duration: 2, loop: false, fps: 20, fn: lookUp },
    { id: CLIP.waveHi, name: 'waveHi', duration: 1.8, loop: false, fps: 24, fn: waveHi },
    { id: CLIP.shrug, name: 'shrug', duration: 1.4, loop: false, fps: 20, fn: shrug },
    { id: CLIP.duckCover, name: 'duckCover', duration: 1.6, loop: false, fps: 30, fn: duckCover },
    { id: CLIP.point, name: 'point', duration: 1.7, loop: false, fps: 20, fn: point },
    { id: CLIP.facepalm, name: 'facepalm', duration: 1.9, loop: false, fps: 20, fn: facepalm },
  ];
}

let _defs: ClipDef[] | null = null;
/** Every clip definition, built once, indexed by clip id. */
function clipDefs(): ClipDef[] {
  if (!_defs) _defs = defs().sort((a, b) => a.id - b.id);
  return _defs;
}

/**
 * Evaluate a clip on the CPU (live pose path): the same pose the baker samples, at any time (loops wrap, one-shots
 * clamp). Allocation-free. Returns out.
 */
export function evalClip(id: number, t: number, out: Pose): Pose {
  const list = clipDefs();
  const d = list[id] ?? list[CLIP.idle];
  let tt = t;
  if (d.loop) {
    tt %= d.duration;
    if (tt < 0) tt += d.duration;
  } else tt = Math.min(d.duration, Math.max(0, tt));
  out.reset();
  d.fn(tt, out);
  return out;
}

/** Clip duration in seconds (one-shots) / loop length. */
export function clipDuration(id: number): number {
  return (clipDefs()[id] ?? clipDefs()[0]).duration;
}
/** True if the clip loops. */
export function clipLoops(id: number): boolean {
  return (clipDefs()[id] ?? clipDefs()[0]).loop;
}

export interface BakedClips {
  texture: THREE.DataTexture;
  clips: ClipInfo[];
  rows: number;
}

/** Bake every clip into an RGBA32F texture: width = bones × 3 texels (rows of the 3x4 skin matrix), height = frames. */
export function bakeClips(): BakedClips {
  const list = clipDefs();
  const clips: ClipInfo[] = [];
  let rows = 0;
  for (const d of list) {
    const frames = d.loop ? Math.max(2, Math.round(d.duration * d.fps)) : Math.round(d.duration * d.fps) + 1;
    clips.push({
      name: d.name,
      start: rows,
      frames,
      fps: d.fps,
      duration: d.duration,
      loop: d.loop,
      rootStartZ: d.rootStartZ ?? 0,
      rootEndZ: d.rootEndZ ?? 0,
    });
    rows += frames;
  }
  const width = SKIN_ROW_TEXELS;
  const data = new Float32Array(width * rows * 4);
  const pose = new Pose();
  for (let ci = 0; ci < list.length; ci++) {
    const d = list[ci];
    const info = clips[ci];
    for (let f = 0; f < info.frames; f++) {
      const t = d.loop ? (f / info.frames) * d.duration : Math.min(d.duration, f / d.fps);
      pose.reset();
      d.fn(t, pose);
      writeSkinRow(fkPose(pose), data, info.start + f);
    }
  }
  const texture = new THREE.DataTexture(data, width, rows, THREE.RGBAFormat, THREE.FloatType);
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.flipY = false;
  texture.needsUpdate = true;
  return { texture, clips, rows };
}
