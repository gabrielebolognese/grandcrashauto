import type { GiantModel, GiantPart, V3 } from '../giants/models';
import { hash2, sstep, type Noise2 } from '../gen/noise';

/**
 * B17 · Bone wastes kit (PURE: the def imports it in the terrain workers, the live module src/features/biome-bones on
 * the main thread). Palette, the three skeleton species as bone lists in MODEL space (metres at scale 1, base centre
 * at the origin, +X = toward the head, +Y up: W04 draws them far with `bonesFarModel`, the live module draws the same
 * bones near, draped over the real ground), their support graph (ribs hang on vertebrae, vertebrae on their
 * neighbours, legs and the ground), the Spine Bridge lattice (a vertebra chain over a 1 km gorge the def cuts), the
 * tar-pit lattice (Worley blobs R 20–80 m in the cracked pans) and the shared ground masks (pans, dune wind).
 * Imports only the noise hash (never field.ts: the biome registry evaluates the def first).
 *
 * Salts 6700–6799 (B17).
 */

export const BONE = {
  bone: 0xe8dcc4,
  shade: 0xc8b89a,
  old: 0xa8987a,
  ash: 0x8a8480,
  darkAsh: 0x5a5452,
  dune: 0x9a928a,
  rust: 0x7a4a32,
  basalt: 0x3a3436,
  tar: 0x141214,
  road: 0xc8c0b0,
  glow: 0xd8f0c8,
  socket: 0x2a2220,
} as const;

/** Species (index = `bonesSpecies`). */
export const SPECIES = ['leviathan', 'titanbeast', 'skywing'] as const;
export type SpeciesName = (typeof SPECIES)[number];
/** The Spine Bridge's layout id (not a W04 species). */
export const BRIDGE_SPECIES = 3;

/** W04 hide distance per species (m): the live module draws the skeleton within it (× 0.75 on low quality). */
export const BONES_PROXY = [4600, 4400, 3400];

/** W04 cell of the skeleton rules (m) and the species shares (cumulative). */
export const SKEL_CELL = 5000;
const SPECIES_CUM = [0.42, 0.82, 1];

const SALT_SPECIES = 6701;
const SALT_BRIDGE = 6711;
const SALT_TAR = 6721;
const SALT_WIND = 6731;

/** Species of the skeleton in W04 cell (i, j) (cell = SKEL_CELL): one species per cell, the three rules agree. */
export function speciesOfCell(seed: number, i: number, j: number): number {
  const h = hash2(seed, i, j, SALT_SPECIES);
  return h < SPECIES_CUM[0] ? 0 : h < SPECIES_CUM[1] ? 1 : 2;
}

/** The seeded wind the ash dunes line up with (radians, constant per seed): crests run across it. */
export function duneWind(seed: number): number {
  return hash2(seed, 17, -23, SALT_WIND) * Math.PI;
}

/** 0..1 cracked-pan mask at an ABSOLUTE point (flat, 2 m terraces; the tar pits sit in them). */
export function panMask(n: Noise2, ax: number, az: number): number {
  return sstep(0.18, 0.34, n.n(ax / 5600 + 13.7, az / 5600 - 4.1));
}

// ─────────────────────────────── skeleton layouts ───────────────────────────────

export const BK = { vert: 0, arc: 1, long: 2, skull: 3, deck: 4 } as const;
export type BoneRole = 'spine' | 'tail' | 'neck' | 'rib' | 'leg' | 'tusk' | 'wing' | 'finger' | 'skull' | 'beak' | 'deck' | 'plate';

/**
 * One bone in model space. `pts`: vertebra / skull = [centre, a point along its axis] (6 numbers); arcs = the cubic
 * Bézier control points P0..P3 (12, P0 = the attachment, P3 = the far end in the ground); long bones / decks = [a, b].
 */
export interface BoneDef {
  kind: number;
  role: BoneRole;
  pts: number[];
  /** Radius at the start / end (vertebra: centrum radius; skull: unused). */
  r0: number;
  r1: number;
  /** Skull: [length, width, height] + roll (rad) in dims[3]. */
  dims?: number[];
  /** Spine index (vertebrae), else -1. */
  i: number;
  /** The bone this one hangs on / stands on (-1 = none): it goes when that one goes. */
  on: number;
  /** Vertebra held up by legs / sunk in the ground: a collapse chain stops here. */
  anchor: boolean;
  /** Lies on / sunk in the ground: never falls (it can still shatter). */
  grounded: boolean;
  hp: number;
  /** Length (m at scale 1): the bell's pitch. */
  len: number;
  /** Already fallen (lies in the gap where the spine broke). */
  pre?: boolean;
  /** Legs: the vertebra they hold (anchor). */
  holds?: number;
}

export interface SkeletonLayout {
  species: number;
  name: string;
  bones: BoneDef[];
  /** Bone indices of the vertebrae in spine order (gaps keep their order; pre-fallen ones are not in it). */
  spine: number[];
  /** Highest point (model y) and the footprint radius (m at scale 1). */
  height: number;
  radius: number;
  /** Where to fly through (model space): the cage's centre line at mid height, start → end. */
  flyA: V3;
  flyB: V3;
  /** The skull (bone index) or -1. */
  skull: number;
}

