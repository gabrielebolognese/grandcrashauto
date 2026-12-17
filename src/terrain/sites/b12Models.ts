import type { Hex } from '../biomes/types';
import type { GiantModel, GiantPart, V3 } from '../giants/models';

/**
 * B12 · the mushroom forest's own landmarks (PURE data, W05 lattice + W04 runtime; T2). Registered through
 * `LANDMARK_MODELS` (sites/models.ts spreads this table), types appended in landmarkTypes.ts:
 *  - `lm.fairyRing`: seven 70–130 m bell caps standing in a 260 m ring on a levelled meadow, a glowing mycelium ring on
 *    the ground between them, little mushrooms in the gaps, a glowing pool in the middle. Every bell is a trampoline.
 *  - `lm.mushroomArch`: two stems leaning into one 230 m cap: drive under it, fly through it, bounce on top of it.
 *  - `lm.sporeHollow`: a crater of glowing pools (rim with two gaps), spore chimneys puffing over it and a 50 m
 *    puffball in the middle (bouncy). The live module (features/biome-mushrooms) bursts spores when one breaks.
 * Base centre at the origin, +Y up, ≥ 120 m tall or ≥ 300 m wide (W05 rule: reads to the horizon).
 */

type P = Partial<GiantPart>;
const tube = (a: V3, b: V3, r0: number, r1: number, color: Hex, o: P = {}): GiantPart => ({ k: 'tube', a, b, r0, r1, color, ...o });
const blob = (c: V3, s: V3, color: Hex, o: P = {}): GiantPart => ({ k: 'blob', c, s, color, ...o });
const lathe = (c: V3, prof: number[], color: Hex, o: P = {}): GiantPart => ({ k: 'lathe', c, prof, color, ...o });
const torus = (c: V3, R: number, r: number, color: Hex, o: P = {}): GiantPart => ({ k: 'torus', c, s: [R, r, 0], color, ...o });

const STEM = 0xefe3cf;
const STEM2 = 0xcdbfae;
const RED = 0xd4483c;
const ORANGE = 0xe88a3a;
const VIOLET = 0x8a5ab8;
const LILAC = 0xa77ad0;
const TEAL = 0x3aa6a0;
const SPOT = 0xfff6ea;
const PINK = 0xff9ae0;
const CYAN = 0x7af0ff;
const SPORE = 0xc8ff9a;
const MOSS = 0x5a6a4a;
const EARTH = 0x4a3f36;
const GOLDEN = 2.399963;

/** One bell cap on a leaning stem: base (x, z), bell rim radius R, top of the bell at `top` m. */
function bell(parts: GiantPart[], x: number, z: number, top: number, R: number, color: Hex, rim: Hex, lx: number, lz: number, spots: number): void {
  const r = R / 34;
  const cy = top - 30 * r;
  const tx = x + lx;
  const tz = z + lz;
  parts.push(tube([x, -4, z], [x + lx * 0.55, cy * 0.55, z + lz * 0.55], 0.26 * R, 0.21 * R, STEM, { seg: 8, jitter: 0.05 }));
  parts.push(tube([x + lx * 0.55, cy * 0.55 - 1, z + lz * 0.55], [tx, cy + 6 * r, tz], 0.21 * R, 0.16 * R, STEM2, { seg: 8, jitter: 0.05 }));
  // bulb at the foot
  parts.push(blob([x, 2, z], [0.42 * R, 0.22 * R, 0.42 * R], 0xe6d8bc, { jitter: 0.2, minor: true, col: false }));
  // the bell: a tall dome flaring at the rim (r, y pairs from the crown down), gills under it, a glowing rim
  parts.push(lathe([tx, cy, tz], [0, 30 * r, 14 * r, 28 * r, 24 * r, 20 * r, 30 * r, 6 * r, 34 * r, -4 * r, 31 * r, -6 * r], color, { seg: 12, jitter: 0.03 }));
  parts.push(lathe([tx, cy, tz], [31 * r, -6 * r, 18 * r, -3 * r, 0, -1 * r], 0xf0dcc8, { seg: 12, col: false, minor: true }));
  parts.push(torus([tx, cy - 5 * r, tz], 32 * r, 1.8 * r, rim, { seg: 12, glow: 1, minor: true, col: false }));
  for (let i = 0; i < spots; i++) {
    const a = i * GOLDEN + x * 0.01;
    const rr = (8 + (i % 3) * 7) * r;
    const sy = cy + 30 * r * (1 - Math.pow(rr / (34 * r), 2) * 0.55);
    const sz = (3.5 + (i % 2) * 2) * r;
    parts.push(blob([tx + Math.cos(a) * rr, sy, tz + Math.sin(a) * rr], [sz, sz * 0.4, sz], SPOT, { seg: 0, glow: 0.5, minor: true, col: false }));
  }
}

