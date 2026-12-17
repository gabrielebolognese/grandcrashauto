import type { Hex } from '../biomes/types';
import { registerGiantModel, type GiantModel, type GiantPart, type V3 } from '../giants/models';
// T2 hook (B12): the mushroom forest's landmark models (fairy ring, mushroom arch, Spore Hollow)
import { B12_LANDMARK_MODELS } from './b12Models';
import { B13_LANDMARK_MODELS } from './b13Models';

/**
 * W05 · Landmark models (PURE data: both threads import this file; the W04 runtime builds the three bands, colliders
 * and D03 columns from it). Landmark scale: every model is ≥ 120 m tall or ≥ 300 m wide so it reads to the horizon
 * through W04's far band (≤ 600 tris: minimum segments, no `minor` parts). Base centre at the origin, +Y up, local +Z
 * = the front. Keys are 'lm.<type>' (no clash with the giants).
 */

type P = Partial<GiantPart>;
const tube = (a: V3, b: V3, r0: number, r1: number, color: Hex, o: P = {}): GiantPart => ({ k: 'tube', a, b, r0, r1, color, ...o });
const cone = (a: V3, b: V3, r0: number, color: Hex, o: P = {}): GiantPart => ({ k: 'cone', a, b, r0, color, ...o });
const box = (c: V3, s: V3, color: Hex, o: P = {}): GiantPart => ({ k: 'box', c, s, color, ...o });
const blob = (c: V3, s: V3, color: Hex, o: P = {}): GiantPart => ({ k: 'blob', c, s, color, ...o });
const lathe = (c: V3, prof: number[], color: Hex, o: P = {}): GiantPart => ({ k: 'lathe', c, prof, color, ...o });
const torus = (c: V3, R: number, r: number, color: Hex, o: P = {}): GiantPart => ({ k: 'torus', c, s: [R, r, 0], color, ...o });

const RED = 0xd8452f;
const WHITE = 0xeeeae2;
const STEEL = 0x8c9096;
const CONCRETE = 0xc9c3b6;
const SAND = 0xc9b48f;

/** A guyed lattice mast (H m) with alternating aviation bands, three guy levels to three anchors. */
function mast(H: number, colA: Hex, colB: Hex, glow: Hex): GiantModel {
  const parts: GiantPart[] = [];
  const n = 7;
  for (let i = 0; i < n; i++) {
    const y0 = (i / n) * H;
    const y1 = ((i + 1) / n) * H;
    parts.push(tube([0, y0 - (i ? 0.5 : 3), 0], [0, y1 + 0.5, 0], 2.6 - i * 0.12, 2.6 - (i + 1) * 0.12, i % 2 ? colB : colA, { seg: 4 }));
  }
  parts.push(tube([0, H, 0], [0, H + 18, 0], 0.6, 0.3, STEEL, { seg: 4, col: false }));
  parts.push(blob([0, H + 18, 0], [1.8, 1.8, 1.8], glow, { glow: 1, col: false, seg: 0 }));
  const A = H * 0.47;
  for (let k = 0; k < 3; k++) {
    const a = (k * 2 * Math.PI) / 3 + 0.3;
    const ax = Math.sin(a) * A;
    const az = Math.cos(a) * A;
    for (const f of [0.33, 0.66, 0.96]) parts.push(tube([Math.sin(a) * 2, f * H, Math.cos(a) * 2], [ax, -1, az], 0.35, 0.35, 0x9a9a9a, { seg: 3, minor: true, col: false }));
    parts.push(box([ax, 1, az], [7, 4, 7], CONCRETE, { minor: true, col: false }));
  }
  parts.push(box([14, 3, 0], [12, 6, 9], 0xd9d2c5, { minor: true }));
  return {
    height: H + 18,
    radius: 3,
    parts,
    glowAt: [0, H + 18, 0],
    glowColor: glow,
    glowSize: 26,
    material: 'concrete',
    surface: 'concrete',
    lieDrop: 2,
    column: { y: [-3, 8, 14, 0.36 * H, 0.68 * H, H + 18], half: [[3, 3], [3, 3], [2.8, 2.8], [2.5, 2.5], [2.2, 2.2]] },
  };
}

function waterTower(): GiantModel {
  const parts: GiantPart[] = [];
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + Math.PI / 4;
    parts.push(tube([Math.sin(a) * 15, -2, Math.cos(a) * 15], [Math.sin(a) * 9, 84, Math.cos(a) * 9], 1.8, 1.5, 0x9aa4a8, { seg: 5 }));
    for (const y of [24, 52]) {
      const b = a + Math.PI / 2;
      const r = 15 - (y / 84) * 6;
      parts.push(tube([Math.sin(a) * r, y, Math.cos(a) * r], [Math.sin(b) * r, y + 18, Math.cos(b) * r], 0.5, 0.5, 0x9aa4a8, { seg: 3, minor: true, col: false }));
    }
  }
  parts.push(tube([0, -2, 0], [0, 84, 0], 3, 3, 0xb8c0c4, { seg: 6 }));
  parts.push(lathe([0, 80, 0], [0, 40, 6, 39, 18, 34, 24, 24, 24, 12, 18, 4, 6, 0, 0, 0], 0x5cc8d6, { seg: 14 }));
  parts.push(torus([0, 104, 0], 24.3, 1.2, WHITE, { seg: 16, minor: true }));
  parts.push(cone([0, 119, 0], [0, 126, 0], 3, RED, { seg: 6, col: false }));
  parts.push(blob([0, 126.5, 0], [1.2, 1.2, 1.2], 0xff3020, { glow: 1, col: false, seg: 0 }));
  return {
    height: 126,
    radius: 13,
    parts,
    glowAt: [0, 126, 0],
    glowColor: 0xff3020,
    glowSize: 18,
    material: 'concrete',
    surface: 'concrete',
    lieDrop: 10,
    column: { y: [-3, 6, 12, 50, 82, 126], half: [[12, 12], [12, 12], [11, 11], [10, 10], [14, 14]] },
  };
}

function grainElevator(): GiantModel {
  const parts: GiantPart[] = [];
  for (let k = 0; k < 6; k++) {
    const x = -40 + k * 16;
    parts.push(tube([x, -4, 0], [x, 92, 0], 8, 8, k % 2 ? CONCRETE : 0xd4cdbd, { seg: 10 }));
    parts.push(tube([x, -4, -16], [x, 92, -16], 8, 8, k % 2 ? 0xd4cdbd : CONCRETE, { seg: 10, minor: true }));
  }
  parts.push(box([-8, 104, -8], [104, 24, 34], 0xbfb8a8));
  parts.push(box([-30, 128, -8], [30, 24, 22], 0xb3ab99));
  parts.push(box([40, 50, 14], [6, 100, 6], 0x9a8f7a, { minor: true }));
  parts.push(tube([-30, 138, 4], [70, 6, 50], 1.6, 1.6, STEEL, { seg: 4, minor: true, col: false }));
  parts.push(box([-8, 117, 9.5], [100, 3, 1], 0xd8452f, { col: false }));
  return { height: 140, radius: 55, parts, material: 'concrete', surface: 'concrete', lieDrop: 10 };
}