/** Model ground level (W04 sinks a giant's base 12 m under the lowest of its footprint samples). */
export const G0 = 12;
const BURY = -34;

function prng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HP = { rib: 30000, vert: 60000, skull: 200000, leg: 90000, tusk: 120000, wing: 70000, deck: 60000 };

function vert(c: V3, t: V3, r: number, i: number, grounded: boolean): BoneDef {
  return { kind: BK.vert, role: 'spine', pts: [c[0], c[1], c[2], c[0] + t[0], c[1] + t[1], c[2] + t[2]], r0: r, r1: r, i, on: -1, anchor: grounded, grounded, hp: HP.vert, len: r * 3 };
}

/** Cubic Bézier arc from a (attachment) to the ground: out along the horizontal unit (ox, oz) by W, down by D. */
function ribArc(a: V3, ox: number, oz: number, W: number, D: number, r0: number, on: number, role: BoneRole = 'rib'): BoneDef {
  const p1: V3 = [a[0] + ox * W * 0.62, a[1] + D * 0.16, a[2] + oz * W * 0.62];
  const p2: V3 = [a[0] + ox * W * 1.1, a[1] - D * 0.38, a[2] + oz * W * 1.1];
  const p3: V3 = [a[0] + ox * W, a[1] - D, a[2] + oz * W];
  return { kind: BK.arc, role, pts: [...a, ...p1, ...p2, ...p3], r0, r1: r0 * 0.62, i: -1, on, anchor: false, grounded: false, hp: HP.rib, len: W * 0.9 + D };
}

