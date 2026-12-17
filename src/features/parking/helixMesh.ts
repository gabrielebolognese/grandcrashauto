import * as THREE from 'three';
import { GB, TB } from './geo';
import { DEG, HX, TAU, jumpH, JUMP_LIP_S } from './gen';

/**
 * T5-N02 · Vertigo geometry. Floor-frame pieces have their origin at the slab segment centre (slab top at +T2); the
 * ramp of floor k rises from its slab top (frame angle 0) to the next slab top (frame angle `sweep`).
 */

export const T2 = HX.slabT / 2;
export const rampY = (t: number): number => T2 + (HX.floorH * t) / HX.sweep;

const C = {
  top: 0xcbc4ba,
  under: 0xa69f98,
  fascia: 0xece5da,
  curb: 0xd9d2c5,
  line: 0xf6f2ea,
  asphalt: 0x5d606b,
  dash: 0xffe39a,
  wall: 0xdad3c7,
  column: 0xe4ddd2,
  post: 0x7d838c,
  cable: 0xc9ccd1,
  coral: 0xff7a6b,
  aqua: 0x5cc8d6,
  steel: 0x8a9099,
};

/** Parking floor (floors 1 … 39): annulus, fascia, curb with the ramp opening, bridge plate, bay lines. */
export function buildSlab(): THREE.BufferGeometry {
  const b = new GB();
  const flat = (): number => T2;
  b.sector(HX.rHole, HX.rDisc, 0, TAU, 56, flat, HX.slabT, C.top, C.fascia, C.under, 15);
  // bridge plate across the column slit at the ramp opening
  b.sector(HX.rDisc, HX.rIn + 0.05, -HX.open, HX.open, 4, flat, HX.slabT, C.top, C.fascia, C.under, 7);
  // curb (0.45 m) all round except the opening
  b.sector(HX.rDisc - 0.3, HX.rDisc, HX.open, TAU - HX.open, 50, () => T2 + 0.45, 0.45, C.curb, C.curb, C.curb, 13);
  // bay lines (radial, between bays)
  for (let j = 0; j < HX.bays; j++) {
    const a = (j / HX.bays) * TAU;
    const tt = a > Math.PI ? a - TAU : a;
    if (Math.abs(tt) < HX.bayGap + 0.05) continue;
    const c = Math.cos(a), s = Math.sin(a), px = -s * 0.06, pz = c * 0.06;
    const r0 = 13.4, r1 = HX.rDisc - 0.32, y = T2 + 0.012;
    b.quad([r0 * c - px, y, r0 * s - pz], [r1 * c - px, y, r1 * s - pz], [r1 * c + px, y, r1 * s + pz], [r0 * c + px, y, r0 * s + pz], C.line);
  }
  // aisle ring line (yellow dashes)
  for (let j = 0; j < 36; j += 2) {
    const a0 = (j / 36) * TAU, a1 = ((j + 1) / 36) * TAU;
    b.sector(9.9, 10.05, a0, a1, 2, () => T2 + 0.012, 0, C.dash, C.dash, C.dash, 1);
  }
  return b.build();
}

/** Ramp of one floor (frame angle 0 → sweep): deck, inner wall, outer curb, centre dashes. */
export function buildRamp(): THREE.BufferGeometry {
  const b = new GB();
  b.sector(HX.rIn, HX.rOut, 0, HX.sweep, 40, rampY, 0.3, C.asphalt, C.fascia, C.under, 15);
  b.sector(HX.rIn, HX.rIn + 0.22, HX.open, HX.sweep - HX.open, 34, (t) => rampY(t) + 0.6, 0.6, C.wall, C.wall, C.wall, 13);
  b.sector(HX.rOut - 0.22, HX.rOut, 0, HX.sweep, 40, (t) => rampY(t) + 0.18, 0.18, C.curb, C.curb, C.curb, 13);
  const rm = (HX.rIn + HX.rOut) / 2;
  for (let j = 0; j < 40; j += 2) {
    const a0 = (j / 40) * HX.sweep, a1 = ((j + 0.8) / 40) * HX.sweep;
    b.sector(rm - 0.07, rm + 0.07, a0, a1, 1, (t) => rampY(t) + 0.012, 0, C.dash, C.dash, C.dash, 1);
  }
  return b.build();
}