/** A little mushroom (minor, no collider): stem + cap. */
function little(parts: GiantPart[], x: number, z: number, h: number, color: Hex, glow: number): void {
  parts.push(tube([x, -1, z], [x, h, z], h * 0.1, h * 0.08, STEM, { seg: 5, minor: true, col: false }));
  parts.push(blob([x, h, z], [h * 0.45, h * 0.22, h * 0.45], color, { seg: 0, glow, minor: true, col: false }));
}

/** Fairy ring: seven bell caps in a 130 m-radius ring (one gap facing the front, +Z), glowing ring on the ground. */
/** The fairy ring's bells (model space, scale 1): base x / z, top of the bell, rim radius (commands drop cars on them). */
export const FAIRY_BELLS: { x: number; z: number; top: number; R: number }[] = [];
const FAIRY_RR = 130;
const FAIRY_H = [118, 86, 132, 78, 104, 70, 124];
const FAIRY_R = [30, 24, 34, 22, 28, 20, 32];
for (let k = 0; k < 7; k++) {
  const a = ((k + 1) / 8) * Math.PI * 2 + 0.12 * Math.sin(k * 2.3);
  const x = Math.sin(a) * FAIRY_RR;
  const z = Math.cos(a) * FAIRY_RR;
  // the bell's top sits over the leaning stem's tip (lean in by 8 %)
  FAIRY_BELLS.push({ x: x * 0.92, z: z * 0.92, top: FAIRY_H[k], R: FAIRY_R[k] });
}

function fairyRing(): GiantModel {
  const parts: GiantPart[] = [];
  const RR = FAIRY_RR;
  const H = FAIRY_H;
  const R = FAIRY_R;
  const COL = [VIOLET, TEAL, RED, LILAC, ORANGE, TEAL, VIOLET];
  const RIM = [CYAN, PINK, CYAN, PINK, CYAN, PINK, CYAN];
  for (let k = 0; k < 7; k++) {
    // 7 bells over 8 slots: slot 0 (front, +Z) stays open as the way in
    const a = ((k + 1) / 8) * Math.PI * 2 + 0.12 * Math.sin(k * 2.3);
    const x = Math.sin(a) * RR;
    const z = Math.cos(a) * RR;
    // lean in toward the middle, a little
    bell(parts, x, z, H[k], R[k], COL[k], RIM[k], -x * 0.08, -z * 0.08, 4);
  }
  // the ring itself: a glowing mycelium band on the ground, an inner faint one, little mushrooms along it
  parts.push(torus([0, 0.6, 0], RR, 2.6, CYAN, { seg: 32, glow: 1, minor: true, col: false }));
  parts.push(torus([0, 0.4, 0], RR - 26, 1.2, PINK, { seg: 28, glow: 0.8, minor: true, col: false }));
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * Math.PI * 2 + 0.2;
    const rr = RR + ((k % 3) - 1) * 9;
    little(parts, Math.sin(a) * rr, Math.cos(a) * rr, 3 + (k % 4) * 1.6, k % 2 ? TEAL : RED, k % 2 ? 0.9 : 0.3);
  }
  // the middle: a glowing pool and a mossy elf stone
  parts.push(blob([0, 0.3, 0], [26, 0.6, 22], SPORE, { seg: 1, glow: 0.9, minor: true, col: false }));
  parts.push(blob([18, 3, -14], [9, 6, 7], MOSS, { jitter: 0.35 }));
  return { height: 136, radius: 140, parts, glowAt: [0, 70, 0], glowColor: CYAN, glowSize: 300, material: 'soft', surface: 'foliage', lieDrop: 8 };
}