function arcBetween(a: V3, b: V3, lift1: number, lift2: number, r0: number, r1: number, role: BoneRole, on: number, hp: number): BoneDef {
  const p1: V3 = [a[0] + (b[0] - a[0]) * 0.3, a[1] + (b[1] - a[1]) * 0.3 + lift1, a[2] + (b[2] - a[2]) * 0.3];
  const p2: V3 = [a[0] + (b[0] - a[0]) * 0.75, a[1] + (b[1] - a[1]) * 0.75 + lift2, a[2] + (b[2] - a[2]) * 0.75];
  const L = Math.sqrt((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2 + (b[2] - a[2]) ** 2);
  return { kind: BK.arc, role, pts: [...a, ...p1, ...p2, ...b], r0, r1, i: -1, on, anchor: false, grounded: on < 0, hp, len: L + Math.max(lift1, lift2) };
}

function long(a: V3, b: V3, r0: number, r1: number, role: BoneRole, on: number, hp: number): BoneDef {
  const L = Math.sqrt((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2 + (b[2] - a[2]) ** 2);
  return { kind: BK.long, role, pts: [...a, ...b], r0, r1, i: -1, on, anchor: false, grounded: false, hp, len: L };
}

function skull(c: V3, dirX: number, dirZ: number, L: number, W: number, H: number, roll: number): BoneDef {
  return { kind: BK.skull, role: 'skull', pts: [c[0], c[1], c[2], c[0] + dirX, c[1], c[2] + dirZ], r0: L, r1: L, dims: [L, W, H, roll], i: -1, on: -1, anchor: true, grounded: true, hp: HP.skull, len: L };
}

/** A spine through a polyline of key points (Catmull-Rom), vertebrae every `step` m. Returns centres + tangents. */
function spinePath(keys: V3[], step: number): { c: V3[]; t: V3[]; u: number[] } {
  // dense sampling of the Catmull-Rom curve, then resample by arc length
  const dense: V3[] = [];
  const n = keys.length;
  for (let k = 0; k < n - 1; k++) {
    const p0 = keys[Math.max(0, k - 1)];
    const p1 = keys[k];
    const p2 = keys[k + 1];
    const p3 = keys[Math.min(n - 1, k + 2)];
    for (let s = 0; s < 24; s++) {
      const t = s / 24;
      const t2 = t * t;
      const t3 = t2 * t;
      const q: V3 = [0, 0, 0];
      for (let d = 0; d < 3; d++) q[d] = 0.5 * (2 * p1[d] + (-p0[d] + p2[d]) * t + (2 * p0[d] - 5 * p1[d] + 4 * p2[d] - p3[d]) * t2 + (-p0[d] + 3 * p1[d] - 3 * p2[d] + p3[d]) * t3);
      dense.push(q);
    }
  }
  dense.push(keys[n - 1]);
  const c: V3[] = [];
  const t: V3[] = [];
  const u: number[] = [];
  let total = 0;
  const acc: number[] = [0];
  for (let k = 1; k < dense.length; k++) {
    total += Math.sqrt((dense[k][0] - dense[k - 1][0]) ** 2 + (dense[k][1] - dense[k - 1][1]) ** 2 + (dense[k][2] - dense[k - 1][2]) ** 2);
    acc.push(total);
  }
  const count = Math.max(2, Math.round(total / step) + 1);
  let k = 1;
  for (let v = 0; v < count; v++) {
    const s = (v / (count - 1)) * total;
    while (k < dense.length - 1 && acc[k] < s) k++;
    const f = (s - acc[k - 1]) / Math.max(1e-6, acc[k] - acc[k - 1]);
    const a = dense[k - 1];
    const b = dense[k];
    c.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]);
    const dl = Math.max(1e-6, Math.sqrt((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2 + (b[2] - a[2]) ** 2));
    t.push([(b[0] - a[0]) / dl, (b[1] - a[1]) / dl, (b[2] - a[2]) / dl]);
    u.push(s / total);
  }
  return { c, t, u };
}

/** Leviathan: a serpent spine ~4.5 km over the dunes like broken bridges (4 arches), rib pairs on the arches. */
function leviathan(): SkeletonLayout {
  const rnd = prng(1701);
  const bones: BoneDef[] = [];
  const spine: number[] = [];
  const N = 90;
  const humps: [number, number, number][] = [[0.2, 0.075, 150], [0.42, 0.1, 270], [0.68, 0.14, 340], [0.885, 0.05, 110]];
  const H = (t: number) => {
    let h = 0;
    for (const [c, w, A] of humps) if (Math.abs(t - c) < w) h = Math.max(h, A * Math.sin((Math.PI * (t - (c - w))) / (2 * w)));
    return h;
  };
  const rv = (t: number) => 5 + 21 * sstep(0, 0.34, t) * (1 - 0.3 * sstep(0.86, 1, t));
  const P = (t: number): V3 => [-2300 + 4450 * t, G0 + rv(t) * 0.35 + H(t), 230 * Math.sin(Math.PI * 2 * 1.25 * t + 0.7) * (0.35 + 0.65 * t)];
  for (let k = 0; k < N; k++) {
    const t = k / (N - 1);
    const c = P(t);
    const a = P(Math.max(0, t - 0.004));
    const b = P(Math.min(1, t + 0.004));
    const l = Math.max(1e-6, Math.sqrt((b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2 + (b[2] - a[2]) ** 2));
    const grounded = H(t) < 14;
    const v = vert(c, [(b[0] - a[0]) / l, (b[1] - a[1]) / l, (b[2] - a[2]) / l], rv(t), k, grounded);
    if (k < 22) v.role = 'tail';
    spine.push(bones.length);
    bones.push(v);
  }
  // rib pairs on the arches (every 2nd vertebra), some long gone
  for (let k = 4; k < N - 5; k += 2) {
    const t = k / (N - 1);
    const h = H(t);
    if (h < 36) continue;
    const vb = bones[spine[k]];
    const c: V3 = [vb.pts[0], vb.pts[1] - vb.r0 * 0.3, vb.pts[2]];
    const tx = vb.pts[3] - vb.pts[0];
    const tz = vb.pts[5] - vb.pts[2];
    const tl = Math.max(1e-6, Math.sqrt(tx * tx + tz * tz));
    for (const side of [-1, 1]) {
      if (rnd() < 0.18) continue;
      const D = c[1] - BURY;
      const W = 0.42 * D + 60 + rnd() * 40;
      bones.push(ribArc(c, (-tz / tl) * side, (tx / tl) * side, W, D, vb.r0 * 0.42, spine[k]));
    }
  }
  // the serpent skull at the head end, jaw on the sand
  const last = bones[spine[N - 1]];
  const dx = last.pts[3] - last.pts[0];
  const dz = last.pts[5] - last.pts[2];
  const dl = Math.max(1e-6, Math.sqrt(dx * dx + dz * dz));
  const sk = skull([last.pts[0] + (dx / dl) * 150, G0 + 34, last.pts[2] + (dz / dl) * 150], dx / dl, dz / dl, 270, 150, 110, 0.12);
  const skullIdx = bones.length;
  bones.push(sk);
  const flyA = bones[spine[Math.round(0.56 * (N - 1))]].pts.slice(0, 3) as V3;
  const flyB = bones[spine[Math.round(0.8 * (N - 1))]].pts.slice(0, 3) as V3;
  flyA[1] *= 0.5;
  flyB[1] *= 0.5;
  return { species: 0, name: 'Leviathan', bones, spine, height: 380, radius: 500, flyA, flyB, skull: skullIdx };
}

/** Titanbeast: a collapsed quadruped, rib cage ~850 m tall, femur pillars, a 450 m skull (the arena), tusk arches. */
function titanbeast(): SkeletonLayout {
  const rnd = prng(1702);
  const bones: BoneDef[] = [];
  const spine: number[] = [];
  const keys: V3[] = [[-2300, G0 + 4, 60], [-1700, G0 + 8, 20], [-1350, 120, 0], [-1080, 420, 0], [-800, 690, 0], [-150, 850, 0], [500, 770, 0], [840, 430, 0], [1040, 170, 0], [1120, G0 + 40, 0]];
  const sp = spinePath(keys, 50);
  const n = sp.c.length;
  const hipX = -800;
  const shX = 500;
  let hipK = 0;
  let shK = 0;
  for (let k = 0; k < n; k++) {
    if (Math.abs(sp.c[k][0] - hipX) < Math.abs(sp.c[hipK][0] - hipX)) hipK = k;
    if (Math.abs(sp.c[k][0] - shX) < Math.abs(sp.c[shK][0] - shX)) shK = k;
  }
  const gapLo = 30;
  const gapHi = 110;
  const rv = (x: number, y: number) => Math.max(7, Math.min(34, 8 + (y / 850) * 28)) * (x > shX ? 0.82 : 1);
  for (let k = 0; k < n; k++) {
    const c = sp.c[k];
    const r = rv(c[0], c[1]);
    const grounded = c[1] < G0 + 40;
    const v = vert(c, sp.t[k], r, k, grounded);
    v.role = c[0] < hipX - 60 ? 'tail' : c[0] > shX + 60 ? 'neck' : 'spine';
    if (k === hipK || k === shK) v.anchor = true;
    if (c[0] > gapLo && c[0] < gapHi) {
      // the gap where the spine broke: these lie on the ground below
      v.pre = true;
      v.grounded = true;
      v.anchor = true;
      const yaw = rnd() * 6.28;
      v.pts = [c[0] + (rnd() - 0.5) * 120, G0 + r * 0.55, c[2] + (rnd() - 0.5) * 160, c[0] + Math.cos(yaw), G0 + r * 0.55 + 0.35, c[2] + Math.sin(yaw)];
      bones.push(v);
      continue;
    }
    spine.push(bones.length);
    bones.push(v);
  }
  // the cage: a rib pair on every 2nd back vertebra (~100 m gaps: a jet slaloms them), the widest in the middle,
  // gone around the gap
  for (const bi of spine.slice()) {
    const vb = bones[bi];
    const x = vb.pts[0];
    if (x < -650 || x > 440 || (x > gapLo - 70 && x < gapHi + 70) || vb.i % 2) continue;
    const c: V3 = [x, vb.pts[1] - vb.r0 * 0.35, vb.pts[2]];
    const prof = Math.sin((Math.PI * (x + 650)) / 1090);
    for (const side of [-1, 1]) {
      if (rnd() < 0.12) continue;
      const D = c[1] - BURY;
      const W = 300 + 150 * prof + rnd() * 30;
      bones.push(ribArc(c, 0, side, W, D, vb.r0 * 0.5, bi));
    }
  }
  // legs: tibia (ground → knee) + femur (knee → hip / shoulder) under the hips and shoulders
  const legAt = (x: number, k: number, fwd: number) => {
    const vbi = spine.find((b) => bones[b].i === k) ?? spine[0];
    const vb = bones[vbi];
    const hipY = vb.pts[1] - vb.r0;
    for (const side of [-1, 1]) {
      const foot: V3 = [x + fwd * 40, BURY + 10, side * 330];
      const knee: V3 = [x - fwd * 70, 250, side * 250];
      const hip: V3 = [x, hipY, side * 90];
      const ti = bones.length;
      const tib = long(foot, knee, 24, 30, 'leg', -1, HP.leg);
      tib.holds = vbi;
      bones.push(tib);
      const fem = long(knee, hip, 34, 40, 'leg', ti, HP.leg);
      fem.holds = tib.holds;
      bones.push(fem);
    }
  };
  legAt(hipX, hipK, -1);
  legAt(shX, shK, 1);
  // the skull, lying a little on its side, half buried: the arena
  const skullIdx = bones.length;
  // lying on its side (roll 0.9): one eye socket at ground level (ram it out), the other open to the sky
  bones.push(skull([1120 + 200, G0 + 40, 0], 1, 0, 450, 300, 250, 0.9));
  // tusks: arches 800 m forward over the sand
  for (const side of [-1, 1]) {
    const a: V3 = [1120 + 200 + 160, 96, side * 70];
    const ang = side * 0.3;
    const b: V3 = [a[0] + Math.cos(ang) * 760, BURY, a[2] + Math.sin(ang) * 760];
    bones.push(arcBetween(a, b, 330, 300, 30, 8, 'tusk', -1, HP.tusk));
  }
  // the fly line: 130 m off the spine axis (clear of the rising tail, between the legs and the cage wall)
  return { species: 1, name: 'Titanbeast', bones, spine, height: 900, radius: 600, flyA: [-760, 380, 130], flyB: [480, 380, 130], skull: skullIdx };
}

/** Skywing: spread wing bones 3 km span, half sunk; a low body, a long neck, a beaked skull. */
function skywing(): SkeletonLayout {
  const rnd = prng(1703);
  const bones: BoneDef[] = [];
  const spine: number[] = [];
  const keys: V3[] = [[-560, G0 + 4, 0], [-300, 60, 0], [0, 78, 0], [380, 70, 0], [560, 150, 0], [760, 120, 0], [900, G0 + 26, 0]];
  const sp = spinePath(keys, 30);
  for (let k = 0; k < sp.c.length; k++) {
    const c = sp.c[k];
    const r = c[0] > 400 ? 9 : c[0] < -380 ? 6 : 13;
    const v = vert(c, sp.t[k], r, k, c[1] < G0 + 22);
    v.role = c[0] > 400 ? 'neck' : c[0] < -380 ? 'tail' : 'spine';
    if (Math.abs(c[0] - 220) < 16) v.anchor = true;
    spine.push(bones.length);
    bones.push(v);
  }
  for (const bi of spine.slice()) {
    const vb = bones[bi];
    const x = vb.pts[0];
    if (x < -260 || x > 330 || vb.i % 2) continue;
    const c: V3 = [x, vb.pts[1] - 4, vb.pts[2]];
    for (const side of [-1, 1]) bones.push(ribArc(c, 0, side, 60 + rnd() * 20, c[1] - BURY, 6, bi));
  }
  const skullIdx = bones.length;
  bones.push(skull([960, G0 + 30, 0], 1, 0, 180, 96, 84, 0.2));
  bones.push(long([1040, G0 + 30, 0], [1250, BURY + 20, 0], 26, 4, 'beak', -1, HP.tusk));
  bones[bones.length - 1].grounded = true;
  // the wings: humerus up to the elbow, radius + ulna down to the sunk wrist, three fingers arching out
  const sh = spine.find((b) => bones[b].anchor) ?? spine[0];
  for (const side of [-1, 1]) {
    const S: V3 = [220, 72, side * 40];
    const E: V3 = [40, 340, side * 560];
    const Wr: V3 = [260, BURY + 6, side * 1240];
    const hi = bones.length;
    const hum = long(S, E, 30, 26, 'wing', -1, HP.wing);
    hum.holds = sh;
    bones.push(hum);
    bones.push(long(E, Wr, 22, 18, 'wing', hi, HP.wing));
    bones.push(long([E[0] + 34, E[1] - 10, E[2]], [Wr[0] + 40, Wr[1], Wr[2] + side * 20], 16, 13, 'wing', hi, HP.wing));
    const tips: V3[] = [[640, BURY, side * 1520], [220, BURY, side * 1580], [-280, BURY, side * 1430]];
    for (const tp of tips) bones.push(arcBetween([Wr[0], G0, Wr[2]], tp, 230 + rnd() * 60, 170 + rnd() * 40, 15, 5, 'finger', -1, HP.wing));
  }
  return { species: 2, name: 'Skywing', bones, spine, height: 360, radius: 500, flyA: [-200, 150, -900], flyB: [-200, 150, 900], skull: skullIdx };
}

/**
 * The Spine Bridge: a vertebra chain across the gorge (u = model X from -740 to +740, the gorge's rims at ±BRIDGE.rim),
 * a road deck on top, rib pairs hanging into the gorge. Model y = 0 is the rim level (the deck runs at DECK_Y, a
 * gentle arch); vertebrae on the rims are anchors.
 */
export const BRIDGE = {
  cell: 14000,
  chance: 0.7,
  /** Half span of the deck (m) and the gorge's rim half-width / floor half-width / depth (m). */
  half: 760,
  rim: 520,
  floor: 220,
  depth: 230,
  /** Gorge length either side of the bridge (m) and the flattened rim pad around it. */
  len: 3200,
  pad: 1100,
  deckY: 1.2,
  arch: 34,
  deckHalfW: 11,
  deckT: 3,
  step: 40,
};

function bridge(): SkeletonLayout {
  const rnd = prng(1704);
  const bones: BoneDef[] = [];
  const spine: number[] = [];
  const n = Math.round((2 * BRIDGE.half) / BRIDGE.step) + 1;
  for (let k = 0; k < n; k++) {
    const u = -BRIDGE.half + k * BRIDGE.step;
    const f = u / BRIDGE.half;
    const y = BRIDGE.deckY - 9 + BRIDGE.arch * (1 - f * f);
    const dy = (-2 * BRIDGE.arch * f) / BRIDGE.half;
    const l = Math.sqrt(1 + dy * dy);
    const onRim = Math.abs(u) > BRIDGE.rim + 10;
    const v = vert([u, y, 0], [1 / l, dy / l, 0], 13, k, onRim);
    v.anchor = onRim;
    spine.push(bones.length);
    bones.push(v);
  }
  // the road deck: one slab per vertebra (it goes with its vertebra)
  for (const bi of spine.slice()) {
    const vb = bones[bi];
    const u = vb.pts[0];
    const a: V3 = [u - BRIDGE.step * 0.52, 0, 0];
    const b: V3 = [u + BRIDGE.step * 0.52, 0, 0];
    const yA = BRIDGE.deckY + BRIDGE.arch * (1 - (a[0] / BRIDGE.half) ** 2);
    const yB = BRIDGE.deckY + BRIDGE.arch * (1 - (b[0] / BRIDGE.half) ** 2);
    a[1] = yA;
    b[1] = yB;
    const d: BoneDef = { kind: BK.deck, role: 'deck', pts: [...a, ...b], r0: BRIDGE.deckHalfW, r1: BRIDGE.deckT, i: -1, on: bi, anchor: false, grounded: vb.grounded, hp: HP.deck, len: BRIDGE.step };
    bones.push(d);
  }
  // rib pairs hanging into the gorge (every 2nd vertebra over the void)
  for (const bi of spine.slice()) {
    const vb = bones[bi];
    if (vb.grounded || vb.i % 2) continue;
    const c: V3 = [vb.pts[0], vb.pts[1] - 6, 0];
    const D = 70 + 110 * (1 - Math.abs(c[0]) / BRIDGE.rim) + rnd() * 30;
    for (const side of [-1, 1]) {
      const r = ribArc(c, 0, side, 44 + rnd() * 18, D, 6, bi);
      // ribs curl back under the deck (they hang, the gorge floor is far below)
      r.pts[10] = c[1] - D;
      r.pts[11] = side * 30;
      bones.push(r);
    }
  }
  return { species: BRIDGE_SPECIES, name: 'Spine Bridge', bones, spine, height: BRIDGE.deckY + BRIDGE.arch + 30, radius: BRIDGE.half, flyA: [-BRIDGE.half, BRIDGE.deckY + 6, 0], flyB: [BRIDGE.half, BRIDGE.deckY + 6, 0], skull: -1 };
}

const LAYOUTS: (SkeletonLayout | null)[] = [null, null, null, null];

/** The bone layout of a species (0..2) or the Spine Bridge (3). Memoized: never mutate it. */
export function skeletonLayout(species: number): SkeletonLayout {
  const s = species >= 0 && species <= 3 ? species : 0;
  let L = LAYOUTS[s];
  if (!L) {
    L = s === 0 ? leviathan() : s === 1 ? titanbeast() : s === 2 ? skywing() : bridge();
    LAYOUTS[s] = L;
  }
  return L;
}

/** Point on a bone's cubic Bézier (arcs) at t (0..1) into out. */
export function arcPoint(p: readonly number[], t: number, out: V3): V3 {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  for (let k = 0; k < 3; k++) out[k] = a * p[k] + b * p[3 + k] + c * p[6 + k] + d * p[9 + k];
  return out;
}

// ─────────────────────────────── W04 far / mid models ───────────────────────────────

/**
 * W04 model of a species (band 1 = mid: every vertebra a blob, every rib 3 tubes; band 2 = far: the spine as one tube
 * polyline, a quarter of the ribs, the skull hull; ≤ 600 tris). The rules give `far` = the band-2 key.
 */
export function bonesFarModel(species: number, band: 1 | 2): GiantModel {
  const L = skeletonLayout(species);
  const parts: GiantPart[] = [];
  const q: V3 = [0, 0, 0];
  const r: V3 = [0, 0, 0];
  const col = (b: BoneDef, k: number) => (k % 3 === 0 ? BONE.shade : b.role === 'leg' || b.role === 'tusk' ? BONE.old : BONE.bone);
  if (band === 2) {
    // spine polyline: one tube per ~6 vertebrae
    const sp = L.spine;
    for (let k = 0; k + 1 < sp.length; k += 6) {
      const a = L.bones[sp[k]];
      const b = L.bones[sp[Math.min(sp.length - 1, k + 6)]];
      if (b.i - a.i > 8) continue; // across the gap
      parts.push({ k: 'tube', a: [a.pts[0], a.pts[1], a.pts[2]], b: [b.pts[0], b.pts[1], b.pts[2]], r0: a.r0 * 0.9, r1: b.r0 * 0.9, seg: 4, color: BONE.bone });
    }
  } else {
    for (const bi of L.spine) {
      const b = L.bones[bi];
      parts.push({ k: 'blob', c: [b.pts[0], b.pts[1], b.pts[2]], s: [b.r0 * 1.3, b.r0 * 1.5, b.r0 * 1.3], seg: 0, color: b.i % 2 ? BONE.bone : BONE.shade, jitter: 0.12 });
    }
  }
  let ribN = 0;
  L.bones.forEach((b, k) => {
    if (b.pre) return;
    if (b.kind === BK.arc) {
      ribN++;
      if (band === 2 && b.role === 'rib' && ribN % 4) return;
      const steps = band === 2 ? 2 : 3;
      arcPoint(b.pts, 0, q);
      for (let s = 1; s <= steps; s++) {
        arcPoint(b.pts, s / steps, r);
        const rr0 = b.r0 + (b.r1 - b.r0) * ((s - 1) / steps);
        const rr1 = b.r0 + (b.r1 - b.r0) * (s / steps);
        parts.push({ k: 'tube', a: [q[0], q[1], q[2]], b: [r[0], r[1], r[2]], r0: rr0, r1: rr1, seg: 5, color: col(b, k) });
        q[0] = r[0];
        q[1] = r[1];
        q[2] = r[2];
      }
    } else if (b.kind === BK.long || b.kind === BK.deck) {
      parts.push({ k: 'tube', a: [b.pts[0], b.pts[1], b.pts[2]], b: [b.pts[3], b.pts[4], b.pts[5]], r0: b.kind === BK.deck ? b.r0 * 0.6 : b.r0, r1: b.kind === BK.deck ? b.r0 * 0.6 : b.r1, seg: 5, color: b.kind === BK.deck ? BONE.road : BONE.old });
    } else if (b.kind === BK.skull && b.dims) {
      const [Ls, Ws, Hs] = b.dims;
      const dx = b.pts[3] - b.pts[0];
      const dz = b.pts[5] - b.pts[2];
      parts.push({ k: 'blob', c: [b.pts[0] + dx * Ls * 0.1, b.pts[1] + Hs * 0.1, b.pts[2] + dz * Ls * 0.1], s: [Ls * 0.5, Hs * 0.5, Ws * 0.5], seg: 1, color: BONE.bone, jitter: 0.1 });
      parts.push({ k: 'blob', c: [b.pts[0] + dx * Ls * 0.42, b.pts[1] - Hs * 0.08, b.pts[2] + dz * Ls * 0.42], s: [Ls * 0.3, Hs * 0.28, Ws * 0.3], seg: 0, color: BONE.shade, jitter: 0.1 });
    }
  });
  const top = L.flyA;
  return {
    height: L.height,
    radius: L.radius,
    parts,
    glowAt: [top[0], L.height * 0.7, top[2]],
    glowColor: BONE.glow,
    glowSize: Math.max(160, L.height * 0.5),
    material: 'bone',
    surface: 'rock',
    lieDrop: 40,
  };
}

// ─────────────────────────────── the Spine Bridge lattice ───────────────────────────────

export interface BridgeSite {
  i: number;
  j: number;
  /** ABSOLUTE centre (the middle of the span), yaw of the deck (model X → world), design (rim) level. */
  ax: number;
  az: number;
  yaw: number;
  /** Along-deck unit (world). */
  ux: number;
  uz: number;
}

const _bs: BridgeSite = { i: 0, j: 0, ax: 0, az: 0, yaw: 0, ux: 1, uz: 0 };

/** The bridge candidate of lattice cell (i, j) or null (reused object: copy what you keep). */
export function bridgeCell(seed: number, i: number, j: number, out: BridgeSite = _bs): BridgeSite | null {
  if (hash2(seed, i, j, SALT_BRIDGE) >= BRIDGE.chance) return null;
  out.i = i;
  out.j = j;
  out.ax = (i + 0.3 + 0.4 * hash2(seed, i, j, SALT_BRIDGE + 1)) * BRIDGE.cell;
  out.az = (j + 0.3 + 0.4 * hash2(seed, i, j, SALT_BRIDGE + 2)) * BRIDGE.cell;
  out.yaw = hash2(seed, i, j, SALT_BRIDGE + 3) * Math.PI * 2;
  // W04's pose convention: world = R_y(yaw) · model → model +X goes to (cos yaw, −sin yaw)
  out.ux = Math.cos(out.yaw);
  out.uz = -Math.sin(out.yaw);
  return out;
}

/** The bridge candidate whose gorge / pad can reach (ax, az) (≤ len + pad), or null. */
export function bridgeNear(seed: number, ax: number, az: number, reach = BRIDGE.len + BRIDGE.pad): BridgeSite | null {
  const ci = Math.floor(ax / BRIDGE.cell);
  const cj = Math.floor(az / BRIDGE.cell);
  let best: BridgeSite | null = null;
  let bd = reach;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const s = bridgeCell(seed, ci + di, cj + dj);
      if (!s) continue;
      const d = Math.sqrt((s.ax - ax) ** 2 + (s.az - az) ** 2);
      if (d < bd) {
        bd = d;
        best = { ...s };
      }
    }
  }
  return best;
}

