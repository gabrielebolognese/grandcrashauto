import * as THREE from 'three';
import { Rng } from '../../core/rng';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { PartBuilder } from '../creatures/geo';
import { KAIJU } from './config';

/**
 * Y05 · Brinehorn's body, built in code (bind pose, root space: +Z forward, Y up, ground at y 0, 150 m tall with the
 * horns). Every piece is rigidly bound to one of 30 bones (flat skeleton, matrices written in root space by Kaiju.ts).
 * `aGlow`: 0 none · 1 fissure (teal pulse travelling up the body) · 2 chest core · 3 eyes / mouth. One merged geometry
 * per LOD = one draw call (+ its shadow).
 */
export const KB = {
  PELVIS: 0, SP0: 1, SP1: 2, SP2: 3, SP3: 4, NECK: 5, HEAD: 6, JAW: 7, HORN_L: 8, HORN_R: 9,
  ARM_L: 10, FORE_L: 11, HAND_L: 12, ARM_R: 13, FORE_R: 14, HAND_R: 15,
  THIGH_L: 16, SHIN_L: 17, FOOT_L: 18, THIGH_R: 19, SHIN_R: 20, FOOT_R: 21, TAIL0: 22,
} as const;
export const TAIL_N = 8;
export const K_BONES = 30;

type V3 = readonly [number, number, number];

/** Bind layout (root space). Left = +X. */
export const KD = {
  pelvis: [0, 62, 0] as V3,
  spine: [[0, 72, 1], [0, 84, 4], [0, 97, 8], [0, 109, 11]] as readonly V3[],
  neck: [0, 116, 16] as V3,
  head: [0, 124, 24] as V3,
  jaw: [0, 121.5, 24] as V3,
  horn: [[6, 131, 24], [-6, 131, 24]] as readonly V3[],
  shoulder: [[24, 108, 12], [-24, 108, 12]] as readonly V3[],
  upperArm: 30,
  foreArm: 28,
  hip: [[14, 60, 0], [-14, 60, 0]] as readonly V3[],
  thigh: 30,
  shin: 27,
  /** Core centre (bound to SP2). */
  core: [0, 98, 29] as V3,
  /** Mouth (bound to HEAD) where the breath leaves. */
  mouth: [0, 121, 46] as V3,
};

/** Tail pivots t0..t8 (t8 = the tip). */
export function tailPoint(i: number, out: THREE.Vector3): THREE.Vector3 {
  return out.set(0, 56 - i * 6.2, -14 - i * 10.8);
}

/** Bind pivot of bone i. */
export function bindPivot(i: number, out: THREE.Vector3): THREE.Vector3 {
  const s = (v: V3) => out.set(v[0], v[1], v[2]);
  switch (i) {
    case KB.PELVIS: return s(KD.pelvis);
    case KB.SP0: case KB.SP1: case KB.SP2: case KB.SP3: return s(KD.spine[i - KB.SP0]);
    case KB.NECK: return s(KD.neck);
    case KB.HEAD: return s(KD.head);
    case KB.JAW: return s(KD.jaw);
    case KB.HORN_L: return s(KD.horn[0]);
    case KB.HORN_R: return s(KD.horn[1]);
    case KB.ARM_L: case KB.ARM_R: return s(KD.shoulder[i === KB.ARM_L ? 0 : 1]);
    case KB.FORE_L: case KB.FORE_R: {
      const sh = KD.shoulder[i === KB.FORE_L ? 0 : 1];
      return out.set(sh[0], sh[1] - KD.upperArm, sh[2]);
    }
    case KB.HAND_L: case KB.HAND_R: {
      const sh = KD.shoulder[i === KB.HAND_L ? 0 : 1];
      return out.set(sh[0], sh[1] - KD.upperArm - KD.foreArm, sh[2]);
    }
    case KB.THIGH_L: case KB.THIGH_R: return s(KD.hip[i === KB.THIGH_L ? 0 : 1]);
    case KB.SHIN_L: case KB.SHIN_R: {
      const h = KD.hip[i === KB.SHIN_L ? 0 : 1];
      return out.set(h[0], h[1] - KD.thigh, h[2]);
    }
    case KB.FOOT_L: case KB.FOOT_R: {
      const h = KD.hip[i === KB.FOOT_L ? 0 : 1];
      return out.set(h[0], h[1] - KD.thigh - KD.shin, h[2]);
    }
    default: return tailPoint(i - KB.TAIL0, out);
  }
}

