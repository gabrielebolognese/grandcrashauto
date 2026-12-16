import * as THREE from 'three';
import { RIG_SPECIES, SPECIES, type SpeciesDef } from './species';
import type { HerdSpecies } from './types';

/**
 * C05 · the quadruped rig (14 bones, shared by every species with per-species pivots) + procedural clips baked into
 * ONE RGBA32F texture (the C01 `writeSkinRow` layout: 3 texels per bone per row = the 3×4 skin matrix rows).
 * Model space: +X = the animal's LEFT, +Y up, +Z forward, origin on the ground under the middle of the body.
 * Rotation signs (Euler YXZ, local): rx > 0 swings a leg / the tail BACK and lowers the neck / head (nose down).
 */
export const QB = {
  pelvis: 0, spine: 1, chest: 2, neck: 3, head: 4, tail: 5,
  uFL: 6, lFL: 7, uFR: 8, lFR: 9, uRL: 10, lRL: 11, uRR: 12, lRR: 13,
} as const;
export const QN = 14;
export const PARENT = Int8Array.of(-1, 0, 1, 2, 3, 0, 2, 6, 2, 8, 0, 10, 0, 12);
/** Floats per baked row (14 bones × 12). */
export const ROW_FLOATS = QN * 12;

export const CLIP = { idle: 0, graze: 1, walk: 2, trot: 3, gallop: 4, lie: 5, getUp: 6, tumble: 7, rear: 8, alert: 9 } as const;
export const NCLIP = 10;
export const CLIP_FRAMES = [24, 24, 16, 12, 12, 8, 20, 12, 20, 8];
export const CLIP_LOOP = [true, true, true, true, true, true, false, true, false, false];
/** Seconds per loop / clip (locomotion clips are driven by phase: 1 = one stride). */
export const CLIP_DUR = [4.5, 3.2, 1, 1, 1, 4, 1.8, 0.7, 1.7, 0.45];
export const CYCLE = [false, false, true, true, true, false, false, false, false, false];

/** Per-species rig: pivots (bind, model space) + the key points the ragdoll and the model share. */
export interface Rig {
  sp: SpeciesDef;
  piv: Float32Array; // QN × 3
  belly: number;
  legY: number;
  zR: number;
  zF: number;
  legX: number;
  /** Knee / hock pivots (front, rear) y; hoof y = 0. */
  kneeF: number;
  kneeR: number;
  /** Rear knee z offset (the hock sits a little behind the hip). */
  hockZ: number;
  neckBase: THREE.Vector3;
  headPiv: THREE.Vector3;
  /** Head direction (unit), head centre, muzzle tip. */
  headDir: THREE.Vector3;
  headC: THREE.Vector3;
  muzzle: THREE.Vector3;
  tailPiv: THREE.Vector3;
  tailDir: THREE.Vector3;
  /** Stride lengths (m per cycle) walk / trot / gallop. */
  stride: [number, number, number];
  /** Neck drop (rad) that brings the muzzle to the grass. */
  grazeDrop: number;
}