/** Bridge frame: along-deck u, across v of an ABSOLUTE point (relative to a site). */
export function bridgeUV(s: BridgeSite, ax: number, az: number, out: { u: number; v: number }): { u: number; v: number } {
  const dx = ax - s.ax;
  const dz = az - s.az;
  out.u = dx * s.ux + dz * s.uz;
  out.v = -dx * s.uz + dz * s.ux;
  return out;
}

const _uv = { u: 0, v: 0 };
/** Scratch of the last `bridgeGround` call: the pad weight (0..1) and the gorge carve (m). */
export const BRIDGE_HIT = { pad: 0, carve: 0, gorge: 0 };

/**
 * Ground shaping of the Spine Bridge site near (ax, az): blend `h` toward the design level `level` on the pad and cut
 * the gorge (a 1 km rim-to-rim trench across the deck line, 230 m deep, 3.2 km long either way, wobbling). Pure.
 */
export function bridgeGround(seed: number, n: Noise2, ax: number, az: number, h: number, level: number): number {
  BRIDGE_HIT.pad = 0;
  BRIDGE_HIT.carve = 0;
  BRIDGE_HIT.gorge = 0;
  const s = bridgeNear(seed, ax, az, BRIDGE.len + BRIDGE.pad + 400);
  if (!s) return h;
  bridgeUV(s, ax, az, _uv);
  const u = _uv.u + 60 * n.n(_uv.v / 900 + s.i * 3.1, s.j * 1.7);
  const v = _uv.v;
  const au = Math.abs(u);
  const av = Math.abs(v);
  // pad: a level stretch around the abutments
  const padW = (1 - sstep(BRIDGE.half + 200, BRIDGE.half + BRIDGE.pad, au)) * (1 - sstep(500, 900, av));
  let out = h + (level - h) * padW;
  // the gorge: across the deck line, fading out toward its ends
  const along = 1 - sstep(BRIDGE.len * 0.65, BRIDGE.len, av);
  if (along > 0) {
    const wob = 1 + 0.12 * n.n(v / 500 + s.j, s.i * 2.3);
    const rim = BRIDGE.rim * wob;
    const fl = BRIDGE.floor * wob;
    if (au < rim) {
      const t = au <= fl ? 0 : (au - fl) / (rim - fl);
      // a steep wall with a talus foot (0 = floor, 1 = rim)
      const wall = t * t * (3 - 2 * t) * 0.35 + Math.pow(t, 4) * 0.65;
      const depth = BRIDGE.depth * along * (0.92 + 0.08 * n.n(v / 300, au / 300));
      const floorY = Math.min(out, level) - depth;
      const target = floorY + (out - floorY) * wall;
      BRIDGE_HIT.carve = out - target;
      BRIDGE_HIT.gorge = 1 - t;
      out = target;
    }
  }
  BRIDGE_HIT.pad = padW;
  return out;
}