function viaduct(): GiantModel {
  const parts: GiantPart[] = [];
  const L = 380;
  parts.push(box([0, 66, 0], [L, 8, 14], SAND));
  parts.push(box([0, 71.5, 6.5], [L, 3, 1.2], 0xb5a07c, { minor: true }));
  parts.push(box([0, 71.5, -6.5], [L, 3, 1.2], 0xb5a07c, { minor: true }));
  for (let k = 0; k <= 7; k++) {
    const x = -L / 2 + 10 + k * ((L - 20) / 7);
    const end = k === 0 || k === 7;
    parts.push(box([x, 16, 0], [end ? 18 : 11, 104, end ? 16 : 13], k % 2 ? SAND : 0xbda782));
    // arch spandrels: two slim slabs leaning into the next pier
    if (k < 7) {
      const xn = x + (L - 20) / 7;
      parts.push(tube([x + 4, 38, 0], [(x + xn) / 2, 60, 0], 4, 3, 0xbda782, { seg: 4, col: false }));
      parts.push(tube([(x + xn) / 2, 60, 0], [xn - 4, 38, 0], 3, 4, 0xbda782, { seg: 4, col: false }));
    }
  }
  return { height: 74, radius: 190, parts, material: 'stone', surface: 'rock', lieDrop: 4 };
}

function windmill(): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(lathe([0, 0, 0], [11, 100, 13, 70, 16, 30, 19, 2, 19, -6, 0, -6], 0xd8cdb4, { seg: 12 }));
  parts.push(torus([0, 60, 0], 15.2, 1.4, 0x6a4a32, { seg: 14, minor: true }));
  parts.push(cone([0, 99, 0], [0, 124, 0], 14, 0x6a4a32, { seg: 10 }));
  const hub: V3 = [0, 104, 16];
  parts.push(tube([0, 104, 8], hub, 2.4, 2.4, 0x4a3a2a, { seg: 6, col: false }));
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + Math.PI / 4;
    parts.push(tube(hub, [Math.sin(a) * 64, 104 + Math.cos(a) * 64, 17], 3.2, 2.6, k % 2 ? 0xeee4cc : 0xd9cba8, { seg: 4 }));
  }
  parts.push(blob([0, 104, 16.5], [3, 3, 3], 0xffd27a, { glow: 0.8, col: false, seg: 0 }));
  return { height: 168, radius: 16, parts, glowAt: [0, 104, 17], glowColor: 0xffd27a, glowSize: 12, material: 'stone', surface: 'rock', lieDrop: 8 };
}

function obsTower(): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(tube([0, -3, 0], [0, 150, 0], 8, 5.5, CONCRETE, { seg: 10 }));
  parts.push(lathe([0, 138, 0], [5, 24, 20, 22, 23, 14, 21, 6, 10, 0, 5, 0], 0xe8e2d4, { seg: 14 }));
  parts.push(torus([0, 152, 0], 22.5, 1.5, 0x5cc8d6, { seg: 16, glow: 0.6 }));
  parts.push(tube([0, 160, 0], [0, 196, 0], 1.6, 0.6, RED, { seg: 4, col: false }));
  parts.push(blob([0, 197, 0], [1.6, 1.6, 1.6], 0xff3020, { glow: 1, col: false, seg: 0 }));
  return {
    height: 197,
    radius: 8,
    parts,
    glowAt: [0, 197, 0],
    glowColor: 0xff3020,
    glowSize: 22,
    material: 'concrete',
    surface: 'concrete',
    lieDrop: 6,
    column: { y: [-3, 8, 14, 70, 136, 197], half: [[8, 8], [8, 8], [7, 7], [6, 6], [9, 9]] },
  };
}

function coolingTowers(): GiantModel {
  const parts: GiantPart[] = [];
  const prof = [43, 150, 39, 118, 44, 70, 52, 30, 61, 0];
  for (const x of [-72, 72]) {
    parts.push(lathe([x, -2, 0], prof, x < 0 ? 0xd9d4c8 : 0xcfc9bb, { seg: 16 }));
    parts.push(torus([x, 141, 0], 40.5, 1.6, RED, { seg: 16, minor: true }));
  }
  parts.push(box([0, 14, 70], [70, 28, 40], 0xa9a296, { minor: true }));
  parts.push(tube([20, 0, 80], [20, 90, 80], 3, 2.5, 0x9a9a9a, { seg: 6, minor: true }));
  return { height: 152, radius: 130, parts, material: 'concrete', surface: 'concrete', lieDrop: 10 };
}

function lighthouse(): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(blob([0, -6, 0], [34, 22, 30], 0x6a6560, { jitter: 0.25 }));
  for (let i = 0; i < 6; i++) {
    const y0 = 8 + i * 16;
    parts.push(tube([0, y0, 0], [0, y0 + 16.5, 0], 10 - i * 0.6, 10 - (i + 1) * 0.6, i % 2 ? WHITE : RED, { seg: 12 }));
  }
  parts.push(torus([0, 104, 0], 8.5, 1.4, 0x2a2a2a, { seg: 12, minor: true }));
  parts.push(tube([0, 104, 0], [0, 116, 0], 5.6, 5.6, 0xfff1c0, { seg: 10, glow: 1 }));
  parts.push(cone([0, 116, 0], [0, 126, 0], 7, 0x2a2a2a, { seg: 10 }));
  return { height: 126, radius: 12, parts, glowAt: [0, 110, 0], glowColor: 0xfff1c0, glowSize: 40, material: 'stone', surface: 'rock', lieDrop: 6, column: { y: [-10, 12, 20, 56, 90, 126], half: [[10, 10], [9.5, 9.5], [9, 9], [7.5, 7.5], [7, 7]] } };
}

function skiJump(): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(tube([0, -3, -6], [0, 150, -6], 8, 6, CONCRETE, { seg: 8 }));
  parts.push(box([0, 156, -6], [22, 14, 22], 0xd8452f));
  // the inrun: from the start gate down and out to the takeoff table
  parts.push(tube([0, 150, 0], [0, 72, 120], 5.5, 5.5, 0xe8e8ee, { seg: 4 }));
  parts.push(tube([0, 72, 120], [0, 56, 168], 5.5, 5.5, 0xe8e8ee, { seg: 4 }));
  for (const t of [0.3, 0.6, 0.85]) {
    const z = 120 * t;
    const y = 150 - 78 * t;
    parts.push(tube([0, -3, z], [0, y - 4, z], 2.2, 2.2, STEEL, { seg: 5 }));
  }
  parts.push(tube([0, -3, 150], [0, 58, 160], 2.6, 2.6, STEEL, { seg: 5 }));
  parts.push(blob([0, 164, -6], [2.5, 2.5, 2.5], 0xffffff, { glow: 1, col: false, seg: 0 }));
  return { height: 164, radius: 10, parts, glowAt: [0, 164, -6], glowColor: 0xffffff, glowSize: 24, material: 'concrete', surface: 'concrete', lieDrop: 6 };
}

function rockArch(): GiantModel {
  const parts: GiantPart[] = [];
  const A = 0xb5523a;
  const B = 0xc8643f;
  parts.push(tube([-110, -12, 0], [-82, 130, 4], 32, 22, A, { seg: 9, jitter: 0.35 }));
  parts.push(tube([110, -12, 0], [84, 128, -4], 30, 21, B, { seg: 9, jitter: 0.35 }));
  parts.push(tube([-96, 132, 2], [98, 130, -2], 24, 23, A, { seg: 9, jitter: 0.3 }));
  parts.push(blob([18, 176, 0], [34, 26, 30], 0xa8472f, { jitter: 0.3 }));
  parts.push(blob([-130, 4, 20], [30, 18, 26], B, { jitter: 0.3, minor: true }));
  return { height: 200, radius: 40, parts, material: 'stone', surface: 'rock', lieDrop: 10 };
}