export function makeRig(sp: SpeciesDef): Rig {
  const belly = sp.H - sp.depth;
  const legY = belly + sp.depth * 0.3;
  const zR = -sp.L / 2, zF = sp.L / 2;
  const legX = sp.W * 0.62;
  const kneeF = legY * 0.47, kneeR = legY * 0.42;
  const hockZ = -Math.min(0.12, legY * 0.09);
  const neckBase = new THREE.Vector3(0, belly + sp.depth * 0.74, zF + sp.depth * 0.14);
  const headPiv = neckBase.clone().add(new THREE.Vector3(0, Math.sin(sp.neckA), Math.cos(sp.neckA)).multiplyScalar(sp.neck));
  const headDir = new THREE.Vector3(0, -Math.sin(sp.headA), Math.cos(sp.headA));
  const headC = headPiv.clone().addScaledVector(headDir, sp.head * 0.45);
  const muzzle = headPiv.clone().addScaledVector(headDir, sp.head);
  const tailPiv = new THREE.Vector3(0, belly + sp.depth * 0.84, zR - sp.depth * 0.3);
  const tailDir = new THREE.Vector3(0, -Math.cos(sp.tailA), -Math.sin(sp.tailA));
  const piv = new Float32Array(QN * 3);
  const put = (b: number, x: number, y: number, z: number) => piv.set([x, y, z], b * 3);
  put(QB.pelvis, 0, legY, zR);
  put(QB.spine, 0, legY, -sp.L * 0.08);
  put(QB.chest, 0, legY, sp.L * 0.22);
  put(QB.neck, neckBase.x, neckBase.y, neckBase.z);
  put(QB.head, headPiv.x, headPiv.y, headPiv.z);
  put(QB.tail, tailPiv.x, tailPiv.y, tailPiv.z);
  for (const s of [1, -1]) {
    const L = s > 0;
    put(L ? QB.uFL : QB.uFR, s * legX, legY, zF);
    put(L ? QB.lFL : QB.lFR, s * legX, kneeF, zF + 0.02);
    put(L ? QB.uRL : QB.uRR, s * legX, legY, zR);
    put(L ? QB.lRL : QB.lRR, s * legX, kneeR, zR + hockZ);
  }
  const rig: Rig = {
    sp, piv, belly, legY, zR, zF, legX, kneeF, kneeR, hockZ, neckBase, headPiv, headDir, headC, muzzle, tailPiv, tailDir,
    stride: [Math.max(0.5, legY * 1.35), Math.max(0.8, legY * 2.3), Math.max(1.4, legY * 4.6)],
    grazeDrop: 0,
  };
  // neck drop for grazing: first angle where the muzzle reaches ~6 cm over the grass
  for (let d = 0; d <= 2.3; d += 0.02) {
    const a = sp.neckA - d;
    const hx = neckBase.y + Math.sin(a) * sp.neck;
    const tip = hx - Math.sin(sp.headA + d * 0.6) * sp.head;
    rig.grazeDrop = d;
    if (tip <= 0.06) break;
  }
  return rig;
}

export const RIGS: Record<string, Rig> = {};
for (const id of RIG_SPECIES) RIGS[id] = makeRig(SPECIES[id]);

// ─────────────────────────────── poses ───────────────────────────────
/** Pose: rx, ry, rz per bone (QN × 3) + root offset dx, dy, dz. */
export type QPose = Float32Array;
const POSE_LEN = QN * 3 + 3;
const newPose = (): QPose => new Float32Array(POSE_LEN);
const R = (P: QPose, b: number, rx: number, ry = 0, rz = 0) => {
  P[b * 3] += rx;
  P[b * 3 + 1] += ry;
  P[b * 3 + 2] += rz;
};
const ROOT = (P: QPose, dx: number, dy: number, dz: number) => {
  P[QN * 3] += dx;
  P[QN * 3 + 1] += dy;
  P[QN * 3 + 2] += dz;
};
const TAU = Math.PI * 2;
const ss = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
function lerpPose(a: QPose, b: QPose, t: number, out: QPose): QPose {
  for (let i = 0; i < POSE_LEN; i++) out[i] = a[i] + (b[i] - a[i]) * t;
  return out;
}

/** Legs in order FL, FR, RL, RR: [upper, lower, front?, side (+1 left)]. */
const LEGS: [number, number, boolean, number][] = [
  [QB.uFL, QB.lFL, true, 1],
  [QB.uFR, QB.lFR, true, -1],
  [QB.uRL, QB.lRL, false, 1],
  [QB.uRR, QB.lRR, false, -1],
];

interface Gait {
  off: [number, number, number, number];
  duty: number;
  A: number;
  K: number;
  bob: number;
  beats: number;
}
const GAITS: Gait[] = [
  { off: [0.25, 0.75, 0, 0.5], duty: 0.64, A: 0.3, K: 0.75, bob: 0.018, beats: 2 }, // walk (4-beat)
  { off: [0, 0.5, 0.5, 0], duty: 0.46, A: 0.42, K: 1.05, bob: 0.045, beats: 2 }, // trot (diagonals)
  { off: [0.46, 0.57, 0, 0.11], duty: 0.36, A: 0.72, K: 1.35, bob: 0.08, beats: 1 }, // gallop (rotary)
];