// ─────────────────────────────── tar pits ───────────────────────────────

export const TAR = { cell: 640, chance: 0.42, rMin: 20, rMax: 80, depth: 1.5 };

export interface TarPit {
  ax: number;
  az: number;
  r: number;
  /** Stable id (cell). */
  id: number;
}

const _pit: TarPit = { ax: 0, az: 0, r: 0, id: 0 };

/** The tar pit of cell (i, j) or null (only in the cracked pans). Reused object. */
export function tarCell(seed: number, n: Noise2, i: number, j: number, out: TarPit = _pit): TarPit | null {
  if (hash2(seed, i, j, SALT_TAR) >= TAR.chance) return null;
  out.ax = (i + 0.2 + 0.6 * hash2(seed, i, j, SALT_TAR + 1)) * TAR.cell;
  out.az = (j + 0.2 + 0.6 * hash2(seed, i, j, SALT_TAR + 2)) * TAR.cell;
  if (panMask(n, out.ax, out.az) < 0.75) return null;
  out.r = TAR.rMin + (TAR.rMax - TAR.rMin) * Math.pow(hash2(seed, i, j, SALT_TAR + 3), 1.4);
  out.id = (i + 32768) * 65536 + (j + 32768);
  return out;
}

/** Scratch of the last `tarAt` call: u = distance / radius of the nearest pit (9 = none), its centre and radius. */
export const TAR_HIT = { u: 9, ax: 0, az: 0, r: 0, id: -1 };

