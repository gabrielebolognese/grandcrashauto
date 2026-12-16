import * as THREE from 'three';
import { evalClip, fkPose, Pose } from '../../npc/clips';
import { BONE, NUM_BONES, PIVOTS } from '../../npc/rig';
import { HAND_OFF, HEAD_OFF, MASS, NP, P, P_BONE, REST, TORSO_C, TORSO_MASS } from './body';
import { len3 } from '../../npc/nogc';

/**
 * C03 · particles ↔ bones.
 *  - skinBody(): 13 particle positions → 14 skin matrices (rows of world · T(−pivot), the LivePoses texel layout),
 *    relative to an anchor and divided by the body scale (the instance matrix is T(anchor) · S(scale)). Torso bones
 *    take the torso frame; each limb bone is the rotation taking its rest direction to the segment, applied to the
 *    parent's rotation (twist carried from the torso); feet ride the shins (toes a little pointed); the head turns
 *    toward its particle from the neck.
 *  - particlesFromBones(): a pose (fkPose bone matrices, model space) → particle positions through a placement.
 *  - torsoTable(): a clip sampled into torso-frame particle offsets (the flail pose drive).
 */

const SKIN_FLOATS = NUM_BONES * 12;
export const SKIN_ROW = SKIN_FLOATS;

// scratch (module scope: allocation-free)
const R_T = new Float32Array(9); // torso
const R_A = new Float32Array(9); // upper limb
const R_B = new Float32Array(9); // lower limb
const R_F = new Float32Array(9); // foot / head
const _c = new Float32Array(3);
const TOE = (25 * Math.PI) / 180;
const TOE_C = Math.cos(TOE);
const TOE_S = Math.sin(TOE);

/** Rest directions (unit) of the bone segments: [from particle, to particle]. */
function restDir(i: number, j: number): [number, number, number] {
  const x = REST[j * 3] - REST[i * 3], y = REST[j * 3 + 1] - REST[i * 3 + 1], z = REST[j * 3 + 2] - REST[i * 3 + 2];
  const l = len3(x, y, z) || 1;
  return [x / l, y / l, z / l];
}
const D_UARM_L = restDir(P.shL, P.elbL);
const D_LARM_L = restDir(P.elbL, P.handL);
const D_UARM_R = restDir(P.shR, P.elbR);
const D_LARM_R = restDir(P.elbR, P.handR);
const D_ULEG_L = restDir(P.hipL, P.kneeL);
const D_LLEG_L = restDir(P.kneeL, P.footL);
const D_ULEG_R = restDir(P.hipR, P.kneeR);
const D_LLEG_R = restDir(P.kneeR, P.footR);
const HL = len3(HEAD_OFF[0], HEAD_OFF[1], HEAD_OFF[2]);
const D_HEAD: [number, number, number] = [HEAD_OFF[0] / HL, HEAD_OFF[1] / HL, HEAD_OFF[2] / HL];

