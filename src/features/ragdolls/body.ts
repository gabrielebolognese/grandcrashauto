import { BONE, PIVOTS } from '../../npc/rig';
import { ARM_B } from '../../npc/clips';
import { len3 } from '../../core/math';

/**
 * C03 · the 13-particle body (scale 1, model space of the pedestrian rig: +X = the person's LEFT, +Y up, +Z forward).
 * Particles sit on the rig's joints so a pose maps both ways: clip → particles (launch) and particles → bones (skin).
 */
export const NP = 13;
export const P = {
  hipL: 0,
  hipR: 1,
  shL: 2,
  shR: 3,
  head: 4,
  elbL: 5,
  handL: 6,
  elbR: 7,
  handR: 8,
  kneeL: 9,
  footL: 10,
  kneeR: 11,
  footR: 12,
} as const;

/** kg (≈ 71 kg), radius m (head 0.12). */
export const MASS = Float32Array.of(12, 12, 10, 10, 5, 2, 1, 2, 1, 6, 2, 6, 2);
export const INV_MASS = Float32Array.from(MASS, (m) => 1 / m);
export const TOTAL_MASS = MASS.reduce((a, b) => a + b, 0);
export const RADIUS = Float32Array.of(0.09, 0.09, 0.09, 0.09, 0.12, 0.09, 0.09, 0.09, 0.09, 0.09, 0.09, 0.09, 0.09);

/** Head centre (the model's head ellipsoid) and the hand (fist) below the elbow pivot. */
const HEAD_C: [number, number, number] = [0, 1.645, 0.012];
/** Offset of the head centre from the neck pivot (Head bone frame) and of the fist from the elbow (LArm frame). */
export const HEAD_OFF: readonly [number, number, number] = [HEAD_C[0] - PIVOTS[BONE.Head][0], HEAD_C[1] - PIVOTS[BONE.Head][1], HEAD_C[2] - PIVOTS[BONE.Head][2]];
export const HAND_OFF: readonly [number, number, number] = [0, -ARM_B, 0];

const piv = (b: number): [number, number, number] => [PIVOTS[b][0], PIVOTS[b][1], PIVOTS[b][2]];
const add = (a: [number, number, number], o: readonly [number, number, number]): [number, number, number] => [a[0] + o[0], a[1] + o[1], a[2] + o[2]];

/** Rest positions (13 × xyz). */
export const REST = new Float32Array(NP * 3);
{
  const put = (i: number, v: [number, number, number]) => REST.set(v, i * 3);
  put(P.hipL, piv(BONE.ULegL));
  put(P.hipR, piv(BONE.ULegR));
  put(P.shL, piv(BONE.UArmL));
  put(P.shR, piv(BONE.UArmR));
  put(P.head, HEAD_C);
  put(P.elbL, piv(BONE.LArmL));
  put(P.handL, add(piv(BONE.LArmL), HAND_OFF));
  put(P.elbR, piv(BONE.LArmR));
  put(P.handR, add(piv(BONE.LArmR), HAND_OFF));
  put(P.kneeL, piv(BONE.LLegL));
  put(P.footL, piv(BONE.FootL));
  put(P.kneeR, piv(BONE.LLegR));
  put(P.footR, piv(BONE.FootR));
}

/** Particle → the rig bone whose origin it sits on (head / hands: the bone they ride, with HEAD_OFF / HAND_OFF). */
export const P_BONE = Int8Array.of(BONE.ULegL, BONE.ULegR, BONE.UArmL, BONE.UArmR, BONE.Head, BONE.LArmL, BONE.LArmL, BONE.LArmR, BONE.LArmR, BONE.LLegL, BONE.FootL, BONE.LLegR, BONE.FootR);

function dist(i: number, j: number): number {
  return len3(REST[i * 3] - REST[j * 3], REST[i * 3 + 1] - REST[j * 3 + 1], REST[i * 3 + 2] - REST[j * 3 + 2]);
}