function locomotion(P: QPose, rig: Rig, g: number, p: number): void {
  const G = GAITS[g];
  const sp = rig.sp;
  const k = sp.wool || sp.snout ? 0.8 : 1;
  for (let i = 0; i < 4; i++) {
    const [u, l, front] = LEGS[i];
    const q = (((p + G.off[i]) % 1) + 1) % 1;
    let ang: number, flex: number;
    if (q < G.duty) {
      const s = q / G.duty;
      ang = G.A * (1 - 2 * s);
      flex = 0.08 * Math.sin(Math.PI * s);
    } else {
      const s = (q - G.duty) / (1 - G.duty);
      ang = -G.A + 2 * G.A * (0.5 - 0.5 * Math.cos(Math.PI * s));
      flex = G.K * Math.sin(Math.PI * s);
    }
    ang *= k;
    R(P, u, -ang - (front ? flex * 0.22 : -flex * 0.1));
    R(P, l, front ? flex : flex * 0.85);
  }
  if (g === 2) {
    const s = Math.sin(TAU * p);
    ROOT(P, 0, G.bob * (0.5 + 0.5 * Math.sin(TAU * p + 1.2)) - G.bob * 0.4, 0);
    R(P, QB.pelvis, 0.09 * s);
    R(P, QB.spine, -0.08 * s);
    R(P, QB.chest, -0.07 * Math.sin(TAU * p + 0.6));
    R(P, QB.neck, 0.16 * Math.sin(TAU * p + 2) + 0.12);
    R(P, QB.head, -0.1 * Math.sin(TAU * p + 2.4));
    R(P, QB.tail, (sp.tailA > 0.9 ? 0.2 : 0.95) + 0.12 * Math.sin(2 * TAU * p));
  } else {
    ROOT(P, 0, -G.bob * (0.5 + 0.5 * Math.cos(2 * TAU * p)), 0);
    R(P, QB.pelvis, 0, 0, 0.025 * Math.sin(TAU * p) * (g === 0 ? 1 : 0.5));
    R(P, QB.neck, (g === 0 ? 0.07 : 0.04) * Math.sin(2 * TAU * p) + (g === 1 ? 0.06 : 0));
    R(P, QB.tail, g === 1 ? 0.35 : 0.05, 0.22 * Math.sin(TAU * p));
  }
}

function lie(P: QPose, rig: Rig, t: number): void {
  ROOT(P, 0, -(rig.belly - 0.05), 0);
  for (const [u, l, front, side] of LEGS) {
    if (front) {
      R(P, u, 1.45, 0, side * 0.05);
      R(P, l, -2.7);
    } else {
      R(P, u, -1.25, 0, side * 0.32);
      R(P, l, 2.55);
    }
  }
  R(P, QB.pelvis, 0, 0, 0.09);
  R(P, QB.chest, 0, 0, -0.04);
  R(P, QB.spine, 0.015 * Math.sin(TAU * t));
  R(P, QB.neck, 0.22 + 0.03 * Math.sin(TAU * t + 1), 0.25);
  R(P, QB.tail, 0.05, 0.3);
}

function graze(P: QPose, rig: Rig, t: number): void {
  const root = rig.sp.snout;
  R(P, QB.neck, rig.grazeDrop + 0.05 * Math.sin(TAU * 3 * t), 0.18 * Math.sin(TAU * t));
  R(P, QB.head, (root ? 0.35 : 0.22) + (root ? 0.18 : 0.08) * Math.sin(TAU * 6 * t));
  R(P, QB.uFL, -0.06);
  R(P, QB.uFR, 0.08);
  R(P, QB.tail, 0.05, 0.35 * Math.sin(TAU * 2 * t));
  R(P, QB.pelvis, 0, 0, 0.015 * Math.sin(TAU * t));
}

function idle(P: QPose, _rig: Rig, t: number): void {
  R(P, QB.neck, 0.05 * Math.sin(TAU * 2 * t + 1), 0.32 * Math.sin(TAU * t));
  R(P, QB.head, 0.06 * Math.sin(TAU * 3 * t), 0.1 * Math.sin(TAU * t + 0.5));
  R(P, QB.tail, 0.04, 0.45 * Math.sin(TAU * 3 * t) * (0.5 + 0.5 * Math.sin(TAU * t)));
  R(P, QB.pelvis, 0, 0, 0.02 * Math.sin(TAU * t));
  R(P, QB.uRL, 0.04 * (0.5 + 0.5 * Math.sin(TAU * t)));
  R(P, QB.lRL, 0.12 * (0.5 + 0.5 * Math.sin(TAU * t)));
}

