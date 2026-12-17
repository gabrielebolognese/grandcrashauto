import * as THREE from 'three';
import { GL, SG } from './geo';
import { BAND_H, GIANT, bandsOf, type TowerDef } from './layout';

/**
 * T5-N04 · The eight tower silhouettes (original designs), each sliced into D03 bands. Tower frame: origin at the
 * base centre on the deck, +Y up, +X = the face toward the boulevard (east towers are turned by π at placement).
 * Every band's geometry is centred on its own box centre (the BatchedMesh instance matrix IS the D03 segment frame).
 */

export interface BandOut {
  geo: THREE.BufferGeometry;
  /** box centre in the tower frame + half extents + an optional extra rotation (dice on their corners) */
  cx: number;
  cy: number;
  cz: number;
  hx: number;
  hy: number;
  hz: number;
  quat: THREE.Quaternion | null;
  /** mass (kg) */
  mass: number;
}

const WHITE = 0xfff4e0;
const CHROME = 0xd9dee4;
const DARK = 0x262833;
const GOLD = 0xffc94a;

/** Loft: walls of a horizontal polygon plan(y) between y0 and y1 (steps of ≤ 4 m), caps where asked. */
function loft(g: SG, plan: (y: number, out: number[][]) => number[][], y0: number, y1: number, hex: (k: number) => number, cls: (k: number) => number, capTop: boolean, capBot: boolean, topHex = WHITE): void {
  const steps = Math.max(1, Math.ceil((y1 - y0) / BAND_H));
  let A: number[][] = plan(y0, []);
  for (let s = 0; s < steps; s++) {
    const ya = y0 + ((y1 - y0) * s) / steps, yb = y0 + ((y1 - y0) * (s + 1)) / steps;
    const B = plan(yb, []);
    const n = A.length;
    for (let k = 0; k < n; k++) {
      const k2 = (k + 1) % n;
      g.quad([A[k][0], ya, A[k][1]], [A[k2][0], ya, A[k2][1]], [B[k2][0], yb, B[k2][1]], [B[k][0], yb, B[k][1]], hex(k), cls(k));
    }
    A = B;
  }
  if (capTop) g.poly(plan(y1, []), y1, topHex, GL.plain, 1);
  if (capBot) g.poly(plan(y0, []), y0, topHex, GL.plain, -1);
}

/** Rectangle plan. Every plan runs in DECREASING atan2(z, x) order: loft walls face out, caps face up. */
function rect(hx: number, hz: number, ox = 0, oz = 0): number[][] {
  return [[ox + hx, oz + hz], [ox + hx, oz - hz], [ox - hx, oz - hz], [ox - hx, oz + hz]];
}

/** Gold / neon trims: thin horizontal band around a rect plan at y. */
function trim(g: SG, hx: number, hz: number, y: number, h: number, hex: number, cls: number, ox = 0, oz = 0): void {
  g.box(ox, y + h / 2, oz, hx + 0.4, h / 2, hz + 0.4, hex, cls, 0, hex, cls, false);
}

// ─────────────────────────────── per-kind band writers ───────────────────────────────
type Writer = (g: SG, t: TowerDef, y0: number, y1: number, top: boolean, phone: boolean) => void;

const crown: Writer = (g, t, y0, y1, top) => {
  const tiers = [
    [0, 120, 32], [120, 180, 26], [180, 225, 20], [225, 255, 14], [255, 280, 8],
  ];
  for (const [a, b, hw] of tiers) {
    const lo = Math.max(a, y0), hi = Math.min(b, y1);
    if (hi <= lo) continue;
    loft(g, () => rect(hw, hw), lo, hi, () => t.glass, () => GL.window, hi === b, false, GOLD);
    // gold corner pilasters
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.box(sx * hw, (lo + hi) / 2, sz * hw, 1.6, (hi - lo) / 2, 1.6, GOLD, GL.gold, 0, GOLD, GL.gold, false);
    if (hi === b) trim(g, hw, hw, b - 1.2, 1.2, GOLD, GL.neon);
  }
  // the tiara: 12 neon spikes round the 255 m setback, a gold orb on top
  if (y0 <= 255 && y1 >= 255) {
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      const r = 12.5, hh = k % 2 ? 14 : 24;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      g.cyl(x, 255, z, 1.3, 0, 255 + hh, 4, GOLD, GL.neon, false);
    }
  }
  if (top) g.sphere(0, 284, 0, 4, 10, GOLD, GL.neon);
};