/** Neon strip on the ramp's outer face (white: instance colours tint it). */
export function buildRampGlow(): THREE.BufferGeometry {
  const b = new GB();
  b.sector(HX.rOut + 0.005, HX.rOut + 0.02, 0, HX.sweep, 40, (t) => rampY(t) - 0.08, 0.12, 0xffffff, 0xffffff, 0xffffff, 4);
  return b.build();
}

/** One 30° section of the cable rail (posts + 3 cables), starting at angle 0, y = 0 at the ramp surface. */
export function buildRail(): THREE.BufferGeometry {
  const b = new GB();
  const r = HX.rail.r, h = HX.rail.h, span = 30 * DEG;
  const rise = (HX.floorH * span) / HX.sweep;
  for (let p = 0; p < 3; p++) {
    const a = (p / 3) * span, y = (rise * p) / 3;
    b.box(r * Math.cos(a), y + h / 2, r * Math.sin(a), 0.06, h / 2, 0.06, C.post, Math.PI / 2 - a);
  }
  for (const ch of [0.45, 0.75, 1.05]) {
    for (let q = 0; q < 3; q++) {
      const a0 = (q / 3) * span, a1 = ((q + 1) / 3) * span;
      const y0 = (rise * q) / 3 + ch, y1 = (rise * (q + 1)) / 3 + ch;
      const x0 = r * Math.cos(a0), z0 = r * Math.sin(a0), x1 = r * Math.cos(a1), z1 = r * Math.sin(a1);
      b.quad([x0, y0 - 0.02, z0], [x1, y1 - 0.02, z1], [x1, y1 + 0.02, z1], [x0, y0 + 0.02, z0], C.cable);
    }
  }
  return b.build();
}

/** A column (centred). */
export function buildColumn(): THREE.BufferGeometry {
  const b = new GB();
  const h = (HX.floorH - HX.slabT) / 2;
  b.box(0, 0, 0, HX.col / 2, h, HX.col / 2, C.column);
  return b.build();
}

/** Glass shaft band of one floor (slab top → next slab bottom). */
export function buildCoreBand(): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(HX.rHole, HX.rHole, HX.floorH - HX.slabT, 24, 1, true);
  g.translate(0, T2 + (HX.floorH - HX.slabT) / 2, 0);
  return g;
}