// ─────────────────────────────── palette ───────────────────────────────
const HIDE = 0x3d5566;
const HIDE_D = 0x2b3d4b;
const HIDE_L = 0x58737d;
const BELLY = 0xa3b3a2;
const BELLY_D = 0x8b9c8d;
const CORAL = [0xff7a6b, 0xff9b7e, 0xe8604f, 0xffb38a] as const;
const BARN = 0xd8d0bc;
const BARN_D = 0xaea692;
const HORN = 0xeee2c6;
const HORN_D = 0x9a8466;
const CLAW = 0x24252d;
const TEETH = 0xf4efe2;
const FISS = 0x3ff5d8;
const CORE = 0x9ffff2;
const EYE = 0xd2fff8;
const MOUTH = 0x2fd6c0;

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const UP = new THREE.Vector3(0, 1, 0);

/** Hide colour: mottled, darker on top, pale banded belly in front. */
function hide(x: number, y: number, z: number, nx: number, ny: number, nz: number): number {
  const n = Math.sin(x * 0.31 + z * 0.17) * Math.cos(y * 0.23) + Math.sin(z * 0.41 - y * 0.12) * 0.6;
  if (nz > 0.5 && Math.abs(nx) < 0.65 && ny < 0.5) return (Math.floor(y / 4.5) & 1) ? BELLY : BELLY_D;
  if (ny > 0.55) return n > 0.4 ? HIDE_D : HIDE;
  return n > 0.7 ? HIDE_L : n < -0.6 ? HIDE_D : HIDE;
}

/** Cylinder (radial segments `rs`) from a to b, radius r0 at a, r1 at b. */
function seg(pb: PartBuilder, a: V3 | THREE.Vector3, b: V3 | THREE.Vector3, r0: number, r1: number, rs: number, color: number | typeof hide, bone: number, glow = 0): void {
  const ax = 'x' in a ? a.x : a[0], ay = 'y' in a ? a.y : a[1], az = 'z' in a ? a.z : a[2];
  const bx = 'x' in b ? b.x : b[0], by = 'y' in b ? b.y : b[1], bz = 'z' in b ? b.z : b[2];
  _d.set(bx - ax, by - ay, bz - az);
  const len = _d.length();
  _d.multiplyScalar(1 / Math.max(1e-6, len));
  _q.setFromUnitVectors(UP, _d);
  _e.setFromQuaternion(_q, 'XYZ');
  // CylinderGeometry: radiusTop at +Y (= b), radiusBottom at -Y (= a)
  pb.add(new THREE.CylinderGeometry(r1, r0, len, rs, 1), [(ax + bx) / 2, (ay + by) / 2, (az + bz) / 2], [_e.x, _e.y, _e.z], null, color, bone, glow);
}

/** A cone (spike / horn piece / plate) from a base point pointing along (dx, dy, dz). */
function spike(pb: PartBuilder, at: V3, dir: V3, r: number, h: number, rs: number, color: number, bone: number, flat = 1, glow = 0): void {
  _d.set(dir[0], dir[1], dir[2]).normalize();
  _q.setFromUnitVectors(UP, _d);
  _e.setFromQuaternion(_q, 'XYZ');
  const g = new THREE.ConeGeometry(r, h, rs, 1);
  g.translate(0, h / 2, 0);
  if (flat !== 1) g.scale(1, 1, flat);
  pb.add(g, [at[0], at[1], at[2]], [_e.x, _e.y, _e.z], null, color, bone, glow);
}

function blob(pb: PartBuilder, c: V3, r: V3, ws: number, hs: number, color: number | typeof hide, bone: number, glow = 0): void {
  pb.add(new THREE.SphereGeometry(1, ws, hs), [c[0], c[1], c[2]], null, [r[0], r[1], r[2]], color, bone, glow);
}