/** Gram-Schmidt torso frame of 13 particles at X[o..] → R (columns left, up, forward), centroid → c. */
function torso(X: Float32Array, o: number, R: Float32Array, c: Float32Array): void {
  const hl = o + P.hipL * 3, hr = o + P.hipR * 3, sl = o + P.shL * 3, sr = o + P.shR * 3;
  let ux = (X[sl] + X[sr] - X[hl] - X[hr]) * 0.5, uy = (X[sl + 1] + X[sr + 1] - X[hl + 1] - X[hr + 1]) * 0.5, uz = (X[sl + 2] + X[sr + 2] - X[hl + 2] - X[hr + 2]) * 0.5;
  let l = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
  ux /= l;
  uy /= l;
  uz /= l;
  let lx = X[sl] - X[sr] + X[hl] - X[hr], ly = X[sl + 1] - X[sr + 1] + X[hl + 1] - X[hr + 1], lz = X[sl + 2] - X[sr + 2] + X[hl + 2] - X[hr + 2];
  const d = lx * ux + ly * uy + lz * uz;
  lx -= ux * d;
  ly -= uy * d;
  lz -= uz * d;
  l = Math.sqrt(lx * lx + ly * ly + lz * lz);
  if (l < 1e-6) {
    lx = Math.abs(ux) < 0.9 ? 0 : -uy;
    ly = Math.abs(ux) < 0.9 ? -uz : ux;
    lz = Math.abs(ux) < 0.9 ? uy : 0;
    l = Math.sqrt(lx * lx + ly * ly + lz * lz) || 1;
  }
  lx /= l;
  ly /= l;
  lz /= l;
  R[0] = lx;
  R[1] = ly;
  R[2] = lz;
  R[3] = ux;
  R[4] = uy;
  R[5] = uz;
  R[6] = ly * uz - lz * uy;
  R[7] = lz * ux - lx * uz;
  R[8] = lx * uy - ly * ux;
  const m0 = MASS[P.hipL], m2 = MASS[P.shL], k = 1 / TORSO_MASS;
  c[0] = ((X[hl] + X[hr]) * m0 + (X[sl] + X[sr]) * m2) * k;
  c[1] = ((X[hl + 1] + X[hr + 1]) * m0 + (X[sl + 1] + X[sr + 1]) * m2) * k;
  c[2] = ((X[hl + 2] + X[hr + 2]) * m0 + (X[sl + 2] + X[sr + 2]) * m2) * k;
}

/**
 * out = S · ref, S = the shortest rotation taking (ref · d0) to the direction from X[i] to X[j]. Column-major 3×3.
 */
function swing(X: Float32Array, o: number, i: number, j: number, d0: readonly number[], ref: Float32Array, out: Float32Array): void {
  // a = ref · d0
  const ax = ref[0] * d0[0] + ref[3] * d0[1] + ref[6] * d0[2];
  const ay = ref[1] * d0[0] + ref[4] * d0[1] + ref[7] * d0[2];
  const az = ref[2] * d0[0] + ref[5] * d0[1] + ref[8] * d0[2];
  let bx = X[o + j * 3] - X[o + i * 3], by = X[o + j * 3 + 1] - X[o + i * 3 + 1], bz = X[o + j * 3 + 2] - X[o + i * 3 + 2];
  const bl = Math.sqrt(bx * bx + by * by + bz * bz);
  if (bl < 1e-6) {
    out.set(ref);
    return;
  }
  bx /= bl;
  by /= bl;
  bz /= bl;
  swingAB(ax, ay, az, bx, by, bz, ref, out);
}

function swingAB(ax: number, ay: number, az: number, bx: number, by: number, bz: number, ref: Float32Array, out: Float32Array): void {
  const c = ax * bx + ay * by + az * bz;
  let s00: number, s01: number, s02: number, s10: number, s11: number, s12: number, s20: number, s21: number, s22: number;
  if (c < -0.9999) {
    // half turn about an axis perpendicular to a (the reference's first column, made perpendicular)
    let ux = ref[0], uy = ref[1], uz = ref[2];
    const d = ux * ax + uy * ay + uz * az;
    ux -= ax * d;
    uy -= ay * d;
    uz -= az * d;
    let l = Math.sqrt(ux * ux + uy * uy + uz * uz);
    if (l < 1e-6) {
      ux = ref[6];
      uy = ref[7];
      uz = ref[8];
      l = 1;
    }
    ux /= l;
    uy /= l;
    uz /= l;
    s00 = 2 * ux * ux - 1;
    s01 = 2 * ux * uy;
    s02 = 2 * ux * uz;
    s10 = s01;
    s11 = 2 * uy * uy - 1;
    s12 = 2 * uy * uz;
    s20 = s02;
    s21 = s12;
    s22 = 2 * uz * uz - 1;
  } else {
    const vx = ay * bz - az * by, vy = az * bx - ax * bz, vz = ax * by - ay * bx;
    const k = 1 / (1 + c);
    s00 = c + vx * vx * k;
    s01 = -vz + vx * vy * k;
    s02 = vy + vx * vz * k;
    s10 = vz + vx * vy * k;
    s11 = c + vy * vy * k;
    s12 = -vx + vy * vz * k;
    s20 = -vy + vx * vz * k;
    s21 = vx + vy * vz * k;
    s22 = c + vz * vz * k;
  }
  for (let col = 0; col < 3; col++) {
    const r0 = ref[col * 3], r1 = ref[col * 3 + 1], r2 = ref[col * 3 + 2];
    out[col * 3] = s00 * r0 + s01 * r1 + s02 * r2;
    out[col * 3 + 1] = s10 * r0 + s11 * r1 + s12 * r2;
    out[col * 3 + 2] = s20 * r0 + s21 * r1 + s22 * r2;
  }
}