const sail: Writer = (g, t, y0, y1, top) => {
  const H = t.h;
  const plan = (y: number, out: number[][]): number[][] => {
    const s = 1 - 0.38 * Math.pow(y / H, 1.6);
    const N = 14;
    for (let k = 0; k <= N; k++) {
      const u = -1 + (2 * k) / N;
      out.push([14 - 20 * u * u, u * 46 * s]);
    }
    for (let k = N; k >= 0; k--) {
      const u = -1 + (2 * k) / N;
      const th = 8 + 16 * (1 - u * u);
      out.push([14 - 20 * u * u - th * (0.6 + 0.4 * s), u * 46 * s]);
    }
    return out.reverse();
  };
  loft(g, plan, y0, y1, (k) => (k === 0 || k === 15 ? t.accent : t.glass), (k) => (k < 15 ? GL.window : GL.window), top, false);
  // a white spine down the convex face + neon edge on the blade tips
  for (const u of [-1, 1]) g.box(-6 - 2, (y0 + y1) / 2, u * 46 * (1 - 0.38 * Math.pow(((y0 + y1) / 2) / H, 1.6)), 2, (y1 - y0) / 2, 0.9, t.accent, GL.neon, 0, t.accent, GL.neon, false);
  if (top) g.strut(-2, y1, 0, -2, y1 + 40, 0, 1.4, WHITE, GL.neon);
};

const corkscrew: Writer = (g, t, y0, y1, top) => {
  const H = t.h, N = 16;
  const plan = (y: number, out: number[][]): number[][] => {
    const tw = (y / H) * Math.PI * 1.5;
    const s = 1 - 0.18 * (y / H);
    for (let k = N - 1; k >= 0; k--) {
      const a = (k / N) * Math.PI * 2;
      const r = 26 * s * (0.84 + 0.16 * Math.cos(a * 4));
      out.push([Math.cos(a + tw) * r, Math.sin(a + tw) * r]);
    }
    return out;
  };
  g.polarR = 26;
  loft(g, plan, y0, y1, (k) => (k % 4 === 0 ? t.accent : t.glass), (k) => (k % 4 === 0 ? GL.neon : GL.window), top, false, t.base);
  g.polarR = 0;
  if (top) g.cyl(0, y1, 0, 10, 0, y1 + 30, 8, t.accent, GL.neon, false);
};

const jukebox: Writer = (g, t, y0, y1, top, phone) => {
  const H = t.h - 34; // the arch sits on top
  const lo = y0, hi = Math.min(y1, H);
  if (hi > lo) {
    // body: back + sides chrome-trimmed coral, the front (+X) an equalizer panel
    g.boxMM(-t.hx, lo, -t.hz, t.hx - 2, hi, t.hz, t.base, GL.plain);
    g.boxMM(t.hx - 2, lo, -t.hz + 4, t.hx, hi, t.hz - 4, 0x101018, GL.eq);
    for (const sz of [-1, 1]) {
      g.boxMM(t.hx - 3, lo, sz * t.hz - 4, t.hx + 0.6, hi, sz * t.hz + (sz > 0 ? 0.6 : -0.6) * 0 + sz * 0.6, CHROME, GL.chrome);
      // rainbow neon tubes on the sides
      for (let q = 0; q < 3; q++) {
        const x = -t.hx + 8 + q * 8;
        g.boxMM(x - 0.6, lo, sz * (t.hz + 0.2) - 0.4, x + 0.6, hi, sz * (t.hz + 0.2) + 0.4, [0xff3b6b, 0xffe39a, 0x3dff9e][q], GL.neon);
      }
    }
  }
  if (y1 >= H && y0 <= H) {
    // the arch: half cylinder (axis X) over the body, neon rainbow bows on the front
    const n = phone ? 10 : 16;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI, b = ((i + 1) / n) * Math.PI;
      const za = Math.cos(a) * t.hz, ya = H + Math.sin(a) * 34, zb = Math.cos(b) * t.hz, yb = H + Math.sin(b) * 34;
      g.quad([-t.hx, ya, za], [t.hx, ya, za], [t.hx, yb, zb], [-t.hx, yb, zb], t.base, GL.plain);
      g.tri(t.hx, H, 0, t.hx, ya, za, t.hx, yb, zb, 0x2a1840, GL.plain);
      g.tri(-t.hx, H, 0, -t.hx, yb, zb, -t.hx, ya, za, t.base, GL.plain);
      for (let q = 0; q < 3; q++) {
        const r = 1 - q * 0.16;
        g.strut(t.hx + 0.5, H + Math.sin(a) * 34 * r, Math.cos(a) * t.hz * r, t.hx + 0.5, H + Math.sin(b) * 34 * r, Math.cos(b) * t.hz * r, 1.1, [0xff3b6b, 0xffe39a, 0x3dff9e][q], GL.neon);
      }
    }
  }
  if (top) g.sphere(0, t.h + 2, 0, 3, 8, 0xffe39a, GL.neon);
};