/** Mushroom arch: two stems leaning into one cap (230 m wide, 250 m up): fly under it, bounce on top. */
function mushroomArch(): GiantModel {
  const parts: GiantPart[] = [];
  const legs: V3[][] = [
    [
      [-96, -6, 0],
      [-70, 80, 4],
      [-36, 160, 2],
      [-10, 206, 0],
    ],
    [
      [96, -6, 0],
      [72, 76, -4],
      [38, 158, -2],
      [10, 206, 0],
    ],
  ];
  const RAD = [19, 15, 12, 10];
  for (const L of legs) {
    parts.push(blob([L[0][0], 6, L[0][2]], [30, 16, 28], 0xe6d8bc, { jitter: 0.2 }));
    for (let i = 0; i < 3; i++) parts.push(tube(L[i], L[i + 1], RAD[i], RAD[i + 1], i % 2 ? STEM2 : STEM, { seg: 10, jitter: 0.06 }));
    // a ring (annulus) on each stem, glowing faintly
    parts.push(torus([L[1][0], L[1][1] + 10, L[1][2]], 17, 3.5, 0xf6efe0, { seg: 12, minor: true, col: false }));
  }
  // the cap: the parasol dome, orange with cream spots, pink-glowing gills underneath
  const cy = 206;
  parts.push(lathe([0, cy, 0], [0, 46, 40, 43, 74, 34, 100, 17, 116, -2, 111, -10], ORANGE, { seg: 18, jitter: 0.04 }));
  parts.push(lathe([0, cy, 0], [111, -10, 70, -8, 16, -4, 0, -4], 0xf0dcc8, { seg: 18, col: false }));
  parts.push(torus([0, cy - 9, 0], 104, 3.2, PINK, { seg: 24, glow: 1, minor: true, col: false }));
  parts.push(torus([0, cy - 7, 0], 64, 2.2, CYAN, { seg: 20, glow: 0.9, minor: true, col: false }));
  for (let i = 0; i < 12; i++) {
    const a = i * GOLDEN;
    const r = 20 + ((i * 37) % 80);
    const y = cy + 46 * Math.max(0, 1 - Math.pow(r / 116, 2)) * 0.95;
    const sz = 7 + (i % 3) * 3;
    parts.push(blob([Math.cos(a) * r, y, Math.sin(a) * r], [sz, sz * 0.4, sz], SPOT, { seg: 0, glow: 0.55, minor: true, col: false }));
  }
  // glowing spore lanterns hanging under the cap
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + 0.5;
    const r = 50 + (i % 2) * 30;
    parts.push(tube([Math.cos(a) * r, cy - 6, Math.sin(a) * r], [Math.cos(a) * r, cy - 26 - (i % 3) * 8, Math.sin(a) * r], 0.6, 0.4, STEM2, { seg: 3, minor: true, col: false }));
    parts.push(blob([Math.cos(a) * r, cy - 28 - (i % 3) * 8, Math.sin(a) * r], [3.2, 4, 3.2], i % 2 ? SPORE : CYAN, { seg: 0, glow: 1, minor: true, col: false }));
  }
  // little mushrooms round the feet
  for (let k = 0; k < 10; k++) {
    const side = k % 2 ? 1 : -1;
    const a = k * 1.7;
    little(parts, side * 96 + Math.cos(a) * 34, Math.sin(a) * 30, 4 + (k % 3) * 2, k % 3 ? RED : TEAL, k % 3 ? 0.3 : 0.9);
  }
  return { height: 252, radius: 110, parts, glowAt: [0, 196, 0], glowColor: PINK, glowSize: 260, material: 'soft', surface: 'foliage', lieDrop: 12 };
}