function templePyramid(): GiantModel {
  const parts: GiantPart[] = [];
  const C = [0x8f8f72, 0x7d8466, 0x8a8a6c, 0x76805e, 0x8f8f72];
  for (let i = 0; i < 5; i++) {
    const s = 200 - i * 35;
    parts.push(box([0, 12 + i * 24, 0], [s, 26, s], C[i], { jitter: 0.02 }));
  }
  parts.push(box([0, 132, 0], [34, 22, 34], 0x6f7a5a));
  parts.push(box([0, 132, 17.3], [12, 14, 1], 0xff8a30, { glow: 1, col: false }));
  parts.push(tube([0, -2, 112], [0, 122, 22], 11, 11, 0x9a9a7e, { seg: 4, col: false }));
  parts.push(blob([60, 40, 85], [22, 14, 18], 0x3f6a32, { minor: true, jitter: 0.3 }));
  parts.push(blob([-70, 70, -50], [26, 16, 22], 0x4f7a3a, { minor: true, jitter: 0.3 }));
  return { height: 143, radius: 100, parts, glowAt: [0, 136, 18], glowColor: 0xff8a30, glowSize: 30, material: 'stone', surface: 'rock', lieDrop: 10 };
}

function skull(): GiantModel {
  const parts: GiantPart[] = [];
  const bone = 0xe8dcc0;
  const dark = 0x241a12;
  parts.push(blob([0, 100, 0], [78, 70, 86], bone, { jitter: 0.08 }));
  parts.push(blob([0, 48, 42], [56, 36, 44], 0xdccfb0, { jitter: 0.08 }));
  parts.push(blob([30, 92, 64], [19, 17, 14], dark, { col: false, seg: 0 }));
  parts.push(blob([-30, 92, 64], [19, 17, 14], dark, { col: false, seg: 0 }));
  parts.push(blob([0, 64, 82], [8, 12, 6], dark, { col: false, seg: 0 }));
  for (let k = -3; k <= 3; k++) parts.push(box([k * 9, 36, 80 - Math.abs(k) * 2], [6.5, 12, 6], 0xf2ead4, { minor: true, col: false }));
  parts.push(blob([30, 92, 70], [5, 5, 3], 0xff4020, { glow: 1, col: false, seg: 0 }));
  parts.push(blob([-30, 92, 70], [5, 5, 3], 0xff4020, { glow: 1, col: false, seg: 0 }));
  return { height: 170, radius: 80, parts, glowAt: [0, 92, 72], glowColor: 0xff4020, glowSize: 40, material: 'bone', surface: 'rock', lieDrop: 10 };
}

function neonPyramid(): GiantModel {
  const parts: GiantPart[] = [];
  const R = 150;
  const H = 190;
  parts.push(cone([0, -4, 0], [0, H, 0], R, 0x14122a, { seg: 4 }));
  const corners: V3[] = [[0, 0, R], [R, 0, 0], [0, 0, -R], [-R, 0, 0]];
  for (let k = 0; k < 4; k++) {
    const c = corners[k];
    parts.push(tube([c[0] * 1.004, 0, c[2] * 1.004], [0, H + 1, 0], 1.6, 1.2, k % 2 ? 0x4ff0ff : 0xff4fd8, { seg: 3, glow: 1, col: false }));
    const n = corners[(k + 1) % 4];
    parts.push(tube([c[0] * 1.01, 1, c[2] * 1.01], [n[0] * 1.01, 1, n[2] * 1.01], 1.8, 1.8, 0x4ff0ff, { seg: 3, glow: 1, col: false }));
  }
  parts.push(blob([0, H + 8, 0], [9, 9, 9], 0xfff0ff, { glow: 1, col: false }));
  parts.push(torus([0, H * 0.55, 0], 62, 1.6, 0xff4fd8, { seg: 16, glow: 1, col: false, minor: true }));
  return { height: H + 16, radius: 110, parts, glowAt: [0, H + 8, 0], glowColor: 0xff4fd8, glowSize: 90, material: 'neon', surface: 'concrete', lieDrop: 10 };
}

function crystalSpire(col: Hex, tip: Hex): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(cone([0, -8, 0], [10, 230, 6], 30, col, { seg: 6, glow: 0.35, crystal: true }));
  parts.push(cone([26, -8, 12], [60, 150, 24], 18, tip, { seg: 6, glow: 0.35, crystal: true }));
  parts.push(cone([-22, -8, -14], [-54, 126, -34], 16, col, { seg: 6, glow: 0.35, crystal: true }));
  parts.push(cone([6, -8, -26], [12, 96, -60], 12, tip, { seg: 5, glow: 0.35, minor: true, crystal: true }));
  parts.push(blob([0, -4, 0], [44, 14, 40], 0x6a6a80, { jitter: 0.3, minor: true }));
  return { height: 230, radius: 30, parts, glowAt: [10, 228, 6], glowColor: tip, glowSize: 50, material: 'crystal', surface: 'glass', lieDrop: 12 };
}

function lollipop(): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(tube([0, -3, 0], [0, 122, 0], 4.5, 4.5, 0xfff4e0, { seg: 8 }));
  parts.push(blob([0, 146, 0], [42, 42, 11], 0xff7ab8, { seg: 1 }));
  parts.push(torus([0, 146, 0], 30, 3, 0xfff4e0, { seg: 16, col: false }));
  parts.push(blob([0, 146, 11.5], [12, 12, 2], 0xffe39a, { glow: 0.6, col: false }));
  parts.push(blob([0, 146, -11.5], [12, 12, 2], 0x9ee0c8, { glow: 0.6, col: false }));
  return { height: 188, radius: 5, parts, glowAt: [0, 146, 0], glowColor: 0xff7ab8, glowSize: 50, material: 'soft', surface: 'concrete', lieDrop: 6, column: { y: [-3, 10, 18, 60, 104, 188], half: [[5, 5], [5, 5], [5, 5], [5, 5], [11, 11]] } };
}

function clockTower(): GiantModel {
  const parts: GiantPart[] = [];
  const brass = 0xb08d57;
  parts.push(box([0, 62, 0], [30, 132, 30], 0x7a5a3a));
  for (const y of [30, 70]) parts.push(box([0, y, 0], [32, 3, 32], brass, { minor: true }));
  parts.push(box([0, 112, 0], [34, 34, 34], 0x5a4632));
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2;
    parts.push(blob([Math.sin(a) * 17.4, 112, Math.cos(a) * 17.4], k % 2 ? [1, 12, 12] : [12, 12, 1], 0xfff0c8, { glow: 0.9, col: false }));
  }
  parts.push(cone([0, 128, 0], [0, 168, 0], 25, brass, { seg: 4 }));
  parts.push(tube([0, 168, 0], [0, 182, 0], 1, 0.4, brass, { seg: 4, col: false }));
  return { height: 182, radius: 16, parts, glowAt: [0, 112, 18], glowColor: 0xfff0c8, glowSize: 30, material: 'stone', surface: 'rock', lieDrop: 12, column: { y: [-3, 8, 16, 62, 128, 182], half: [[15, 15], [15, 15], [15, 15], [15, 15], [17, 17]] } };
}