const comet: Writer = (g, t, y0, y1, top) => {
  const H = t.h;
  const lean = 0.2;
  const plan = (y: number, out: number[][]): number[][] => {
    const oz = y * lean;
    const s = 1 - 0.25 * (y / H);
    return rect(t.hx * s, t.hz * s, 0, oz).map((p) => [p[0], p[1]]).concat(out);
  };
  loft(g, plan, y0, y1, (k) => (k === 3 ? t.accent : t.glass), (k) => (k === 3 ? GL.neon : GL.window), top, false, t.base);
  // the light tail: a neon fin along the leading edge
  const sa = 1 - 0.25 * (y0 / H), sb = 1 - 0.25 * (y1 / H);
  g.quad([0, y0, y0 * lean - t.hz * sa - 0.3], [0, y0, y0 * lean - t.hz * sa - 9], [0, y1, y1 * lean - t.hz * sb - 9], [0, y1, y1 * lean - t.hz * sb - 0.3], t.accent, GL.neon);
  g.quad([0, y1, y1 * lean - t.hz * sb - 0.3], [0, y1, y1 * lean - t.hz * sb - 9], [0, y0, y0 * lean - t.hz * sa - 9], [0, y0, y0 * lean - t.hz * sa - 0.3], t.accent, GL.neon);
  if (top) g.cyl(0, y1, y1 * lean, 6, 2, y1 + 6, 8, CHROME, GL.chrome);
};

const LINER_TOWER = 140;
const liner: Writer = (g, t, y0, y1, top) => {
  const lo = y0, hi = Math.min(y1, LINER_TOWER);
  if (hi > lo) {
    loft(g, () => rect(t.hx, t.hz), lo, hi, () => t.glass, () => GL.window, hi === LINER_TOWER, false, t.base);
    for (const sz of [-1, 1]) g.boxMM(-t.hx - 0.5, lo, sz * t.hz - 1.5, t.hx + 0.5, hi, sz * t.hz + 1.5, t.base, GL.plain);
  }
};

/** The cruise ship on the Liner (its own band: the last segment). Bow toward +Z (the lake). */
function linerShip(g: SG, t: TowerDef): void {
  const y = LINER_TOWER;
  const L = 62, W = 13;
  // hull: navy lower, white upper, pointed bow (+Z), round stern
  const plan = (_y: number, out: number[][]): number[][] => {
    const pts: number[][] = [];
    for (let k = 0; k <= 8; k++) {
      const u = k / 8;
      pts.push([W * (1 - Math.pow(u, 2.2)), L * 0.55 + u * L * 0.45]);
    }
    for (let k = 8; k >= 0; k--) {
      const u = k / 8;
      pts.push([-W * (1 - Math.pow(u, 2.2)), L * 0.55 + u * L * 0.45]);
    }
    for (let k = 0; k <= 6; k++) {
      const a = (k / 6) * Math.PI;
      pts.push([-W * Math.cos(a), -L - 6 * Math.sin(a)]);
    }
    return out.concat(pts.reverse());
  };
  loft(g, plan, y, y + 8, () => t.accent, () => GL.plain, false, true, t.accent);
  loft(g, plan, y + 8, y + 16, () => WHITE, () => GL.window, true, false, 0xd9c7a0);
  // superstructure decks, bridge, two funnels, a pool, neon name rail
  g.boxMM(-W + 2, y + 16, -L + 12, W - 2, y + 22, L * 0.5, WHITE, GL.window, 0xe8e2d4);
  g.boxMM(-W + 4, y + 22, -L + 20, W - 4, y + 28, L * 0.38, WHITE, GL.window, 0xe8e2d4);
  g.boxMM(-W + 5, y + 28, L * 0.2, W - 5, y + 32, L * 0.36, WHITE, GL.window);
  for (const z of [-L + 26, -L + 42]) {
    g.cyl(0, y + 28, z, 3.6, 3.2, y + 40, 10, 0xe2251f, GL.plain, true, DARK);
    g.cyl(0, y + 37, z, 3.4, 3.3, y + 39, 10, DARK, GL.plain, false);
  }
  g.boxMM(-W + 3, y + 22.05, -L + 4, W - 3, y + 22.3, -L + 11, 0x5cc8d6, GL.water);
  g.boxMM(W - 0.2, y + 11, -L * 0.8, W + 0.4, y + 12.4, L * 0.8, 0x7af2ff, GL.neon);
  g.boxMM(-W - 0.4, y + 11, -L * 0.8, -W + 0.2, y + 12.4, L * 0.8, 0x7af2ff, GL.neon);
}