export function buildKaiju(lod: 0 | 1): { geo: THREE.BufferGeometry; tris: number } {
  const pb = new PartBuilder();
  const hi = lod === 0;
  const rng = Rng.from(5150, lod);
  const W = hi ? 16 : 8, H = hi ? 11 : 6, CR = hi ? 10 : 6;

  // ── torso: overlapping ellipsoids, one per spine bone ──
  const TORSO: [number, V3, V3][] = [
    [KB.PELVIS, [0, 62, -2], [22, 15, 20]],
    [KB.SP0, [0, 74, 2], [22, 12, 21]],
    [KB.SP1, [0, 86, 5], [24, 13, 22]],
    [KB.SP2, [0, 99, 8], [26, 14, 23]],
    [KB.SP3, [0, 109, 10], [30, 10, 20]],
  ];
  for (const [bone, c, r] of TORSO) blob(pb, c, r, W, H, hide, bone);
  // trapezius humps + shoulder pauldrons of coral
  for (const s of [1, -1]) {
    blob(pb, [s * 17, 113, 6], [13, 9, 13], hi ? 10 : 6, hi ? 7 : 4, hide, KB.SP3);
    const sh = KD.shoulder[s > 0 ? 0 : 1];
    blob(pb, [sh[0], sh[1] + 2, sh[2]], [11, 10, 11], hi ? 10 : 6, hi ? 7 : 4, hide, s > 0 ? KB.ARM_L : KB.ARM_R);
    const n = hi ? 4 : 2;
    for (let k = 0; k < n; k++) {
      const a = (k / n) * 1.6 - 0.6;
      spike(pb, [sh[0] + s * 4, sh[1] + 8, sh[2] + Math.sin(a) * 7], [s * 0.6, 1, Math.sin(a) * 0.4], 3.2, 10 + k * 2, 5, CORAL[k % 4], s > 0 ? KB.ARM_L : KB.ARM_R, 0.45);
    }
  }
  // the chest core in a cage of ribs
  blob(pb, KD.core, [8.5, 8.5, 6.5], hi ? 14 : 8, hi ? 10 : 6, CORE, KB.SP2, 2);
  const ribs = hi ? 8 : 4;
  for (let k = 0; k < ribs; k++) {
    const a = (k / ribs) * Math.PI * 2;
    const x = Math.cos(a) * 10, y = Math.sin(a) * 10;
    seg(pb, [x * 1.1, KD.core[1] + y * 1.1, KD.core[2] - 6], [x * 0.75, KD.core[1] + y * 0.75, KD.core[2] + 4], 2.2, 1.2, 5, HIDE_D, KB.SP2);
  }
  // fissures down the flanks (and a few on the back)
  const fiss = hi ? 9 : 4;
  for (const s of [1, -1]) {
    for (let k = 0; k < fiss; k++) {
      const t = k / (fiss - 1);
      const bone = t < 0.25 ? KB.PELVIS : t < 0.5 ? KB.SP0 : t < 0.75 ? KB.SP1 : KB.SP2;
      const T = TORSO[bone === KB.PELVIS ? 0 : bone - KB.SP0 + 1];
      const ang = -0.5 + rng.range(-0.25, 0.55); // around the flank (0 = side)
      const dx = Math.cos(ang), dz = Math.sin(ang);
      const y = T[1][1] + rng.range(-0.5, 0.5) * T[2][1];
      const x = T[1][0] + s * T[2][0] * dx * 0.97;
      const z = T[1][2] + T[2][2] * dz * 0.97;
      const g = new THREE.BoxGeometry(1.5, rng.range(9, 16), 1.4);
      pb.add(g, [x, y, z], [0, s * (Math.PI / 2 - ang), s * rng.range(0.2, 0.5) * (k & 1 ? 1 : -1)], null, FISS, bone, 1);
    }
  }
  // belly fissure line (a seam glowing up the middle)
  for (let k = 0; k < (hi ? 5 : 2); k++) {
    const y = 66 + k * 6;
    pb.add(new THREE.BoxGeometry(1.4, 5.5, 1.4), [Math.sin(k * 1.7) * 2, y, k < 2 ? 18 : 22], [0, 0, 0.3 * (k & 1 ? 1 : -1)], null, FISS, k < 2 ? KB.PELVIS : KB.SP0, 1);
  }

  // ── back plates of coral: two staggered rows from the neck to the tail tip ──
  const plates: [number, V3, number][] = []; // bone, base, size
  const spineBack: [number, number, number][] = [[KB.SP3, 112, -6], [KB.SP2, 101, -12], [KB.SP1, 88, -14], [KB.SP0, 76, -16], [KB.PELVIS, 64, -19]];
  for (const [bone, y, z] of spineBack) plates.push([bone, [0, y, z], 15 - (KB.SP3 - bone) * 0.6]);
  for (let i = 0; i < TAIL_N; i++) {
    tailPoint(i + 0.5, _a);
    const r = tailRadius(i + 0.5);
    plates.push([KB.TAIL0 + i, [0, _a.y + r * 0.85, _a.z], 11 - i * 1.1]);
  }
  for (let i = 0; i < plates.length; i++) {
    const [bone, p, size] = plates[i];
    const rows = hi ? [1, -1] : [0];
    for (const s of rows) {
      spike(pb, [p[0] + s * 3.2, p[1], p[2] + s * 1.5], [s * 0.18, 1, -0.55], size * 0.42, size, hi ? 5 : 4, CORAL[(i + (s > 0 ? 0 : 2)) % 4], bone, 0.35);
    }
  }

  // ── neck + head ──
  seg(pb, [0, 110, 10], [0, 125, 26], 14, 11, CR, hide, KB.NECK);
  blob(pb, [0, 126.5, 30], [11, 9, 13], hi ? 14 : 8, hi ? 9 : 5, hide, KB.HEAD);
  blob(pb, [0, 124.5, 41], [8, 5.6, 8], hi ? 12 : 6, hi ? 8 : 4, hide, KB.HEAD);
  pb.add(new THREE.BoxGeometry(20, 3, 8), [0, 131.5, 35], [-0.25, 0, 0], null, HIDE_D, KB.HEAD); // brow ridge
  for (const s of [1, -1]) {
    blob(pb, [s * 8.6, 128.5, 37], [2, 1.5, 1.6], 8, 6, EYE, KB.HEAD, 3);
    if (hi) {
      // cheek spikes + small crown spikes between the horns
      spike(pb, [s * 10, 124, 26], [s, 0.2, -0.6], 1.8, 9, 5, HORN, KB.HEAD);
      spike(pb, [s * 3, 134, 22], [s * 0.3, 1, -0.7], 1.4, 8, 5, HORN, KB.HEAD);
    }
  }
  if (hi) spike(pb, [0, 134.5, 24], [0, 1, -0.8], 1.6, 9, 5, HORN, KB.HEAD);
  // upper teeth
  const teeth = hi ? 6 : 3;
  for (let k = 0; k < teeth; k++) {
    for (const s of [1, -1]) {
      const z = 32 + k * 2.6;
      spike(pb, [s * (6.4 - k * 0.5), 120.4, z], [0, -1, 0.15], 0.8, 3.2, 4, TEETH, KB.HEAD);
    }
  }
  // jaw (hinged at the back of the head) + glowing mouth + lower teeth
  blob(pb, [0, 118.5, 35], [8.5, 3.4, 12.5], hi ? 12 : 6, hi ? 7 : 4, hide, KB.JAW);
  pb.add(new THREE.BoxGeometry(10, 1, 18), [0, 120.6, 35], null, null, MOUTH, KB.JAW, 3);
  for (let k = 0; k < teeth; k++) {
    for (const s of [1, -1]) spike(pb, [s * (6 - k * 0.5), 120.8, 32 + k * 2.6], [0, 1, 0.15], 0.7, 2.6, 4, TEETH, KB.JAW);
  }

  // ── horns: the crown (breakable, one bone each) ──
  for (const s of [1, -1]) {
    const bone = s > 0 ? KB.HORN_L : KB.HORN_R;
    const P: V3[] = [[s * 6, 131, 24], [s * 11, 139, 20], [s * 16.5, 146.5, 13], [s * 19.5, 151.5, 4], [s * 19, 154, -4], [s * 16, 154.5, -10]];
    const R = [3.6, 3.1, 2.5, 1.9, 1.2, 0.5];
    for (let k = 0; k < P.length - 1; k++) seg(pb, P[k], P[k + 1], R[k], R[k + 1], hi ? 7 : 5, k >= 3 ? HORN_D : HORN, bone);
    if (hi) for (let k = 0; k < 3; k++) blob(pb, P[k], [R[k] * 1.08, R[k] * 0.5, R[k] * 1.08], 7, 4, HORN_D, bone); // growth rings
  }

  // ── arms ──
  for (const s of [1, -1]) {
    const L = s > 0;
    const sh = KD.shoulder[L ? 0 : 1];
    const el: V3 = [sh[0], sh[1] - KD.upperArm, sh[2]];
    const wr: V3 = [sh[0], el[1] - KD.foreArm, sh[2]];
    seg(pb, sh, el, 8, 6.5, CR, hide, L ? KB.ARM_L : KB.ARM_R);
    blob(pb, [sh[0] + s * 1.5, sh[1] - 12, sh[2]], [8.5, 12, 8], hi ? 10 : 6, hi ? 7 : 4, hide, L ? KB.ARM_L : KB.ARM_R);
    blob(pb, el, [6.8, 6.8, 6.8], hi ? 9 : 5, hi ? 6 : 4, HIDE_D, L ? KB.FORE_L : KB.FORE_R);
    seg(pb, el, wr, 6.5, 5.4, CR, hide, L ? KB.FORE_L : KB.FORE_R);
    // forearm fin spikes (back of the arm)
    if (hi) for (let k = 0; k < 3; k++) spike(pb, [sh[0] + s * 2, el[1] - 6 - k * 7, sh[2] - 5], [s * 0.3, -0.3, -1], 1.6, 7 - k, 4, CORAL[k % 4], L ? KB.FORE_L : KB.FORE_R, 1, 0.3);
    // hand: palm + 4 claws
    const hand = L ? KB.HAND_L : KB.HAND_R;
    blob(pb, [wr[0], wr[1] - 5, wr[2] + 1], [5.4, 6.4, 4.2], hi ? 9 : 5, hi ? 6 : 4, HIDE_D, hand);
    for (let k = 0; k < 4; k++) {
      const a = (k - 1.5) * 0.45;
      spike(pb, [wr[0] + Math.sin(a) * 4 * s, wr[1] - 10, wr[2] + 2 + Math.cos(a) * 1.5], [Math.sin(a) * 0.4 * s, -1, 0.45], 1.2, 7.5, 4, CLAW, hand);
    }
  }

  // ── legs ──
  for (const s of [1, -1]) {
    const L = s > 0;
    const hp = KD.hip[L ? 0 : 1];
    const kn: V3 = [hp[0], hp[1] - KD.thigh, hp[2]];
    const an: V3 = [hp[0], kn[1] - KD.shin, hp[2]];
    const th = L ? KB.THIGH_L : KB.THIGH_R, sn = L ? KB.SHIN_L : KB.SHIN_R, ft = L ? KB.FOOT_L : KB.FOOT_R;
    seg(pb, hp, kn, 13, 9.5, CR, hide, th);
    blob(pb, [hp[0] + s * 2, hp[1] - 11, hp[2] + 2], [13, 15, 13], hi ? 12 : 6, hi ? 8 : 4, hide, th);
    blob(pb, kn, [9.4, 9.4, 9.4], hi ? 9 : 5, hi ? 6 : 4, HIDE_D, sn);
    spike(pb, [kn[0], kn[1] + 1, kn[2] + 7], [0, 0.3, 1], 2.6, 8, 5, CORAL[s > 0 ? 0 : 2], sn, 1, 0.3);
    seg(pb, kn, an, 9, 7.4, CR, hide, sn);
    // fissure on the thigh
    pb.add(new THREE.BoxGeometry(1.4, 12, 1.4), [hp[0] + s * 12.5, hp[1] - 12, hp[2] + 3], [0, 0, s * 0.25], null, FISS, th, 1);
    // foot + toe claws
    blob(pb, [an[0], an[1] + 1, an[2] + 5], [10, 4.4, 14.5], hi ? 12 : 6, hi ? 7 : 4, HIDE_D, ft);
    for (let k = -1; k <= 1; k++) spike(pb, [an[0] + k * 6, an[1] + 1.5, an[2] + 17], [k * 0.25, -0.35, 1], 1.8, 7, 4, CLAW, ft);
    if (hi) spike(pb, [an[0], an[1] + 2, an[2] - 8], [0, -0.3, -1], 1.6, 6, 4, CLAW, ft); // dew claw
  }

  // ── tail: 8 tapering segments, joint balls, coral spikes at the tip ──
  for (let i = 0; i < TAIL_N; i++) {
    const a = tailPoint(i, new THREE.Vector3());
    const b = tailPoint(i + 1, new THREE.Vector3());
    const r0 = tailRadius(i), r1 = tailRadius(i + 1);
    seg(pb, a, b, r0, r1, CR, hide, KB.TAIL0 + i);
    if (i > 0) blob(pb, [a.x, a.y, a.z], [r0, r0, r0], hi ? 9 : 5, hi ? 6 : 4, hide, KB.TAIL0 + i);
    // side fissures on the first half
    if (i < 4) for (const s of [1, -1]) {
      _b.lerpVectors(a, b, 0.5);
      pb.add(new THREE.BoxGeometry(1.2, 1.2, 7), [_b.x + s * (r0 + r1) * 0.48, _b.y + 1, _b.z], [0.5, 0, 0], null, FISS, KB.TAIL0 + i, 1);
    }
  }
  const tip = tailPoint(TAIL_N, new THREE.Vector3());
  const tipBone = KB.TAIL0 + TAIL_N - 1;
  const spikes = hi ? 6 : 3;
  for (let k = 0; k < spikes; k++) {
    const a = (k / spikes) * Math.PI * 2;
    spike(pb, [tip.x, tip.y, tip.z + 2], [Math.cos(a) * 0.8, Math.sin(a) * 0.8 + 0.2, -1], 2.2, 11 + (k & 1) * 4, 5, CORAL[k % 4], tipBone, 1, 0.4);
  }
  spike(pb, [tip.x, tip.y, tip.z + 2], [0, 0.1, -1], 2.6, 16, 5, CORAL[2], tipBone, 1, 0.4);

  // ── barnacles: crusts on the shoulders, forearms, thighs, flanks and the tail ──
  if (hi) {
    const spots: [number, V3, V3][] = [
      [KB.SP3, [0, 112, 8], [28, 8, 16]],
      [KB.SP1, [0, 86, 4], [24, 12, 20]],
      [KB.PELVIS, [0, 62, -4], [21, 12, 18]],
      [KB.FORE_L, [24, 64, 12], [6.5, 12, 6.5]],
      [KB.FORE_R, [-24, 64, 12], [6.5, 12, 6.5]],
      [KB.THIGH_L, [15, 48, 2], [13, 12, 12]],
      [KB.THIGH_R, [-15, 48, 2], [13, 12, 12]],
    ];
    for (const [bone, c, r] of spots) {
      for (let k = 0; k < 9; k++) {
        // a random point on the ellipsoid's back / side half
        const th = rng.range(0, Math.PI * 2), ph = rng.range(-1, 1);
        const cx = Math.cos(th) * Math.sqrt(1 - ph * ph), cz = Math.sin(th) * Math.sqrt(1 - ph * ph);
        if (cz > 0.55 && bone <= KB.SP3) continue; // keep the belly clean
        const sz = rng.range(1.2, 2.8);
        pb.add(new THREE.IcosahedronGeometry(sz, 0), [c[0] + cx * r[0], c[1] + ph * r[1], c[2] + cz * r[2]], [rng.range(0, 3), rng.range(0, 3), 0], [1, 0.7, 1], rng.chance(0.4) ? BARN_D : BARN, bone);
      }
    }
    for (let i = 0; i < 5; i++) {
      tailPoint(i + 0.4, _a);
      const r = tailRadius(i + 0.4);
      for (let k = 0; k < 3; k++) {
        const s = rng.chance(0.5) ? 1 : -1;
        pb.add(new THREE.IcosahedronGeometry(rng.range(1, 2.2), 0), [_a.x + s * r * 0.8, _a.y + r * 0.45, _a.z + rng.range(-4, 4)], [rng.range(0, 3), 0, 0], [1, 0.7, 1], BARN, KB.TAIL0 + i);
      }
    }
  }
  const tris = pb.tris;
  return { geo: pb.build(true), tris };
}