/** Write one bone: rotation R (column-major 3×3), joint position J (world), into out (12 floats) relative to anchor / scale. */
function put(out: Float32Array, o: number, bone: number, R: Float32Array, jx: number, jy: number, jz: number, ax: number, ay: number, az: number, is: number): void {
  const pv = PIVOTS[bone];
  const tx = (jx - ax) * is - (R[0] * pv[0] + R[3] * pv[1] + R[6] * pv[2]);
  const ty = (jy - ay) * is - (R[1] * pv[0] + R[4] * pv[1] + R[7] * pv[2]);
  const tz = (jz - az) * is - (R[2] * pv[0] + R[5] * pv[1] + R[8] * pv[2]);
  const q = o + bone * 12;
  out[q] = R[0];
  out[q + 1] = R[3];
  out[q + 2] = R[6];
  out[q + 3] = tx;
  out[q + 4] = R[1];
  out[q + 5] = R[4];
  out[q + 6] = R[7];
  out[q + 7] = ty;
  out[q + 8] = R[2];
  out[q + 9] = R[5];
  out[q + 10] = R[8];
  out[q + 11] = tz;
}

/** A torso-attached bone: joint = torso centroid + R · (pivot − rest centroid) · scale. */
function putTorso(out: Float32Array, o: number, bone: number, R: Float32Array, c: Float32Array, s: number, ax: number, ay: number, az: number, is: number): void {
  const pv = PIVOTS[bone];
  const lx = (pv[0] - TORSO_C[0]) * s, ly = (pv[1] - TORSO_C[1]) * s, lz = (pv[2] - TORSO_C[2]) * s;
  put(out, o, bone, R, c[0] + R[0] * lx + R[3] * ly + R[6] * lz, c[1] + R[1] * lx + R[4] * ly + R[7] * lz, c[2] + R[2] * lx + R[5] * ly + R[8] * lz, ax, ay, az, is);
}

/** Foot = shin rotation × toes pointed (Rx +25°). */
function footFrom(Rs: Float32Array, out: Float32Array): void {
  // columns: X stays, Y' = Y·c + Z·s, Z' = −Y·s + Z·c  (Rx(θ) applied in the shin frame)
  out[0] = Rs[0];
  out[1] = Rs[1];
  out[2] = Rs[2];
  out[3] = Rs[3] * TOE_C + Rs[6] * TOE_S;
  out[4] = Rs[4] * TOE_C + Rs[7] * TOE_S;
  out[5] = Rs[5] * TOE_C + Rs[8] * TOE_S;
  out[6] = -Rs[3] * TOE_S + Rs[6] * TOE_C;
  out[7] = -Rs[4] * TOE_S + Rs[7] * TOE_C;
  out[8] = -Rs[5] * TOE_S + Rs[8] * TOE_C;
}

/**
 * 13 particles (X[o..o+39], LOCAL world) → 14 skin matrices into out[oo..oo+168], relative to the anchor (ax, ay, az)
 * and divided by the body scale s.
 */