/** Roof (deck axes, origin at the roof slab centre): disc, band 240–360°, parapets, helipad, ski jump. */
export function buildRoof(): THREE.BufferGeometry {
  const b = new GB();
  const flat = (): number => T2;
  b.sector(HX.rHole, HX.rDisc, 0, TAU, 56, flat, HX.slabT, C.top, C.fascia, C.under, 15);
  b.sector(HX.rDisc, HX.rOut, 240 * DEG, TAU, 18, flat, HX.slabT, C.top, C.fascia, C.under, 7);
  // parapets: band edge, band end at 0°, open disc edge (except the jump)
  b.sector(HX.rOut - 0.3, HX.rOut, 240 * DEG + HX.open, TAU, 16, () => T2 + 1.0, 1.0, C.curb, C.fascia, C.curb, 13);
  b.box(((HX.rDisc + HX.rOut) / 2) * 1, T2 + 0.5, -0.15, (HX.rOut - HX.rDisc) / 2, 0.5, 0.15, C.curb);
  const jh = Math.atan2(HX.jumpW / 2 + 0.6, HX.rDisc);
  b.sector(HX.rDisc - 0.3, HX.rDisc, HX.open, HX.doorR - jh, 22, () => T2 + 1.0, 1.0, C.curb, C.fascia, C.curb, 13);
  b.sector(HX.rDisc - 0.3, HX.rDisc, HX.doorR + jh, 240 * DEG - HX.open, 22, () => T2 + 1.0, 1.0, C.curb, C.fascia, C.curb, 13);
  // helipad (deck angle 300°, r 12.5): yellow ring + H
  const ha = 300 * DEG, hx = Math.cos(ha) * 12.2, hz = Math.sin(ha) * 12.2, y = T2 + 0.014;
  for (let j = 0; j < 32; j++) {
    const a0 = (j / 32) * TAU, a1 = ((j + 1) / 32) * TAU;
    const p = (r: number, a: number): number[] => [hx + r * Math.cos(a), y, hz + r * Math.sin(a)];
    b.quad(p(4.6, a0), p(4.6, a1), p(5.0, a1), p(5.0, a0), C.dash);
  }
  b.box(hx - 1.1, y, hz, 0.22, 0.005, 1.6, 0xf6f2ea, ha);
  b.box(hx + 1.1, y, hz, 0.22, 0.005, 1.6, 0xf6f2ea, ha);
  b.box(hx, y, hz, 1.1, 0.005, 0.22, 0xf6f2ea, ha);
  // ski jump along doorR: deck rises from s0 to the lip (overhangs the open band), side rails, struts
  const ux = Math.cos(HX.doorR), uz = Math.sin(HX.doorR), vx = -uz, vz = ux, w = HX.jumpW / 2;
  const P = (s: number, l: number, yy: number): number[] => [ux * s + vx * l, yy, uz * s + vz * l];
  const N = 26;
  for (let i = 0; i < N; i++) {
    const s0 = HX.jumpS0 + (HX.jumpLen * i) / N, s1 = HX.jumpS0 + (HX.jumpLen * (i + 1)) / N;
    const y0 = T2 + jumpH(s0) + 0.02, y1 = T2 + jumpH(s1) + 0.02;
    const stripe = i % 2 === 0 ? C.coral : 0xfff4e0;
    b.quad(P(s0, -w, y0), P(s1, -w, y1), P(s1, w, y1), P(s0, w, y0), s1 > JUMP_LIP_S - 3 ? stripe : C.asphalt);
    const yb0 = Math.min(y0 - 0.35, T2), yb1 = Math.min(y1 - 0.35, T2);
    for (const l of [-w, w]) b.quad(P(s0, l, yb0), P(s1, l, yb1), P(s1, l, y1 + 0.5), P(s0, l, y0 + 0.5), C.fascia);
    b.quad(P(s0, -w, yb0), P(s0, w, yb0), P(s1, w, yb1), P(s1, -w, yb1), C.under);
  }
  b.quad(P(JUMP_LIP_S, -w, T2 + jumpH(JUMP_LIP_S) - 0.35), P(JUMP_LIP_S, w, T2 + jumpH(JUMP_LIP_S) - 0.35), P(JUMP_LIP_S, w, T2 + jumpH(JUMP_LIP_S) + 0.02), P(JUMP_LIP_S, -w, T2 + jumpH(JUMP_LIP_S) + 0.02), C.coral);
  for (const s of [HX.rOut + 1, JUMP_LIP_S - 1]) {
    for (const l of [-w + 0.3, w - 0.3]) {
      const top = T2 + jumpH(s) - 0.35;
      const p = P(s, l, 0);
      b.box(p[0], (top - 4) / 2, p[2], 0.15, (top + 4) / 2, 0.15, C.steel);
    }
  }
  // aircraft beacon mast on the shaft rim
  b.box(Math.cos(210 * DEG) * (HX.rHole + 1), T2 + 2.5, Math.sin(210 * DEG) * (HX.rHole + 1), 0.12, 2.5, 0.12, C.steel);
  return b.build();
}