/** Distance sticks: limbs (8) + head to both shoulders (2). [i, j] pairs and rest lengths (scale 1). */
const STICK_PAIRS: [number, number][] = [
  [P.shL, P.elbL],
  [P.elbL, P.handL],
  [P.shR, P.elbR],
  [P.elbR, P.handR],
  [P.hipL, P.kneeL],
  [P.kneeL, P.footL],
  [P.hipR, P.kneeR],
  [P.kneeR, P.footR],
  [P.head, P.shL],
  [P.head, P.shR],
];
export const STICK_I = Uint8Array.from(STICK_PAIRS, (p) => p[0]);
export const STICK_J = Uint8Array.from(STICK_PAIRS, (p) => p[1]);
export const STICK_L = Float32Array.from(STICK_PAIRS, (p) => dist(p[0], p[1]));
export const NSTICK = STICK_PAIRS.length;

/** Min-distance "joint limits": shoulder–hand ≥ 0.24, hip–foot ≥ 0.34, head–hips ≥ 0.5 (scale 1). */
const MIN_PAIRS: [number, number, number][] = [
  [P.shL, P.handL, 0.24],
  [P.shR, P.handR, 0.24],
  [P.hipL, P.footL, 0.34],
  [P.hipR, P.footR, 0.34],
  [P.head, P.hipL, 0.5],
  [P.head, P.hipR, 0.5],
];
export const MIN_I = Uint8Array.from(MIN_PAIRS, (p) => p[0]);
export const MIN_J = Uint8Array.from(MIN_PAIRS, (p) => p[1]);
export const MIN_L = Float32Array.from(MIN_PAIRS, (p) => p[2]);
export const NMIN = MIN_PAIRS.length;

/** Rigid torso (shape matching): hipL, hipR, shL, shR, mass-weighted rest centroid and offsets. */
export const TORSO = Uint8Array.of(P.hipL, P.hipR, P.shL, P.shR);
export const TORSO_MASS = MASS[P.hipL] + MASS[P.hipR] + MASS[P.shL] + MASS[P.shR];
export const TORSO_C = new Float32Array(3);
export const TORSO_Q = new Float32Array(12);
{
  for (const i of TORSO) for (let k = 0; k < 3; k++) TORSO_C[k] += (REST[i * 3 + k] * MASS[i]) / TORSO_MASS;
  TORSO.forEach((i, n) => {
    for (let k = 0; k < 3; k++) TORSO_Q[n * 3 + k] = REST[i * 3 + k] - TORSO_C[k];
  });
}
/** Neck point (Head bone pivot) and head centre relative to the torso centroid, in the torso frame (scale 1). */
export const NECK_Q: readonly [number, number, number] = [PIVOTS[BONE.Head][0] - TORSO_C[0], PIVOTS[BONE.Head][1] - TORSO_C[1], PIVOTS[BONE.Head][2] - TORSO_C[2]];
export const HEAD_Q: readonly [number, number, number] = [HEAD_C[0] - TORSO_C[0], HEAD_C[1] - TORSO_C[1], HEAD_C[2] - TORSO_C[2]];

/** Hinges: [root, mid, end, bend sign along the torso forward axis (+1 knee forward, −1 elbow back)]. */
export const HINGES: readonly (readonly [number, number, number, number])[] = [
  [P.hipL, P.kneeL, P.footL, 1],
  [P.hipR, P.kneeR, P.footR, 1],
  [P.shL, P.elbL, P.handL, -1],
  [P.shR, P.elbR, P.handR, -1],
];

/** Neighbours of each particle (for the "hit limb leads" launch boost). */
export const NEIGHBOURS: readonly (readonly number[])[] = [
  [P.hipR, P.kneeL, P.shL], // hipL
  [P.hipL, P.kneeR, P.shR], // hipR
  [P.shR, P.elbL, P.head, P.hipL], // shL
  [P.shL, P.elbR, P.head, P.hipR], // shR
  [P.shL, P.shR], // head
  [P.shL, P.handL], // elbL
  [P.elbL], // handL
  [P.shR, P.handR], // elbR
  [P.elbR], // handR
  [P.hipL, P.footL], // kneeL
  [P.kneeL], // footL
  [P.hipR, P.footR], // kneeR
  [P.kneeR], // footR
];