/** The tar pit under an ABSOLUTE point (Worley blob: a wobbly edge). Returns u = d / R (< 1 inside, 9 = none). */
export function tarAt(seed: number, n: Noise2, ax: number, az: number): number {
  TAR_HIT.u = 9;
  TAR_HIT.id = -1;
  const ci = Math.floor(ax / TAR.cell);
  const cj = Math.floor(az / TAR.cell);
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const p = tarCell(seed, n, ci + di, cj + dj);
      if (!p) continue;
      const dx = ax - p.ax;
      const dz = az - p.az;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > p.r * 1.5) continue;
      const ang = Math.atan2(dz, dx);
      const wob = 1 + 0.14 * Math.sin(ang * 3 + p.id * 0.37) + 0.07 * Math.sin(ang * 5 - p.id * 0.11);
      const u = d / (p.r * wob);
      if (u < TAR_HIT.u) {
        TAR_HIT.u = u;
        TAR_HIT.ax = p.ax;
        TAR_HIT.az = p.az;
        TAR_HIT.r = p.r;
        TAR_HIT.id = p.id;
      }
    }
  }
  return TAR_HIT.u;
}

/** Every tar pit whose centre lies in the ABSOLUTE rectangle (fresh objects), appended to `out`. */
export function tarPitsInRect(seed: number, n: Noise2, minX: number, minZ: number, maxX: number, maxZ: number, out: TarPit[]): number {
  let c = 0;
  for (let i = Math.floor(minX / TAR.cell); i <= Math.floor(maxX / TAR.cell); i++) {
    for (let j = Math.floor(minZ / TAR.cell); j <= Math.floor(maxZ / TAR.cell); j++) {
      const p = tarCell(seed, n, i, j);
      if (!p || p.ax < minX || p.ax > maxX || p.az < minZ || p.az > maxZ) continue;
      out.push({ ...p });
      c++;
    }
  }
  return c;
}