function voxelTower(): GiantModel {
  const parts: GiantPart[] = [];
  const cols = [0x7a5a3a, 0x8a6a46, 0x9a9a9a, 0x7a7a7a, 0x8a8a8a, 0x5aa04a];
  let y = 0;
  for (let k = 0; k < 6; k++) {
    const s = 44 - k * 4;
    const h = 26;
    parts.push(box([((k * 7) % 3) * 4 - 4, y + h / 2 - 2, ((k * 5) % 3) * 4 - 4], [s, h, s], cols[k]));
    y += h;
  }
  parts.push(box([0, y + 8, 0], [14, 16, 14], 0xffe39a, { glow: 0.6 }));
  return { height: y + 16, radius: 22, parts, glowAt: [0, y + 8, 0], glowColor: 0xffe39a, glowSize: 30, material: 'stone', surface: 'rock', lieDrop: 10 };
}

function invertedPyramid(): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(tube([0, -3, 0], [0, 70, 0], 6, 6, 0x4a4a5a, { seg: 8 }));
  parts.push(cone([0, 170, 0], [0, 56, 0], 80, 0xb8a6e8, { seg: 4 }));
  parts.push(torus([0, 170, 0], 57, 1.8, 0xfff4e0, { seg: 4, glow: 0.8, col: false }));
  parts.push(blob([0, 178, 0], [6, 6, 6], 0xfff4e0, { glow: 1, col: false }));
  return { height: 184, radius: 7, parts, glowAt: [0, 178, 0], glowColor: 0xb8a6e8, glowSize: 40, material: 'stone', surface: 'rock', lieDrop: 6, column: { y: [-3, 10, 18, 40, 64, 184], half: [[6, 6], [6, 6], [6, 6], [6, 6], [20, 20]] } };
}

function statue(): GiantModel {
  const parts: GiantPart[] = [];
  const v = 0x6fa88f;
  const w = 0x5f9880;
  parts.push(box([0, 8, 0], [44, 18, 44], 0xa8a090));
  parts.push(tube([-9, 16, 0], [-8, 66, 2], 8, 7, w, { seg: 7 }));
  parts.push(tube([9, 16, 0], [8, 66, -2], 8, 7, w, { seg: 7 }));
  parts.push(tube([0, 62, 0], [0, 104, 0], 17, 15, v, { seg: 8 }));
  parts.push(blob([0, 116, 2], [9, 11, 9], v, { seg: 1 }));
  parts.push(tube([15, 100, 0], [24, 140, 2], 5, 4, v, { seg: 6 }));
  parts.push(tube([-15, 100, 0], [-20, 66, 8], 5, 4, w, { seg: 6 }));
  parts.push(cone([24, 140, 2], [26, 152, 2], 6, 0xd8b45a, { seg: 6 }));
  parts.push(blob([26, 157, 2], [4, 6, 4], 0xffb347, { glow: 1, col: false, seg: 0 }));
  return { height: 160, radius: 18, parts, glowAt: [26, 157, 2], glowColor: 0xffb347, glowSize: 30, material: 'stone', surface: 'rock', lieDrop: 8, column: { y: [-3, 16, 24, 62, 104, 160], half: [[18, 18], [12, 9], [12, 9], [16, 16], [12, 12]] } };
}

function spire(H: number, a: Hex, b: Hex, glow: number): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(tube([0, -12, 0], [6, 0.45 * H, 3], 28, 19, a, { seg: 9, jitter: 0.3, glow }));
  parts.push(tube([6, 0.43 * H, 3], [-4, 0.8 * H, -2], 19, 12, b, { seg: 8, jitter: 0.3, glow }));
  parts.push(cone([-4, 0.78 * H, -2], [1, H, 1], 12, a, { seg: 7, jitter: 0.2, glow }));
  parts.push(blob([20, -4, 18], [22, 14, 20], b, { jitter: 0.3, minor: true }));
  return { height: H, radius: 26, parts, material: 'stone', surface: 'rock', lieDrop: 10 };
}

function stele(): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(box([0, 66, 0], [42, 140, 13], 0x3a3a44));
  parts.push(box([0, 139, 0], [48, 8, 16], 0x2a2a32));
  for (const y of [30, 52, 74, 96, 118]) parts.push(box([0, y, 6.7], [30, 2.4, 0.6], 0x6af0ff, { glow: 1, col: false }));
  parts.push(box([0, 4, 0], [56, 10, 26], 0x5a5a60, { minor: true }));
  return { height: 143, radius: 22, parts, glowAt: [0, 140, 0], glowColor: 0x6af0ff, glowSize: 30, material: 'stone', surface: 'rock', lieDrop: 6, column: { y: [-3, 10, 18, 60, 102, 143], half: [[21, 6.5], [21, 6.5], [21, 6.5], [21, 6.5], [21, 6.5]] } };
}

function seaStack(): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(tube([0, -60, 0], [8, 60, 4], 38, 26, 0x7a7068, { seg: 9, jitter: 0.35 }));
  parts.push(tube([8, 58, 4], [-2, 124, -3], 26, 15, 0x8a8076, { seg: 8, jitter: 0.35 }));
  parts.push(blob([-2, 126, -3], [17, 6, 15], 0x5f8a4a, { jitter: 0.3 }));
  parts.push(tube([46, -40, 20], [52, 40, 26], 15, 9, 0x7a7068, { seg: 7, jitter: 0.3, minor: true }));
  parts.push(blob([0, 0, 0], [50, 6, 46], 0xe8e8e4, { minor: true, col: false }));
  return { height: 132, radius: 32, parts, material: 'stone', surface: 'rock', lieDrop: 10 };
}

function buoyTower(): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(tube([0, -10, 0], [0, 5, 0], 18, 18, RED, { seg: 12 }));
  parts.push(torus([0, 5, 0], 18, 1.4, 0xffe39a, { seg: 12 }));
  for (let k = 0; k < 3; k++) {
    const a = (k * 2 * Math.PI) / 3;
    parts.push(tube([Math.sin(a) * 14, 4, Math.cos(a) * 14], [Math.sin(a) * 3, 112, Math.cos(a) * 3], 1.6, 1.2, k ? 0xffe39a : 0x2a2a2a, { seg: 5 }));
  }
  for (const y of [30, 60, 88]) parts.push(torus([0, y, 0], 14 - (y / 112) * 11, 0.7, 0x2a2a2a, { seg: 9, minor: true, col: false }));
  parts.push(tube([0, 110, 0], [0, 122, 0], 4, 4, 0xfff4c0, { seg: 8, glow: 1 }));
  parts.push(box([0, 130, 0], [16, 3, 3], 0xffe39a, { col: false }));
  parts.push(box([0, 130, 0], [3, 3, 16], 0xffe39a, { col: false }));
  return { height: 132, radius: 18, parts, glowAt: [0, 116, 0], glowColor: 0xffe39a, glowSize: 34, material: 'concrete', surface: 'concrete', lieDrop: 4, column: { y: [-10, 6, 14, 50, 86, 132], half: [[16, 16], [12, 12], [10, 10], [7, 7], [5, 5]] } };
}

/** Every landmark model by key (registered with W04 at import). */
/**
 * W05-b · far proxies of B14-b / B06 structures (the real ones are built near the player by their modules): the
 * Lavender Arch (feet along local ±X at span 220, apex 150), the Pillar Garden (a ring of lavender pillars, R 170) and
 * a jungle rope bridge (gates at ±80, a sagging deck).
 */