export function tailRadius(i: number): number {
  return 3 + 13 * Math.pow(Math.max(0, 1 - i / TAIL_N), 0.85);
}

// ─────────────────────────────── material ───────────────────────────────
/** Uniforms shared by the body material (written by Kaiju.ts each frame). */
export const KU = {
  uKjTime: { value: 0 },
  /** fissure glow 0.. (rises with the breath charge) */
  uKjFiss: { value: 1 },
  /** core glow (brighter as it weakens) */
  uKjCore: { value: 1 },
  /** eyes / mouth glow */
  uKjEye: { value: 1 },
  /** 1 = the fissure pulse travels, 0 = steady (low quality) */
  uKjPulse: { value: 1 },
  /** a hit flash (0..1) */
  uKjHit: { value: 0 },
};

let mat: THREE.MeshStandardMaterial | null = null;

export function kaijuMaterial(): THREE.MeshStandardMaterial {
  if (mat) return mat;
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.74, metalness: 0.06, flatShading: true });
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, KU);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vKjG;\nvarying float vKjY;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvKjG = aGlow;\nvKjY = position.y;');
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nuniform float uKjTime;\nuniform float uKjFiss;\nuniform float uKjCore;\nuniform float uKjEye;\nuniform float uKjPulse;\nuniform float uKjHit;\nvarying float vKjG;\nvarying float vKjY;',
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          float gF = step(0.5, vKjG) * step(vKjG, 1.5);
          float gC = step(1.5, vKjG) * step(vKjG, 2.5);
          float gE = step(2.5, vKjG);
          float gP = step(0.05, vKjG) * step(vKjG, 0.5);
          float wave = mix(1.0, 0.45 + 0.55 * pow(0.5 + 0.5 * sin(vKjY * 0.11 - uKjTime * 3.1), 2.0), uKjPulse);
          vec3 teal = vec3(0.22, 1.0, 0.84);
          totalEmissiveRadiance += teal * (gF * uKjFiss * wave + gC * uKjCore * (0.8 + 0.2 * sin(uKjTime * 5.0)) + gE * uKjEye);
          totalEmissiveRadiance += diffuseColor.rgb * gP * vKjG * 1.2;
          totalEmissiveRadiance += vec3(0.9, 1.0, 0.95) * uKjHit * 0.35;
        }`,
      );
  };
  m.customProgramCacheKey = () => 'y05-kaiju-v1';
  mat = m;
  return m;
}

/** Once per frame: glow follows the night (fissures read from far away at night). */
export function updateKaijuGlow(time: number, fiss: number, core: number, eye: number, hit: number, pulse: boolean): void {
  const night = GLOBAL_UNIFORMS.uNight.value;
  KU.uKjTime.value = time;
  KU.uKjFiss.value = fiss * (KAIJU.glow + KAIJU.glowNight * night);
  KU.uKjCore.value = core * (1.2 + night);
  KU.uKjEye.value = eye * (1.4 + night);
  KU.uKjHit.value = hit;
  KU.uKjPulse.value = pulse ? 1 : 0;
}

export function disposeKaijuMaterial(): void {
  mat?.dispose();
  mat = null;
}