const giant: Writer = (g, t, y0, y1, top) => {
  const H = t.h;
  const lo = y0, hi = Math.min(y1, H);
  const R = GIANT;
  if (hi > lo) {
    // red cabinet with chrome corner posts; the front (+X) carries the reel window, the coin mouth, the payout table
    const ry0 = R.reelY - R.reelR - 4, ry1 = R.reelY + R.reelR + 4;
    const body = (a: number, b: number, x1: number): void => {
      const A = Math.max(a, lo), B = Math.min(b, hi);
      if (B > A) g.boxMM(-t.hx, A, -t.hz, x1, B, t.hz, t.base, GL.plain);
    };
    body(lo, ry0, t.hx - 3);
    body(ry1, hi, t.hx - 3);
    // behind the reels the cabinet is hollow: back wall + side cheeks only
    body(ry0, ry1, t.hx - 27);
    for (const sz of [-1, 1]) {
      const A = Math.max(lo, ry0), B = Math.min(hi, ry1);
      if (B > A) g.boxMM(t.hx - 27, A, sz > 0 ? t.hz - 3 : -t.hz, t.hx - 3, B, sz > 0 ? t.hz : -t.hz + 3, t.base, GL.plain);
    }
    for (const sz of [-1, 1]) g.boxMM(t.hx - 4, lo, sz * t.hz - (sz > 0 ? 4 : -4) * 0 - 2, t.hx + 0.5, hi, sz * t.hz + 2 * 0, CHROME, GL.chrome);
    // front panels between the features
    const front = (a: number, b: number, hex: number, cls: number): void => {
      const A = Math.max(a, lo), B = Math.min(b, hi);
      if (B > A) g.boxMM(t.hx - 3, A, -t.hz + 2, t.hx, B, t.hz - 2, hex, cls);
    };
    front(0, 30, 0xffe39a, GL.window); // the casino floor glazing
    front(30, R.mouthY - 5, t.base, GL.plain);
    front(R.mouthY + 7, R.reelY - R.reelR - 4, 0x101018, GL.bulbs); // payout table (chasing bulbs)
    front(R.reelY + R.reelR + 4, H - 14, t.base, GL.plain);
    front(H - 14, H, 0xffe39a, GL.bulbs); // the marquee
    // the reel window: dark recess + chrome frame (the reels themselves are their own instanced drums)
    if (hi > ry0 && lo < ry1) {
      const A = Math.max(lo, ry0), B = Math.min(hi, ry1);
      g.boxMM(t.hx - 28, A, -t.hz + 2, t.hx - 27, B, t.hz - 2, 0x0c0c12, GL.neon);
      for (const z of [-t.hz + 2, -11.5, 11.5, t.hz - 2]) g.boxMM(t.hx - 13, A, z - 1.2, t.hx + 0.6, B, z + 1.2, CHROME, GL.chrome);
      if (lo <= ry0) g.boxMM(t.hx - 13, ry0, -t.hz + 2, t.hx + 0.6, ry0 + 2.2, t.hz - 2, CHROME, GL.chrome);
      if (hi >= ry1) g.boxMM(t.hx - 13, ry1 - 2.2, -t.hz + 2, t.hx + 0.6, ry1, t.hz - 2, CHROME, GL.chrome);
    }
    // the coin mouth: a dark slot with a chrome tray sticking out over the boulevard
    const my0 = R.mouthY - 5, my1 = R.mouthY + 7;
    if (hi > my0 && lo < my1) {
      const A = Math.max(lo, my0), B = Math.min(hi, my1);
      g.boxMM(t.hx - 6, A, -16, t.hx, B, 16, 0x07070a, GL.plain);
      if (lo <= my0) {
        g.boxMM(t.hx - 2, my0 - 1.5, -18, t.hx + 14, my0, 18, CHROME, GL.chrome);
        g.boxMM(t.hx + 12, my0, -18, t.hx + 14, my0 + 3, 18, CHROME, GL.chrome);
      }
    }
  }
  if (top) {
    // crown: rounded top with a dome light
    g.boxMM(-t.hx + 2, H, -t.hz + 2, t.hx - 2, H + 6, t.hz - 2, CHROME, GL.chrome);
    g.sphere(0, H + 12, 0, 8, 12, 0xff3b3b, GL.neon);
  }
};