function violetArch(): GiantModel {
  const parts: GiantPart[] = [];
  const BANDS = [0xb8a6d4, 0xa08cc4, 0xc4b4dc, 0x9a88b8];
  const S = 110;
  const pt = (k: number): [V3, number, number] => {
    const th = Math.PI * (1 - k / 8);
    const e = Math.pow(Math.max(0, Math.sin(th)), 0.85);
    const t = (0.16 + (0.075 - 0.16) * e) * S;
    const d = (0.17 + (0.09 - 0.17) * e) * S;
    return [[S * Math.cos(th), 150 * e, 0], (t + d) * 0.5, e];
  };
  for (let k = 0; k < 8; k++) {
    const [a, ra] = pt(k);
    const [b, rb] = pt(k + 1);
    parts.push(tube(a, b, ra, rb, BANDS[k % 4], { seg: 7, jitter: 0.12 }));
  }
  parts.push(tube([-S, -12, 0], [-S, 2, 0], 19, 18, 0x9a88b8, { seg: 7, jitter: 0.15 }));
  parts.push(tube([S, -12, 0], [S, 2, 0], 19, 18, 0x9a88b8, { seg: 7, jitter: 0.15 }));
  parts.push(blob([0, 138, 0], [5, 7, 5], 0xffd47a, { glow: 1, col: false, seg: 0 }));
  parts.push(tube([-30, 140, 0], [-34, 96, 0], 0.8, 0.3, 0xd8b8ff, { glow: 0.9, seg: 3, minor: true, col: false }));
  parts.push(tube([26, 141, 0], [29, 104, 0], 0.8, 0.3, 0xd8b8ff, { glow: 0.9, seg: 3, minor: true, col: false }));
  return { height: 158, radius: 120, parts, glowAt: [0, 138, 0], glowColor: 0xffd47a, glowSize: 24, material: 'stone', surface: 'rock', lieDrop: 8 };
}

function violetGarden(): GiantModel {
  const parts: GiantPart[] = [];
  const STONE = [0xb8a6d4, 0xa08cc4, 0xc4b4dc];
  const n = 11;
  for (let i = 0; i < n; i++) {
    const a = i * 2.399963 + 0.4;
    const r = 30 + 130 * ((i * 0.618034) % 1);
    const h = 28 + 57 * ((i * 0.7548777 + 0.3) % 1);
    const x = Math.sin(a) * r;
    const z = Math.cos(a) * r;
    const lean = 0.08 * (((i * 0.381966) % 1) - 0.5);
    const tx = x + Math.sin(a) * h * lean;
    const tz = z + Math.cos(a) * h * lean;
    const pr = 6 + 3 * ((i * 0.31) % 1);
    parts.push(tube([x, -4, z], [tx, h, tz], pr, pr * 0.78, STONE[i % 3], { seg: 6, jitter: 0.1 }));
    if (i % 3 === 0) parts.push(cone([tx, h - 2, tz], [tx, h + 14, tz], pr * 0.7, 0x7fe6ff, { glow: 0.7, seg: 5, col: false }));
    else if (i % 3 === 1) parts.push(blob([tx, h + 3, tz], [pr * 1.8, pr * 0.9, pr * 1.8], 0x8e5fc4, { glow: 0.35, jitter: 0.3, col: false }));
  }
  return { height: 100, radius: 170, parts, material: 'stone', surface: 'rock', lieDrop: 6 };
}

function ropeBridge(): GiantModel {
  const parts: GiantPart[] = [];
  const W = 0x7a5a38;
  const half = 80;
  const sag = 9;
  for (const sx of [-1, 1]) for (const sz of [-1.8, 1.8]) parts.push(tube([sx * (half + 2), -3, sz], [sx * (half + 2), 10, sz], 0.7, 0.5, 0x5f4a30, { seg: 4 }));
  for (let k = 0; k < 8; k++) {
    const x0 = -half + (2 * half * k) / 8;
    const x1 = -half + (2 * half * (k + 1)) / 8;
    const y0 = 1 - sag * (1 - (x0 / half) ** 2);
    const y1 = 1 - sag * (1 - (x1 / half) ** 2);
    parts.push(tube([x0, y0, 0], [x1, y1, 0], 1.6, 1.6, k % 2 ? W : 0x8a6a44, { seg: 4, col: false }));
    for (const sz of [-1.8, 1.8]) parts.push(tube([x0, y0 + 1.3, sz], [x1, y1 + 1.3, sz], 0.25, 0.25, 0xc8b48a, { seg: 3, minor: true, col: false }));
  }
  parts.push(blob([-half - 2, 11, 0], [1.2, 1.2, 1.2], 0xffb347, { glow: 1, col: false, seg: 0 }));
  return { height: 14, radius: 84, parts, glowAt: [-half - 2, 11, 0], glowColor: 0xffb347, glowSize: 10, material: 'wood', surface: 'wood', lieDrop: 1 };
}

/** B05 · "Ear of the Plain": a 110 m radio telescope dish on a concrete pedestal and yoke, looking at the zenith; feed
 *  legs to the receiver cabin at the focus, a red aviation light on top. Topples (fell) when its HP is gone. */
function radioDish(): GiantModel {
  const parts: GiantPart[] = [];
  parts.push(box([0, 4, 0], [40, 14, 40], CONCRETE));
  parts.push(tube([0, 10, 0], [0, 70, 0], 9.5, 7.5, WHITE, { seg: 10 }));
  parts.push(box([0, 74, 0], [30, 9, 16], 0xdedad2));
  for (const x of [-13, 13]) parts.push(box([x, 80, 0], [4, 12, 10], 0xcfcac0, { minor: true }));
  // the bowl (open paraboloid with a thin back face), its back truss ring
  parts.push(lathe([0, 80, 0], [5, 0, 18, 2.6, 30, 7, 42, 13.8, 54, 22.8, 55.2, 24.2, 46, 18, 33, 10.5, 20, 5.4, 6, 2], WHITE, { seg: 20 }));
  parts.push(torus([0, 92, 0], 40, 1.4, 0xb8b4ac, { seg: 16, minor: true }));
  // feed legs to the receiver cabin at the focus (y ≈ 80 + 31)
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + Math.PI / 4;
    parts.push(tube([Math.sin(a) * 47, 97, Math.cos(a) * 47], [0, 110, 0], 0.9, 0.7, 0xd8d4cc, { seg: 4, col: false }));
  }
  parts.push(box([0, 112, 0], [6, 6, 6], 0xeeeae2));
  parts.push(tube([0, 115, 0], [0, 119, 0], 0.4, 0.3, STEEL, { seg: 4, col: false, minor: true }));
  parts.push(blob([0, 120, 0], [1.4, 1.4, 1.4], 0xff3020, { glow: 1, col: false, seg: 0 }));
  return { height: 120, radius: 20, parts, glowAt: [0, 120, 0], glowColor: 0xff3020, glowSize: 22, material: 'concrete', surface: 'concrete', lieDrop: 8, column: { y: [-3, 10, 18, 70, 120], half: [[18, 18], [9, 9], [8, 8], [12, 12]] } };
}

/** B05 · Balanced Rock: a 600 m eroded stone needle, banded red / cream / rust, a dark 140 m boulder balanced on its
 *  pinched neck. Topples (fell): a 600 m rock coming down across the desert. */