function alert(P: QPose, _rig: Rig, t: number): void {
  const k = ss(0, 1, t);
  R(P, QB.neck, -0.38 * k);
  R(P, QB.head, -0.18 * k);
  R(P, QB.tail, 0.3 * k);
  ROOT(P, 0, 0.01 * k, 0);
}

function tumble(P: QPose, _rig: Rig, t: number): void {
  for (let i = 0; i < 4; i++) {
    const [u, l, , side] = LEGS[i];
    const o = i * 0.27;
    R(P, u, 0.85 * Math.sin(TAU * (2 * t + o)), 0, side * (0.35 + 0.3 * Math.sin(TAU * (t + o))));
    R(P, l, 0.9 + 0.75 * Math.sin(TAU * (2 * t + o + 0.3)));
  }
  R(P, QB.neck, 0.45 * Math.sin(TAU * t), 0.45 * Math.sin(TAU * (t + 0.25)));
  R(P, QB.head, 0.3 * Math.sin(TAU * 2 * t));
  R(P, QB.tail, 1.1 + 0.4 * Math.sin(TAU * 2 * t), 0.4 * Math.sin(TAU * t));
  R(P, QB.spine, 0.12 * Math.sin(TAU * t));
}

function rear(P: QPose, rig: Rig, t: number): void {
  const up = ss(0, 0.28, t) * (1 - ss(0.72, 1, t));
  const paw = Math.sin(TAU * 2.2 * t);
  R(P, QB.pelvis, -0.85 * up);
  ROOT(P, 0, 0.08 * up, -0.05 * up);
  R(P, QB.uRL, 0.85 * up - 0.12 * up);
  R(P, QB.uRR, 0.85 * up - 0.12 * up);
  R(P, QB.lRL, 0.25 * up);
  R(P, QB.lRR, 0.25 * up);
  R(P, QB.uFL, (-1.0 + 0.45 * paw) * up);
  R(P, QB.lFL, (1.5 + 0.5 * paw) * up);
  R(P, QB.uFR, (-0.8 - 0.45 * paw) * up);
  R(P, QB.lFR, (1.6 - 0.5 * paw) * up);
  R(P, QB.neck, -0.35 * up + 0.15 * up * Math.sin(TAU * 1.5 * t));
  R(P, QB.head, -0.25 * up);
  R(P, QB.tail, 0.6 * up);
  void rig;
}

const _lie = newPose(), _kneel = newPose(), _stand = newPose();
function getUp(P: QPose, rig: Rig, t: number): void {
  _lie.fill(0);
  lie(_lie, rig, 0);
  _stand.fill(0);
  _kneel.fill(0);
  // rear end up first (cows), front still kneeling
  ROOT(_kneel, 0, -rig.belly * 0.42, 0);
  R(_kneel, QB.pelvis, 0.32);
  R(_kneel, QB.uFL, 0.95);
  R(_kneel, QB.lFL, -2.0);
  R(_kneel, QB.uFR, 0.95);
  R(_kneel, QB.lFR, -2.0);
  R(_kneel, QB.uRL, -0.32);
  R(_kneel, QB.uRR, -0.32);
  R(_kneel, QB.neck, -0.2);
  if (t < 0.45) lerpPose(_lie, _kneel, ss(0.05, 0.45, t), P);
  else lerpPose(_kneel, _stand, ss(0.45, 0.9, t), P);
}

const POSE_FNS: ((P: QPose, rig: Rig, t: number) => void)[] = [
  idle,
  graze,
  (P, r, t) => locomotion(P, r, 0, t),
  (P, r, t) => locomotion(P, r, 1, t),
  (P, r, t) => locomotion(P, r, 2, t),
  lie,
  getUp,
  tumble,
  rear,
  alert,
];

// ─────────────────────────────── FK + bake ───────────────────────────────
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _m = new THREE.Matrix4();
const _t = new THREE.Matrix4();
const WORLD: THREE.Matrix4[] = Array.from({ length: QN }, () => new THREE.Matrix4());