/** Spore Hollow: a crater rim (two gaps: front / back) round glowing pools, three spore chimneys, a 50 m puffball. */
function sporeHollow(): GiantModel {
  const parts: GiantPart[] = [];
  const RR = 132;
  for (let k = 0; k < 14; k++) {
    if (k === 0 || k === 7) continue; // the ways in (front +Z, back −Z)
    const a = (k / 14) * Math.PI * 2;
    const h = 18 + (k % 3) * 5;
    parts.push(blob([Math.sin(a) * RR, h * 0.35, Math.cos(a) * RR], [34, h, 34], k % 2 ? MOSS : 0x4f5e40, { jitter: 0.3, seg: 1 }));
    parts.push(blob([Math.sin(a) * (RR + 22), 4, Math.cos(a) * (RR + 22)], [26, 9, 26], EARTH, { jitter: 0.3, minor: true, col: false }));
  }
  // the pools: glowing discs on the levelled floor (no colliders: drive through them)
  const POOLS: [number, number, number, Hex][] = [
    [-58, 30, 30, CYAN],
    [52, 48, 24, PINK],
    [44, -56, 34, SPORE],
    [-50, -46, 22, CYAN],
    [-6, 82, 18, SPORE],
    [88, -4, 16, PINK],
  ];
  for (const [x, z, r, c] of POOLS) {
    parts.push(blob([x, 0.25, z], [r, 0.5, r * 0.85], c, { seg: 1, glow: 1, minor: true, col: false }));
    parts.push(torus([x, 0.5, z], r * 1.02, 1.1, 0x3a332c, { seg: 14, minor: true, col: false }));
  }
  // the giant puffball in the middle (a bouncy dome), warty, a glowing pore on top
  parts.push(blob([0, 20, 0], [27, 25, 27], 0xf4ece0, { seg: 2, jitter: 0.08 }));
  for (let i = 0; i < 10; i++) {
    const a = i * GOLDEN;
    const el = 0.2 + (i % 4) * 0.3;
    parts.push(blob([Math.cos(a) * Math.cos(el) * 27, 20 + Math.sin(el) * 25, Math.sin(a) * Math.cos(el) * 27], [3, 2, 3], 0xe0d6c4, { seg: 0, minor: true, col: false }));
  }
  parts.push(blob([0, 45, 0], [5, 1.6, 5], SPORE, { seg: 0, glow: 1, minor: true, col: false }));
  // spore chimneys round the rim: thin stalks with glowing puffs (the skyline: the hollow reads from afar)
  const CH: [number, number, number][] = [
    [0.9, 128, 4.2],
    [3.0, 104, 3.6],
    [5.1, 116, 3.9],
  ];
  for (const [a, h, r] of CH) {
    const x = Math.sin(a) * (RR + 8);
    const z = Math.cos(a) * (RR + 8);
    parts.push(tube([x, -2, z], [x * 0.97, h * 0.6, z * 0.97], r, r * 0.75, STEM2, { seg: 6, jitter: 0.08 }));
    parts.push(tube([x * 0.97, h * 0.6 - 1, z * 0.97], [x * 0.93, h, z * 0.93], r * 0.75, r * 0.5, STEM, { seg: 6, jitter: 0.08 }));
    parts.push(blob([x * 0.93, h + 6, z * 0.93], [r * 3.4, r * 2.4, r * 3.4], SPORE, { seg: 1, glow: 0.85, jitter: 0.25, col: false }));
  }
  for (let k = 0; k < 12; k++) {
    const a = k * 2.1 + 0.3;
    const rr = 70 + (k % 4) * 12;
    little(parts, Math.sin(a) * rr, Math.cos(a) * rr, 3 + (k % 3) * 1.5, k % 2 ? TEAL : ORANGE, k % 2 ? 0.9 : 0.4);
  }
  return { height: 136, radius: 150, parts, glowAt: [0, 60, 0], glowColor: SPORE, glowSize: 280, material: 'soft', surface: 'foliage', lieDrop: 6 };
}

/** T2 (B12): spread into LANDMARK_MODELS (sites/models.ts). */
export const B12_LANDMARK_MODELS: Record<string, GiantModel> = {
  'lm.fairyRing': fairyRing(),
  'lm.mushroomArch': mushroomArch(),
  'lm.sporeHollow': sporeHollow(),
};

/** Landmark type ids (landmarkTypes.ts) the live module reacts to. */
export const B12_LANDMARKS = ['fairyRing', 'mushroomArch', 'sporeHollow'] as const;