export function skinBody(X: Float32Array, o: number, s: number, ax: number, ay: number, az: number, out: Float32Array, oo: number): void {
  const is = 1 / s;
  torso(X, o, R_T, _c);
  putTorso(out, oo, BONE.Pelvis, R_T, _c, s, ax, ay, az, is);
  putTorso(out, oo, BONE.Spine, R_T, _c, s, ax, ay, az, is);
  putTorso(out, oo, BONE.Chest, R_T, _c, s, ax, ay, az, is);
  // head: from the neck pivot toward the head particle
  {
    const pv = PIVOTS[BONE.Head];
    const lx = (pv[0] - TORSO_C[0]) * s, ly = (pv[1] - TORSO_C[1]) * s, lz = (pv[2] - TORSO_C[2]) * s;
    const nx = _c[0] + R_T[0] * lx + R_T[3] * ly + R_T[6] * lz;
    const ny = _c[1] + R_T[1] * lx + R_T[4] * ly + R_T[7] * lz;
    const nz = _c[2] + R_T[2] * lx + R_T[5] * ly + R_T[8] * lz;
    const ax0 = R_T[0] * D_HEAD[0] + R_T[3] * D_HEAD[1] + R_T[6] * D_HEAD[2];
    const ay0 = R_T[1] * D_HEAD[0] + R_T[4] * D_HEAD[1] + R_T[7] * D_HEAD[2];
    const az0 = R_T[2] * D_HEAD[0] + R_T[5] * D_HEAD[1] + R_T[8] * D_HEAD[2];
    let bx = X[o + P.head * 3] - nx, by = X[o + P.head * 3 + 1] - ny, bz = X[o + P.head * 3 + 2] - nz;
    const bl = Math.sqrt(bx * bx + by * by + bz * bz);
    if (bl > 1e-5) {
      bx /= bl;
      by /= bl;
      bz /= bl;
      swingAB(ax0, ay0, az0, bx, by, bz, R_T, R_F);
    } else R_F.set(R_T);
    put(out, oo, BONE.Head, R_F, nx, ny, nz, ax, ay, az, is);
  }
  // arms
  swing(X, o, P.shL, P.elbL, D_UARM_L, R_T, R_A);
  put(out, oo, BONE.UArmL, R_A, X[o + P.shL * 3], X[o + P.shL * 3 + 1], X[o + P.shL * 3 + 2], ax, ay, az, is);
  swing(X, o, P.elbL, P.handL, D_LARM_L, R_A, R_B);
  put(out, oo, BONE.LArmL, R_B, X[o + P.elbL * 3], X[o + P.elbL * 3 + 1], X[o + P.elbL * 3 + 2], ax, ay, az, is);
  swing(X, o, P.shR, P.elbR, D_UARM_R, R_T, R_A);
  put(out, oo, BONE.UArmR, R_A, X[o + P.shR * 3], X[o + P.shR * 3 + 1], X[o + P.shR * 3 + 2], ax, ay, az, is);
  swing(X, o, P.elbR, P.handR, D_LARM_R, R_A, R_B);
  put(out, oo, BONE.LArmR, R_B, X[o + P.elbR * 3], X[o + P.elbR * 3 + 1], X[o + P.elbR * 3 + 2], ax, ay, az, is);
  // legs
  swing(X, o, P.hipL, P.kneeL, D_ULEG_L, R_T, R_A);
  put(out, oo, BONE.ULegL, R_A, X[o + P.hipL * 3], X[o + P.hipL * 3 + 1], X[o + P.hipL * 3 + 2], ax, ay, az, is);
  swing(X, o, P.kneeL, P.footL, D_LLEG_L, R_A, R_B);
  put(out, oo, BONE.LLegL, R_B, X[o + P.kneeL * 3], X[o + P.kneeL * 3 + 1], X[o + P.kneeL * 3 + 2], ax, ay, az, is);
  footFrom(R_B, R_F);
  put(out, oo, BONE.FootL, R_F, X[o + P.footL * 3], X[o + P.footL * 3 + 1], X[o + P.footL * 3 + 2], ax, ay, az, is);
  swing(X, o, P.hipR, P.kneeR, D_ULEG_R, R_T, R_A);
  put(out, oo, BONE.ULegR, R_A, X[o + P.hipR * 3], X[o + P.hipR * 3 + 1], X[o + P.hipR * 3 + 2], ax, ay, az, is);
  swing(X, o, P.kneeR, P.footR, D_LLEG_R, R_A, R_B);
  put(out, oo, BONE.LLegR, R_B, X[o + P.kneeR * 3], X[o + P.kneeR * 3 + 1], X[o + P.kneeR * 3 + 2], ax, ay, az, is);
  footFrom(R_B, R_F);
  put(out, oo, BONE.FootR, R_F, X[o + P.footR * 3], X[o + P.footR * 3 + 1], X[o + P.footR * 3 + 2], ax, ay, az, is);
}