const WRITERS: Record<string, Writer> = { crown, sail, corkscrew, jukebox, comet, liner, giant, dice: () => undefined };

const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const B6 = [0, 0, 0, 0, 0, 0];

/** The dice stack: five 30 m dice balanced on their corners (each its own band). */
function dice(t: TowerDef, phone: boolean): BandOut[] {
  const out: BandOut[] = [];
  const S = 15;
  const D = S * Math.sqrt(3);
  // rotation taking the cube's body diagonal (1,1,1) to +Y
  const base = new THREE.Quaternion().setFromUnitVectors(_v.set(1, 1, 1).normalize(), new THREE.Vector3(0, 1, 0));
  const pips: number[][][] = [
    [[0, 0]],
    [[-0.5, -0.5], [0.5, 0.5]],
    [[-0.5, -0.5], [0, 0], [0.5, 0.5]],
    [[-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5]],
    [[-0.5, -0.5], [0.5, -0.5], [0, 0], [-0.5, 0.5], [0.5, 0.5]],
    [[-0.5, -0.5], [0.5, -0.5], [-0.5, 0], [0.5, 0], [-0.5, 0.5], [0.5, 0.5]],
  ];
  for (let k = 0; k < 5; k++) {
    const g = new SG();
    g.box(0, 0, 0, S, S, S, 0xfffaf0, GL.chrome * 0, 0, 0xfffaf0, GL.plain);
    // pips on each face (unit face frames: +X, −X, +Y, −Y, +Z, −Z)
    const faces: [number, number, number, number, number, number][] = [
      [1, 0, 0, 0, 1, 0], [-1, 0, 0, 0, 1, 0], [0, 1, 0, 1, 0, 0], [0, -1, 0, 1, 0, 0], [0, 0, 1, 0, 1, 0], [0, 0, -1, 0, 1, 0],
    ];
    const order = [0, 5, 1, 4, 2, 3];
    for (let f = 0; f < 6; f++) {
      const [nx, ny, nz, ux, uy, uz] = faces[f];
      // v = n × u
      const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux;
      const list = pips[order[f]];
      const pr = phone ? 2.4 : 2.6;
      for (const [a, b] of list) {
        const cx = nx * (S + 0.05) + (ux * a + vx * b) * S * 1.05, cy = ny * (S + 0.05) + (uy * a + vy * b) * S * 1.05, cz = nz * (S + 0.05) + (uz * a + vz * b) * S * 1.05;
        const P = (p: number, q: number): number[] => [cx + (ux * p + vx * q) * pr, cy + (uy * p + vy * q) * pr, cz + (uz * p + vz * q) * pr];
        g.quad(P(-1, -1), P(1, -1), P(1, 1), P(-1, 1), k % 2 ? 0xff2a2a : 0x2a2a3a, k % 2 ? GL.neon : GL.plain);
        g.quad(P(-1, 1), P(1, 1), P(1, -1), P(-1, -1), k % 2 ? 0xff2a2a : 0x2a2a3a, k % 2 ? GL.neon : GL.plain);
      }
    }
    const q = base.clone().premultiply(_q.setFromAxisAngle(_v.set(0, 1, 0), k * 0.7));
    out.push({ geo: g.build(), cx: 0, cy: D * (k + 0.5), cz: 0, hx: S, hy: S, hz: S, quat: q, mass: 4e6 });
  }
  return out;
}