function balancedRock(): GiantModel {
  const parts: GiantPart[] = [];
  const A = 0xb5532f;
  const B = 0xe8b98a;
  const C = 0x9c4423;
  parts.push(blob([0, 0, 0], [150, 60, 130], 0xc8693c, { jitter: 0.3 }));
  parts.push(tube([0, -20, 0], [6, 150, 4], 96, 78, A, { seg: 9, jitter: 0.25 }));
  parts.push(tube([6, 148, 4], [10, 270, 2], 78, 62, B, { seg: 9, jitter: 0.25 }));
  parts.push(tube([10, 268, 2], [6, 380, -2], 62, 44, C, { seg: 9, jitter: 0.25 }));
  parts.push(tube([6, 378, -2], [0, 470, 0], 44, 26, A, { seg: 8, jitter: 0.2 }));
  parts.push(blob([14, 530, 6], [92, 68, 80], 0x5a3324, { jitter: 0.3 }));
  parts.push(blob([-30, 572, -10], [50, 30, 44], 0x6e3424, { jitter: 0.3, minor: true }));
  return { height: 600, radius: 90, parts, material: 'stone', surface: 'rock', lieDrop: 30, column: { y: [-20, 60, 110, 270, 470, 600], half: [[80, 80], [76, 76], [66, 66], [44, 44], [60, 60]] } };
}

/** B07 · The Great Baobab: a 48 m bottle tree. A swollen 26 m-wide trunk, stubby limbs like roots held up to the sky,
 *  a sparse flat crown and pale pods hanging under it. Fells (D03): a whole trunk the size of a house rolls on the plain. */
function greatBaobab(): GiantModel {
  const parts: GiantPart[] = [];
  const BARK = 0xa08a74;
  const BARK2 = 0x8c7662;
  const LEAF = 0x6f8f3e;
  const LEAF2 = 0x86a048;
  // root flare + the bottle (lathe: r, y pairs), ridged by a few vertical folds
  parts.push(blob([0, 0, 0], [17, 5, 16], BARK2, { jitter: 0.2 }));
  parts.push(lathe([0, -2, 0], [0, 34, 6, 34, 7.5, 30, 10, 25, 12, 19, 13, 12, 13, 5, 12, 0, 0, 0], BARK, { seg: 12 }));
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2 + 0.4;
    parts.push(tube([Math.sin(a) * 11.5, 1, Math.cos(a) * 11.5], [Math.sin(a) * 6.5, 30, Math.cos(a) * 6.5], 2.4, 1.2, BARK2, { seg: 4, minor: true, col: false }));
  }
  // the limbs: eight stubby branches fanning up and out, each forking once, crown pads at the tips
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2 + (k % 2) * 0.2;
    const L = 14 + (k % 3) * 4;
    const bx = Math.sin(a) * L, bz = Math.cos(a) * L;
    const by = 39 + (k % 2) * 3;
    parts.push(tube([Math.sin(a) * 3, 32, Math.cos(a) * 3], [bx, by, bz], 2.6, 1.3, BARK, { seg: 5 }));
    const a2 = a + 0.45;
    const tx = bx + Math.sin(a2) * 6, tz = bz + Math.cos(a2) * 6;
    parts.push(tube([bx, by, bz], [tx, by + 3.5, tz], 1.2, 0.6, BARK, { seg: 4, minor: true, col: false }));
    parts.push(blob([bx, by + 2.5, bz], [8, 3.2, 8], k % 2 ? LEAF : LEAF2, { jitter: 0.4, col: false }));
    parts.push(blob([tx, by + 4.5, tz], [5.5, 2.4, 5.5], k % 3 ? LEAF2 : LEAF, { jitter: 0.4, col: false, minor: true }));
    // pale velvet pods hanging under the limb
    parts.push(blob([bx * 0.75, by - 3.5, bz * 0.75], [0.9, 1.6, 0.9], 0xd8ccb0, { col: false, minor: true, seg: 0 }));
  }
  parts.push(blob([0, 38, 0], [10, 3.5, 10], LEAF, { jitter: 0.4, col: false }));
  return { height: 48, radius: 13, parts, material: 'wood', surface: 'wood', lieDrop: 10, column: { y: [-2, 5, 8, 24, 48], half: [[12, 12], [12, 12], [10, 10], [8, 8]] } };
}

/** B07 · Termite Cathedral: a 130 m red-earth chimney (fluted, leaning, vented) rising out of a mound 140 m across,
 *  ringed by lesser spires and buttress ridges. Shatters into a red dust storm of rubble. */
function termiteCathedral(): GiantModel {
  const parts: GiantPart[] = [];
  const R1 = 0xb0703f;
  const R2 = 0x9a5a32;
  const R3 = 0xc4824a;
  const VENT = 0x4a2a1a;
  parts.push(blob([0, 0, 0], [70, 24, 62], R2, { jitter: 0.3 }));
  parts.push(blob([18, 14, -10], [42, 22, 38], R1, { jitter: 0.3 }));
  // the main chimney, bending as it climbs
  parts.push(tube([0, -4, 0], [4, 48, 2], 28, 20, R1, { seg: 9, jitter: 0.28 }));
  parts.push(tube([4, 46, 2], [9, 92, 6], 20, 11, R3, { seg: 8, jitter: 0.28 }));
  parts.push(tube([9, 90, 6], [13, 130, 9], 11, 1.5, R1, { seg: 7, jitter: 0.22 }));
  // lesser spires (a ring of chimneys), each in two pieces
  const SP: [number, number, number, number][] = [
    [-38, 14, 82, 13],
    [30, -30, 66, 11],
    [-12, -42, 54, 10],
    [36, 30, 46, 9],
    [-30, 36, 40, 8],
  ];
  for (const [x, z, h, r] of SP) {
    parts.push(tube([x, -2, z], [x * 1.04, h * 0.55, z * 1.04], r, r * 0.7, R2, { seg: 7, jitter: 0.3 }));
    parts.push(tube([x * 1.04, h * 0.53, z * 1.04], [x * 1.1, h, z * 1.1], r * 0.7, 1, R3, { seg: 6, jitter: 0.25 }));
  }
  // buttress ridges running up the main chimney
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + 0.7;
    parts.push(tube([Math.sin(a) * 40, 0, Math.cos(a) * 36], [Math.sin(a) * 14 + 5, 70, Math.cos(a) * 12 + 4], 7, 3, R2, { seg: 5, jitter: 0.3, minor: true }));
  }
  // vents: dark mouths up the chimney
  for (const [y, a] of [[30, 0.3], [58, 2.4], [84, 4.4], [104, 1.2]] as [number, number][]) {
    const r = y < 50 ? 22 : y < 90 ? 15 : 9;
    parts.push(blob([Math.sin(a) * r + y * 0.08, y, Math.cos(a) * r + y * 0.05], [3.2, 4.5, 3.2], VENT, { col: false, minor: true, seg: 0 }));
  }
  return { height: 130, radius: 30, parts, material: 'stone', surface: 'rock', lieDrop: 12 };
}

/** B10 · Grandfather: a 130 m bald cypress standing in the swamp. A fluted, flaring foot 40 m across ringed by knees,
 *  a straight tapering trunk, level limbs carrying a flat, layered crown of feathery pads, and 20 m curtains of grey
 *  moss hanging from them. Fells (D03): the whole tree crashes into the bayou. */