/** Torso centroid of 13 particles → out (for anchors). */
export function torsoCentroid(X: Float32Array, o: number, out: Float32Array | number[]): void {
  torso(X, o, R_T, _c);
  out[0] = _c[0];
  out[1] = _c[1];
  out[2] = _c[2];
}

/** Torso frame of 13 particles → R (column-major 3×3: left, up, forward) + centroid c. */
export function torsoFrameOf(X: Float32Array, o: number, R: Float32Array, c: Float32Array): void {
  torso(X, o, R, c);
}

const _pt = new THREE.Vector3();
const _m = new THREE.Matrix4();

/**
 * Model-space bone matrices (fkPose layout) → 13 particles at out[o..o+39], through `place` (LOCAL world matrix of the
 * model origin, no scale) and the body scale.
 */
export function particlesFromBones(bones: readonly THREE.Matrix4[], place: THREE.Matrix4, s: number, out: Float32Array, o: number): void {
  _m.copy(place).scale(_pt.set(s, s, s));
  for (let i = 0; i < NP; i++) {
    const b = P_BONE[i];
    if (i === P.head) _pt.set(HEAD_OFF[0], HEAD_OFF[1], HEAD_OFF[2]);
    else if (i === P.handL || i === P.handR) _pt.set(HAND_OFF[0], HAND_OFF[1], HAND_OFF[2]);
    else _pt.set(0, 0, 0);
    _pt.applyMatrix4(bones[b]).applyMatrix4(_m);
    out[o + i * 3] = _pt.x;
    out[o + i * 3 + 1] = _pt.y;
    out[o + i * 3 + 2] = _pt.z;
  }
}

const _pose = new Pose();
/** A clip frame → model-space particles (scale 1, origin at the feet) into out[o..o+39]. */
export function clipParticles(clip: number, t: number, out: Float32Array, o: number): void {
  const bones = fkPose(evalClip(clip, t, _pose));
  _m.identity();
  particlesFromBones(bones, _m, 1, out, o);
}

/**
 * A clip sampled at `frames` frames (one loop) as torso-frame offsets from the torso centroid (scale 1): the pose drive
 * table (frames × 39 floats).
 */
export function torsoTable(clip: number, duration: number, frames: number): Float32Array {
  const tab = new Float32Array(frames * NP * 3);
  const X = new Float32Array(NP * 3);
  const R = new Float32Array(9);
  const c = new Float32Array(3);
  for (let f = 0; f < frames; f++) {
    clipParticles(clip, (f / frames) * duration, X, 0);
    torso(X, 0, R, c);
    for (let i = 0; i < NP; i++) {
      const dx = X[i * 3] - c[0], dy = X[i * 3 + 1] - c[1], dz = X[i * 3 + 2] - c[2];
      // R^T · d (R orthonormal)
      tab[f * NP * 3 + i * 3] = R[0] * dx + R[1] * dy + R[2] * dz;
      tab[f * NP * 3 + i * 3 + 1] = R[3] * dx + R[4] * dy + R[5] * dz;
      tab[f * NP * 3 + i * 3 + 2] = R[6] * dx + R[7] * dy + R[8] * dz;
    }
  }
  return tab;
}