/** Every band of a tower (tower frame), bottom → top; the Liner's ship is its last band. */
export function towerBands(t: TowerDef, phone: boolean): BandOut[] {
  if (t.kind === 'dice') return dice(t, phone);
  const out: BandOut[] = [];
  const B = bandsOf(t);
  const w = WRITERS[t.kind];
  const bb = B6;
  for (let k = 0; k + 1 < B.length; k++) {
    const g = new SG();
    const top = k + 2 === B.length;
    w(g, t, B[k], B[k + 1], top, phone);
    if (!g.vertexCount) continue;
    g.bounds(bb);
    const cx = (bb[0] + bb[3]) / 2, cy = (bb[1] + bb[4]) / 2, cz = (bb[2] + bb[5]) / 2;
    g.translate(-cx, -cy, -cz);
    const hx = (bb[3] - bb[0]) / 2, hy = (bb[4] - bb[1]) / 2, hz = (bb[5] - bb[2]) / 2;
    out.push({ geo: g.build(), cx, cy, cz, hx, hy, hz, quat: null, mass: 4 * hx * hy * hz * 2 * 220 });
  }
  if (t.kind === 'liner') {
    const g = new SG();
    linerShip(g, t);
    g.bounds(bb);
    const cx = (bb[0] + bb[3]) / 2, cy = (bb[1] + bb[4]) / 2, cz = (bb[2] + bb[5]) / 2;
    g.translate(-cx, -cy, -cz);
    out.push({ geo: g.build(), cx, cy, cz, hx: (bb[3] - bb[0]) / 2, hy: (bb[4] - bb[1]) / 2, hz: (bb[5] - bb[2]) / 2, quat: null, mass: 6e7 });
  }
  return out;
}

/** The podium (casino floor) + porte-cochère of a tower, into the static builder (strip frame, deck at y = yDeck). */
export function podium(g: SG, t: TowerDef, yDeck: (z: number) => number): void {
  const P = t.podium;
  const y = yDeck(P.z);
  const front = Math.sign(-P.x); // toward the boulevard
  const fx = P.x + front * P.hx;
  g.wy = 0;
  g.boxMM(P.x - P.hx, y - 1.5, P.z - P.hz, P.x + P.hx, y + P.h, P.z + P.hz, t.base, GL.plain, 0xe8dcc6);
  // glass front + chasing bulb marquee along the top edge
  g.boxMM(Math.min(fx, fx - front * 0.6), y + 0.2, P.z - P.hz + 3, Math.max(fx, fx - front * 0.6) + 0.01, y + P.h - 2.5, P.z + P.hz - 3, t.glass, GL.window);
  g.boxMM(Math.min(fx, fx + front * 0.8), y + P.h - 2.5, P.z - P.hz, Math.max(fx, fx + front * 0.8), y + P.h, P.z + P.hz, 0xffe39a, GL.bulbs);
  g.boxMM(P.x - P.hx - 0.3, y + P.h, P.z - P.hz - 0.3, P.x + P.hx + 0.3, y + P.h + 0.8, P.z + P.hz + 0.3, t.accent, GL.neon);
  // porte-cochère: a canopy on 4 posts over the drop-off lane
  const cx = fx + front * 4.5;
  for (const dz of [-14, 14]) g.boxMM(cx + front * 3.8 - 0.5, y, P.z + dz - 0.5, cx + front * 3.8 + 0.5, y + 6, P.z + dz + 0.5, 0xd9dee4, GL.chrome);
  g.boxMM(Math.min(fx, cx + front * 5), y + 6, P.z - 18, Math.max(fx, cx + front * 5), y + 7, P.z + 18, t.accent, GL.plain);
  g.boxMM(Math.min(fx, cx + front * 5) - 0.1, y + 6.2, P.z - 18.1, Math.max(fx, cx + front * 5) + 0.1, y + 6.6, P.z + 18.1, 0xffffff, GL.bulbs);
}