/** Bone world (model-space) matrices of a pose. Shared result. */
export function fk(rig: Rig, P: QPose): THREE.Matrix4[] {
  const pv = rig.piv;
  for (let b = 0; b < QN; b++) {
    _e.set(P[b * 3], P[b * 3 + 1], P[b * 3 + 2], 'YXZ');
    _m.makeRotationFromEuler(_e);
    const p = PARENT[b];
    if (p < 0) {
      _t.makeTranslation(pv[0] + P[QN * 3], pv[1] + P[QN * 3 + 1], pv[2] + P[QN * 3 + 2]);
      WORLD[b].multiplyMatrices(_t, _m);
    } else {
      _t.makeTranslation(pv[b * 3] - pv[p * 3], pv[b * 3 + 1] - pv[p * 3 + 1], pv[b * 3 + 2] - pv[p * 3 + 2]);
      WORLD[b].multiplyMatrices(WORLD[p], _t).multiply(_m);
    }
  }
  return WORLD;
}

const _skin = new THREE.Matrix4();
/** Skin matrices (world × inverse bind) of every bone into a row (3 × vec4 per bone, rows of the 3×4). */
export function writeRow(rig: Rig, world: readonly THREE.Matrix4[], data: Float32Array, row: number): void {
  const base = row * ROW_FLOATS;
  const pv = rig.piv;
  for (let b = 0; b < QN; b++) {
    _skin.makeTranslation(-pv[b * 3], -pv[b * 3 + 1], -pv[b * 3 + 2]).premultiply(world[b]);
    const e = _skin.elements;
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

export interface BakedAnimals {
  texture: THREE.DataTexture;
  /** CPU copy of every row (ragdoll launches read the current pose). */
  data: Float32Array;
  /** First row of clip c of rig species s: start[s * NCLIP + c]. */
  start: Int32Array;
  rows: number;
  /** Rig species index by id (−1 = rigid). */
  index: Record<string, number>;
}

/** Bake every clip of every rig species (~1.3k rows, ~5 ms once). */
export function bakeAnimals(): BakedAnimals {
  const nS = RIG_SPECIES.length;
  let perS = 0;
  for (let c = 0; c < NCLIP; c++) perS += CLIP_FRAMES[c];
  const rows = nS * perS;
  const width = QN * 3;
  const data = new Float32Array(width * rows * 4);
  const start = new Int32Array(nS * NCLIP);
  const index: Record<string, number> = {};
  const P = newPose();
  let row = 0;
  RIG_SPECIES.forEach((id, s) => {
    index[id] = s;
    const rig = RIGS[id];
    for (let c = 0; c < NCLIP; c++) {
      start[s * NCLIP + c] = row;
      const n = CLIP_FRAMES[c];
      for (let f = 0; f < n; f++) {
        const t = CLIP_LOOP[c] ? f / n : f / (n - 1);
        P.fill(0);
        POSE_FNS[c](P, rig, t);
        writeRow(rig, fk(rig, P), data, row++);
      }
    }
  });
  const texture = new THREE.DataTexture(data, width, rows, THREE.RGBAFormat, THREE.FloatType);
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return { texture, data, start, rows, index };
}

/** Rows + lerp of clip c at time t (seconds; cycles: phase in strides) for rig species s. Writes into out[o..o+2]. */
export function clipRows(b: BakedAnimals, s: number, c: number, t: number, out: Float32Array, o: number): void {
  const n = CLIP_FRAMES[c];
  const st = b.start[s * NCLIP + c];
  if (CLIP_LOOP[c]) {
    let u = CYCLE[c] ? t : t / CLIP_DUR[c];
    u -= Math.floor(u);
    const f = u * n;
    const i0 = Math.floor(f);
    out[o] = st + i0;
    out[o + 1] = st + ((i0 + 1) % n);
    out[o + 2] = f - i0;
  } else {
    const u = Math.min(1, Math.max(0, t / CLIP_DUR[c])) * (n - 1);
    const i0 = Math.min(n - 2, Math.floor(u));
    out[o] = st + i0;
    out[o + 1] = st + i0 + 1;
    out[o + 2] = u - i0;
  }
}

export const rigOf = (sp: HerdSpecies): Rig | null => RIGS[sp] ?? null;