function grandCypress(): GiantModel {
  const parts: GiantPart[] = [];
  const BARK = 0x7a6a56;
  const BARK2 = 0x5e5142;
  const KNEE = 0x6a5a44;
  const LEAF = 0x4f6a3a;
  const LEAF2 = 0x3d5530;
  const LEAF3 = 0x6a7f44;
  const MOSS = 0x9aa88a;
  parts.push(lathe([0, -3, 0], [0, 30, 6, 30, 7, 22, 9.5, 13, 13, 6.5, 18, 2, 21, 0, 0, 0], KNEE, { seg: 11, jitter: 0.18 }));
  parts.push(tube([0, 26, 0], [0, 118, 0], 6, 2.1, BARK, { seg: 8 }));
  // knees around the foot
  for (let k = 0; k < 9; k++) {
    const a = (k / 9) * Math.PI * 2 + 0.3;
    const r = 24 + (k % 3) * 4;
    parts.push(cone([Math.sin(a) * r, -1, Math.cos(a) * r], [Math.sin(a) * r, 2.5 + (k % 4), Math.cos(a) * r], 1.4, KNEE, { seg: 4, minor: true, col: false }));
  }
  // level limbs + crown pads in tiers
  const L: [number, number, number, number][] = [
    // angle, height, length, pad size
    [0.2, 84, 26, 16],
    [1.5, 92, 24, 15],
    [2.8, 80, 22, 14],
    [4.1, 96, 25, 16],
    [5.2, 88, 21, 13],
    [3.5, 104, 18, 12],
  ];
  L.forEach(([a, y, len, ps], i) => {
    const ex = Math.sin(a) * len;
    const ez = Math.cos(a) * len;
    parts.push(tube([Math.sin(a) * 2.5, y, Math.cos(a) * 2.5], [ex, y + 5, ez], 1.6, 0.6, BARK2, { seg: 4, col: false }));
    parts.push(blob([ex * 0.85, y + 7, ez * 0.85], [ps, ps * 0.3, ps * 0.92], i % 3 === 0 ? LEAF : i % 3 === 1 ? LEAF2 : LEAF3, { jitter: 0.35, col: false }));
    // the moss curtain under the limb
    parts.push(box([ex * 0.6, y - 8, ez * 0.6], [7, 22, 0.6], MOSS, { yaw: a + Math.PI / 2, col: false, minor: i > 3 }));
  });
  parts.push(blob([0, 122, 0], [24, 7, 22], LEAF, { jitter: 0.35, col: false }));
  parts.push(blob([6, 114, -5], [16, 5, 15], LEAF3, { jitter: 0.35, col: false, minor: true }));
  return { height: 130, radius: 21, parts, material: 'wood', surface: 'wood', lieDrop: 6, column: { y: [-3, 8, 26, 70, 118, 130], half: [[16, 16], [9, 9], [6, 6], [4, 4], [22, 22]] } };
}

/** B10-b · The swamp's rusted water tower: the same 126 m frame gone orange-brown, leaning 3° toward the bayou (its
 *  legs sank into the mud on one side), rust streaks down a faded tank, a peeling name band, a dangling broken ladder,
 *  one leg patched with timber. The aviation light still flashes. Fells (D03) into the swamp. */
function rustyWaterTower(): GiantModel {
  const parts: GiantPart[] = [];
  const RUST = 0x8a4a2e;
  const RUST2 = 0x6e3a24;
  const TANK = 0xa8683e;
  const STREAK = 0x5a2e1c;
  const lean = 0.055; // x offset per metre of height
  const L = (y: number) => y * lean;
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + Math.PI / 4;
    parts.push(tube([Math.sin(a) * 15, -4, Math.cos(a) * 15], [Math.sin(a) * 9 + L(84), 84, Math.cos(a) * 9], 1.8, 1.5, k === 1 ? 0x6a5a44 : RUST, { seg: 5 }));
    for (const y of [24, 52]) {
      const b = a + Math.PI / 2;
      const r = 15 - (y / 84) * 6;
      parts.push(tube([Math.sin(a) * r + L(y), y, Math.cos(a) * r], [Math.sin(b) * r + L(y + 18), y + 18, Math.cos(b) * r], 0.5, 0.5, RUST2, { seg: 3, minor: true, col: false }));
    }
  }
  parts.push(tube([0, -4, 0], [L(84), 84, 0], 3, 3, RUST, { seg: 6 }));
  parts.push(lathe([L(80), 80, 0], [0, 40, 6, 39, 18, 34, 24, 24, 24, 12, 18, 4, 6, 0, 0, 0], TANK, { seg: 14 }));
  // rust streaks running down the tank (thin dark slabs on its skin)
  for (let k = 0; k < 9; k++) {
    const a = (k / 9) * Math.PI * 2 + 0.4;
    const h = 7 + (k % 3) * 4;
    parts.push(box([Math.sin(a) * 24.2 + L(94), 98 - h / 2, Math.cos(a) * 24.2], [2.2 + (k % 2), h, 0.5], STREAK, { yaw: a, col: false, minor: k > 4 }));
  }
  // the faded name band, peeling
  parts.push(torus([L(104), 104, 0], 24.3, 1.2, 0xc8b89a, { seg: 16, minor: true }));
  parts.push(box([L(104) + 8, 101.5, 23.6], [14, 5, 1.2], 0xd8ccb0, { yaw: 0.33, col: false }));
  // a broken ladder hanging off one side, the gallery rail sagging
  parts.push(tube([L(60) + 10.5, 60, 0], [L(80) + 24, 82, 0], 0.4, 0.4, RUST2, { seg: 3, col: false }));
  parts.push(tube([L(60) + 10.5, 60, 0], [L(30) + 17, 36, 4], 0.4, 0.4, RUST2, { seg: 3, col: false, minor: true }));
  parts.push(torus([L(82), 82, 0], 25.5, 0.5, RUST2, { seg: 14, minor: true }));
  parts.push(cone([L(119), 119, 0], [L(126), 126, 0], 3, RUST, { seg: 6, col: false }));
  parts.push(blob([L(126.5), 126.5, 0], [1.2, 1.2, 1.2], 0xff3020, { glow: 1, col: false, seg: 0 }));
  return {
    height: 126,
    radius: 13,
    parts,
    glowAt: [L(126), 126, 0],
    glowColor: 0xff3020,
    glowSize: 18,
    material: 'concrete',
    surface: 'concrete',
    lieDrop: 10,
    column: { y: [-4, 6, 12, 50, 82, 126], half: [[12, 12], [12, 12], [11, 11], [10, 10], [14, 14]] },
  };
}

/** B10-b · far silhouette of a sunken riverboat (the live one: src/features/biome-swamp/boat.ts, same frame: origin
 *  3.4 m under the water, bow +Z). No colliders, hidden within `proxyHide`. */
function swampRiverboat(): GiantModel {
  const WHITE = 0xd8d2c4;
  const HULL = 0x5e3428;
  const parts: GiantPart[] = [
    box([0, 2, -3], [14, 4, 50], HULL),
    box([0, 2, 21], [9.9, 3.96, 9.9], HULL, { yaw: Math.PI / 4 }),
    box([0, 5.95, -4], [11, 3.2, 34], WHITE),
    box([0, 7.65, -3], [13.6, 0.3, 42], 0xb8b2a6),
    box([0, 9.15, -6], [9.5, 2.8, 26], WHITE),
    box([0, 11.95, -4], [7, 2.4, 12], WHITE),
    box([0, 14.2, 4], [4, 2.4, 4], WHITE),
    tube([-2.4, 12, 8], [-2.4, 21, 8], 0.9, 0.9, 0x2a2624, { seg: 6 }),
    tube([2.4, 12, 8], [2.4, 21, 8], 0.9, 0.9, 0x2a2624, { seg: 6 }),
    torus([0, 4.5, -32], 5.2, 0.6, 0xa84a3a, { seg: 12 }),
    box([0, 4.5, -32], [10, 1, 1], 0xa84a3a, { minor: true }),
    box([0, 4.5, -32], [1, 10, 1], 0xa84a3a, { minor: true }),
    blob([0, 14, 4], [0.8, 0.8, 0.8], 0xffc870, { glow: 1, col: false, seg: 0 }),
  ];
  return { height: 22, radius: 30, parts, glowAt: [0, 14, 4], glowColor: 0xffc870, glowSize: 10, material: 'wood', surface: 'wood', lieDrop: 2 };
}