/** Street level (deck axes, y = 0 at the street): floor paint, bay lines, lobby posts, entry lane arrows, kiosks. */
export function buildBase(kiosks: { x: number; z: number; yaw: number }[]): THREE.BufferGeometry {
  const b = new GB();
  b.sector(HX.rHole, HX.rDisc, 0, TAU, 56, () => 0.02, 0, 0xb9b1a6, 0xb9b1a6, 0xb9b1a6, 1);
  for (let j = 0; j < HX.bays; j++) {
    const a = (j / HX.bays) * TAU;
    const c = Math.cos(a), s = Math.sin(a), px = -s * 0.06, pz = c * 0.06, r0 = 13.4, r1 = HX.rDisc - 0.32, y = 0.03;
    b.quad([r0 * c - px, y, r0 * s - pz], [r1 * c - px, y, r1 * s - pz], [r1 * c + px, y, r1 * s + pz], [r0 * c + px, y, r0 * s + pz], C.line);
  }
  // elevator lane chevrons from the street to the shaft
  const ux = Math.cos(HX.doorG), uz = Math.sin(HX.doorG), vx = -uz, vz = ux;
  for (let s = 7; s < 30; s += 3) {
    const P = (ss: number, l: number): number[] => [ux * ss + vx * l, 0.035, uz * ss + vz * l];
    b.quad(P(s, -1.4), P(s - 1.2, 0), P(s - 0.85, 0), P(s, -1.05), C.dash);
    b.quad(P(s - 1.2, 0), P(s, 1.4), P(s, 1.05), P(s - 0.85, 0), C.dash);
  }
  // lobby: 8 steel posts round the shaft + a lintel ring at 3 m
  for (let j = 0; j < 8; j++) {
    const a = ((j + 0.5) / 8) * TAU;
    if (Math.abs(((a - HX.doorG + Math.PI * 3) % TAU) - Math.PI) < 30 * DEG) continue;
    b.box(Math.cos(a) * HX.rHole, HX.floorH / 2 - 0.2, Math.sin(a) * HX.rHole, 0.14, HX.floorH / 2 - 0.2, 0.14, C.steel);
  }
  // kiosks in the lot corners (cream boxes, coral awnings, warm windows)
  for (const k of kiosks) {
    b.box(k.x, 1.9, k.z, 3.4, 1.9, 3.4, 0xfff4e0, k.yaw, 0xe7dccb);
    const fx = Math.sin(k.yaw), fz = Math.cos(k.yaw);
    b.box(k.x + fx * 3.42, 1.5, k.z + fz * 3.42, 2.8, 1.0, 0.02, 0xffd9a0, k.yaw);
    b.box(k.x + fx * 4.1, 3.15, k.z + fz * 4.1, 3.6, 0.12, 0.8, C.coral, k.yaw);
  }
  return b.build();
}

/** Elevator cage (origin at the platform top centre, door axis = deck angle doorG ↔ doorR). */
export function buildCage(): { frame: THREE.BufferGeometry; glass: THREE.BufferGeometry; doors: THREE.BufferGeometry } {
  const f = new GB();
  const yaw = Math.PI / 2 - HX.doorG; // cage +z = toward the street door
  f.box(0, -0.2, 0, 4, 0.2, 4, 0x8a9099, yaw, 0x6f747d);
  for (const sx of [-1, 1])
    for (const sz of [-1, 1]) {
      const c = Math.cos(yaw), s = Math.sin(yaw);
      const x = sx * 3.9, z = sz * 3.9;
      f.box(x * c + z * s, 1.7, -x * s + z * c, 0.1, 1.7, 0.1, 0xdfe3e8, yaw);
    }
  f.box(0, 3.45, 0, 4, 0.06, 4, 0xdfe3e8, yaw);
  // yellow edge stripes on the platform
  for (const sz of [-1, 1]) {
    const c = Math.cos(yaw), s = Math.sin(yaw), z = sz * 3.75;
    f.box(z * s, 0.012, z * c, 3.9, 0.012, 0.2, 0xffd166, yaw);
  }
  const g = new GB();
  for (const sx of [-1, 1]) {
    const c = Math.cos(yaw), s = Math.sin(yaw), x = sx * 3.95;
    g.box(x * c, 1.7, -x * s, 0.02, 1.65, 3.85, 0xffffff, yaw);
  }
  const d = new GB();
  for (const sz of [-1, 1]) {
    const c = Math.cos(yaw), s = Math.sin(yaw), z = sz * 3.95;
    d.box(z * s, 1.7, z * c, 3.85, 1.65, 0.02, 0xffffff, yaw);
  }
  return { frame: f.build(), glass: g.build(), doors: d.build() };
}