/** B10-b · far silhouette of a bayou lift bridge (live: src/features/biome-swamp/liftbridge.ts): two steel towers
 *  84 m apart at scale 1, the truss span raised between them, counterweights down, low approaches on the banks. Span
 *  axis = +X. Scale = (gap + 8) / 80. */
function liftBridge(): GiantModel {
  const STEEL = 0x6e7a72;
  const RUSTY = 0x7a5a48;
  const parts: GiantPart[] = [];
  for (const sx of [-1, 1]) {
    const x = sx * 44;
    for (const z of [-5.5, 5.5]) parts.push(tube([x, -1, z], [x, 50, z], 1.1, 0.9, STEEL, { seg: 4 }));
    for (const y of [10, 24, 38]) {
      parts.push(tube([x, y, -5.5], [x, y + 12, 5.5], 0.35, 0.35, RUSTY, { seg: 3, minor: true, col: false }));
      parts.push(tube([x, y, 5.5], [x, y + 12, -5.5], 0.35, 0.35, RUSTY, { seg: 3, minor: true, col: false }));
    }
    parts.push(box([x, 52, 0], [7, 5, 14], 0x8a8478));
    parts.push(tube([x, 55, -6], [x, 55, 6], 2.2, 2.2, 0x3a3a3a, { seg: 8, minor: true, col: false }));
    parts.push(box([x, 7, 0], [4, 6, 8], 0x5a5a58));
    parts.push(box([x + sx * 22, 1.6, 0], [38, 1, 8.5], 0x9a948a));
    parts.push(blob([x, 55.5, 0], [0.9, 0.9, 0.9], 0xff3020, { glow: 1, col: false, seg: 0 }));
  }
  parts.push(box([0, 37, 0], [84, 1.2, 9], 0x9a948a));
  for (const z of [-4.6, 4.6]) {
    parts.push(box([0, 42, z], [80, 0.6, 0.5], STEEL));
    for (let k = -4; k <= 4; k++) parts.push(tube([k * 9.5, 37.5, z], [k * 9.5 + 4.75, 42, z], 0.25, 0.25, STEEL, { seg: 3, minor: true, col: false }));
  }
  return { height: 58, radius: 64, parts, glowAt: [44, 55.5, 0], glowColor: 0xff3020, glowSize: 8, material: 'concrete', surface: 'concrete', lieDrop: 2 };
}

export const LANDMARK_MODELS: Record<string, GiantModel> = {
  'lm.violetArch': violetArch(),
  'lm.violetGarden': violetGarden(),
  'lm.ropeBridge': ropeBridge(),
  'lm.radioMast': mast(300, RED, WHITE, 0xff3020),
  'lm.stormMast': mast(420, 0x2a2a38, 0x6a6a88, 0x9ad8ff),
  'lm.waterTower': waterTower(),
  'lm.grainElevator': grainElevator(),
  'lm.viaduct': viaduct(),
  'lm.windmill': windmill(),
  'lm.obsTower': obsTower(),
  'lm.coolingTowers': coolingTowers(),
  'lm.lighthouse': lighthouse(),
  'lm.skiJump': skiJump(),
  'lm.rockArch': rockArch(),
  'lm.templePyramid': templePyramid(),
  'lm.skull': skull(),
  'lm.neonPyramid': neonPyramid(),
  'lm.crystalSpire': crystalSpire(0x9ad8ff, 0xd8f4ff),
  'lm.lanternSpire': crystalSpire(0xb8a6e8, 0xff9ad8),
  'lm.lollipop': lollipop(),
  'lm.clockTower': clockTower(),
  'lm.voxelTower': voxelTower(),
  'lm.invertedPyramid': invertedPyramid(),
  'lm.statue': statue(),
  'lm.rockSpire': spire(165, 0x9a8a78, 0xa89884, 0),
  'lm.obsidianSpire': spire(180, 0x1c1820, 0x2a2430, 0.15),
  'lm.stele': stele(),
  'lm.seaStack': seaStack(),
  'lm.buoyTower': buoyTower(),
  'lm.radioDish': radioDish(),
  'lm.balancedRock': balancedRock(),
  // B07 savanna
  'lm.greatBaobab': greatBaobab(),
  'lm.termiteCathedral': termiteCathedral(),
  // B10 swamp
  'lm.grandCypress': grandCypress(),
  'lm.rustyWaterTower': rustyWaterTower(),
  'lm.swampRiverboat': swampRiverboat(),
  'lm.liftBridge': liftBridge(),
  // T2 hook (B12): mushroom forest
  ...B12_LANDMARK_MODELS,
  // B13 crystal fields: The Prism, the Singing Ring, the crystal cathedral
  ...B13_LANDMARK_MODELS,
};

for (const k in LANDMARK_MODELS) registerGiantModel(k, LANDMARK_MODELS[k]);

/**
 * W05-b · the ruin stump of a SHATTERED landmark (far / mid silhouette: the W04 runtime draws it from ~600 m out to the
 * horizon, near the D01 rubble pile shows). Model space: footprint radius 100, height 100 (instances scale x/z by the
 * landmark's footprint and y by its height), soot-dark broken stubs, a leaning slab, rubble and ember blobs that glow
 * at night while the ruin is fresh. Not a giant (never registered): Giants builds its geometry straight into its
 * landmark batches.
 */
export const LM_RUIN: GiantModel = {
  height: 100,
  radius: 100,
  material: 'stone',
  surface: 'rock',
  parts: [
    box([0, 6, 0], [205, 16, 185], 0x6f6a63, { jitter: 0.08 }),
    tube([-48, 0, 30], [-55, 100, 36], 30, 18, 0x5d5852, { seg: 5, jitter: 0.35 }),
    tube([45, 0, -26], [52, 64, -31], 26, 19, 0x67615a, { seg: 5, jitter: 0.35 }),
    tube([12, 0, 62], [4, 44, 76], 20, 15, 0x57524c, { seg: 5, jitter: 0.35 }),
    box([18, 40, -2], [12, 80, 90], 0x625d56, { yaw: 0.5, jitter: 0.12 }),
    blob([22, 18, -12], [58, 30, 48], 0x4c4842, { jitter: 0.35 }),
    blob([-62, 14, -52], [44, 24, 38], 0x58534c, { jitter: 0.35 }),
    blob([70, 12, 50], [40, 20, 34], 0x4a4640, { jitter: 0.35 }),
    blob([-20, 26, 8], [22, 12, 20], 0xff5a1e, { glow: 1, col: false }),
    blob([40, 22, 34], [16, 10, 14], 0xff7a2a, { glow: 1, col: false }),
  ],
};