// ─────────────────────────────── colliders (trimesh, floor frame) ───────────────────────────────

/** Floor k's trimesh: slab (k ≥ 1), bridge, curb, shaft wall (k ≥ 1), ramp + walls. */
export function slabTrimesh(k: number): TB {
  const t = new TB();
  const flat = (): number => T2;
  if (k >= 1) {
    t.sector(HX.rHole, HX.rDisc, 0, TAU, 28, flat);
    t.sector(HX.rDisc - 0.05, HX.rIn + 0.05, -HX.open, HX.open, 2, flat);
    t.wall(HX.rDisc - 0.3, HX.open, TAU - HX.open, 24, flat, 0.45);
    t.sector(HX.rDisc - 0.3, HX.rDisc, HX.open, TAU - HX.open, 24, () => T2 + 0.45);
    t.wall(HX.rHole, 0, TAU, 20, flat, HX.floorH - HX.slabT);
  }
  t.sector(HX.rIn, HX.rOut, 0, HX.sweep, 24, rampY);
  t.wall(HX.rIn + 0.22, HX.open, HX.sweep - HX.open, 18, rampY, 0.6);
  t.wall(HX.rOut - 0.22, 0, HX.sweep, 20, rampY, 0.18);
  return t;
}

/** Roof trimesh (deck axes): disc, band, parapets, ski jump. */
export function roofTrimesh(): TB {
  const t = new TB();
  const flat = (): number => T2;
  t.sector(HX.rHole, HX.rDisc, 0, TAU, 28, flat);
  t.sector(HX.rDisc - 0.05, HX.rOut, 240 * DEG, TAU, 10, flat);
  t.wall(HX.rOut - 0.3, 240 * DEG + HX.open, TAU, 8, flat, 1.0);
  const jh = Math.atan2(HX.jumpW / 2 + 0.6, HX.rDisc);
  t.wall(HX.rDisc - 0.3, HX.open, HX.doorR - jh, 10, flat, 1.0);
  t.wall(HX.rDisc - 0.3, HX.doorR + jh, 240 * DEG - HX.open, 10, flat, 1.0);
  t.quad([HX.rDisc, T2, 0], [HX.rOut, T2, 0], [HX.rOut, T2 + 1, 0], [HX.rDisc, T2 + 1, 0]);
  const ux = Math.cos(HX.doorR), uz = Math.sin(HX.doorR), vx = -uz, vz = ux, w = HX.jumpW / 2;
  const P = (s: number, l: number, yy: number): number[] => [ux * s + vx * l, yy, uz * s + vz * l];
  const N = 13;
  for (let i = 0; i < N; i++) {
    const s0 = HX.jumpS0 + (HX.jumpLen * i) / N, s1 = HX.jumpS0 + (HX.jumpLen * (i + 1)) / N;
    const y0 = T2 + jumpH(s0) + 0.02, y1 = T2 + jumpH(s1) + 0.02;
    t.quad(P(s0, -w, y0), P(s1, -w, y1), P(s1, w, y1), P(s0, w, y0));
    for (const l of [-w, w]) t.quad(P(s0, l, y0), P(s1, l, y1), P(s1, l, y1 + 0.5), P(s0, l, y0 + 0.5));
  }
  return t;
}
