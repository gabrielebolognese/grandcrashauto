import type * as THREE from 'three';
import { Geo } from '../farms/models';
import { STADIUM } from './gen';
import { PAL } from './kit';

/**
 * S06 · The static stadium bowl (one merged mesh per stadium, arena-local, floor at y = 0): plaza ring, apron, the
 * striped pitch with its markings, LED ad boards, dugouts and the four corner fans (the stand profile revolved about
 * each inner corner, so their rows join the long and end stands). The 64 stand sections, towers and scoreboard are
 * separate (they fall).
 */

const AD = [0xff7a6b, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x9ee0c8, 0xffb38a, 0x8fd0ec, 0xf4a6c0];

function ring(g: Geo, cx: number, cz: number, r: number, w: number, y: number, segs: number, hex: number): void {
  for (let k = 0; k < segs; k++) {
    const a0 = (k / segs) * Math.PI * 2, a1 = ((k + 1) / segs) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    const ri = r - w / 2, ro = r + w / 2;
    g.quad([cx + c0 * ri, y, cz + s0 * ri], [cx + c1 * ri, y, cz + s1 * ri], [cx + c1 * ro, y, cz + s1 * ro], [cx + c0 * ro, y, cz + s0 * ro], hex);
  }
}

/** Flat rectangle (x0..x1, z0..z1) facing up at y. */
function flat(g: Geo, x0: number, z0: number, x1: number, z1: number, y: number, hex: number, k = 1): void {
  g.quad([x0, y, z0], [x0, y, z1], [x1, y, z1], [x1, y, z0], hex, k);
}

/** A corner fan: the stand profile revolved about (cx, cz) from angle a0 to a1 (direction (sin a, cos a)). */
function fan(g: Geo, cx: number, cz: number, a0: number, a1: number, slices: number): void {
  const S = STADIUM;
  const P = (a: number, d: number, y: number) => [cx + Math.sin(a) * d, y, cz + Math.cos(a) * d];
  for (let k = 0; k < slices; k++) {
    const a = a0 + ((a1 - a0) * k) / slices, b = a0 + ((a1 - a0) * (k + 1)) / slices;
    // walkway
    g.quad(P(a, 0, S.wallH), P(b, 0, S.wallH), P(b, S.walk, S.wallH), P(a, S.walk, S.wallH), PAL.concreteDark);
    for (let r = 0; r < S.rows; r++) {
      const d0 = S.walk + S.rowD * r, d1 = d0 + S.rowD;
      const y0 = S.wallH + S.rowH * r, y1 = y0 + S.rowH;
      g.quad(P(a, d0, y0), P(b, d0, y0), P(b, d0, y1), P(a, d0, y1), r % 2 ? 0xe9a093 : 0xf0b2a6); // seat backs (warm pastel)
      g.quad(P(a, d0, y1), P(b, d0, y1), P(b, d1, y1), P(a, d1, y1), r % 2 ? PAL.concrete : PAL.concreteDark);
    }
    const dTop = S.walk + S.rowD * S.rows, yTop = S.wallH + S.rowH * S.rows;
    g.quad(P(a, dTop, yTop), P(b, dTop, yTop), P(b, dTop, S.backH), P(a, dTop, S.backH), PAL.concrete);
    g.quad(P(a, dTop, S.backH), P(b, dTop, S.backH), P(b, S.depth, S.backH), P(a, S.depth, S.backH), PAL.concreteDark);
    // outer facade with bands
    const bands = [[0, 3.5, PAL.facade], [3.5, 5.2, PAL.facadeBand], [5.2, 13, PAL.facade], [13, 14.6, PAL.facadeBand], [14.6, 23, PAL.facade], [23, 24.6, PAL.facadeBand], [24.6, S.backH, PAL.facade]] as const;
    for (const [ya, yb, c] of bands) g.quad(P(a, S.depth, ya), P(b, S.depth, ya), P(b, S.depth, yb), P(a, S.depth, yb), c);
    // roof
    g.quad(P(a, S.roofFrom, S.roofY + S.roofT), P(b, S.roofFrom, S.roofY + S.roofT), P(b, S.depth + 1, S.roofY + S.roofT), P(a, S.depth + 1, S.roofY + S.roofT), PAL.roof);
    g.quad(P(a, S.roofFrom, S.roofY), P(b, S.roofFrom, S.roofY), P(b, S.depth + 1, S.roofY), P(a, S.depth + 1, S.roofY), PAL.roofUnder);
    g.quad(P(a, S.roofFrom, S.roofY), P(b, S.roofFrom, S.roofY), P(b, S.roofFrom, S.roofY + S.roofT), P(a, S.roofFrom, S.roofY + S.roofT), PAL.facadeBand);
  }
}

export function stadiumBowlGeometry(seed: number): THREE.BufferGeometry {
  const S = STADIUM;
  const g = new Geo();
  const X = S.frontX + S.depth, Z = S.frontZ + S.depth;
  // plaza ring (outside the bowl footprint), with a darker path around the facade
  const P = S.plaza;
  flat(g, -P, -P, P, -Z - 6, -0.02, PAL.plaza);
  flat(g, -P, Z + 6, P, P, -0.02, PAL.plaza);
  flat(g, -P, -Z - 6, -X - 6, Z + 6, -0.02, PAL.plaza);
  flat(g, X + 6, -Z - 6, P, Z + 6, -0.02, PAL.plaza);
  flat(g, -X - 6, -Z - 6, X + 6, -Z, -0.02, PAL.plazaDark);
  flat(g, -X - 6, Z, X + 6, Z + 6, -0.02, PAL.plazaDark);
  flat(g, -X - 6, -Z, -X, Z, -0.02, PAL.plazaDark);
  flat(g, X, -Z, X + 6, Z, -0.02, PAL.plazaDark);
  // apron (between the pitch and the stand fronts)
  const hx = S.pitchHX, hz = S.pitchHZ;
  flat(g, -S.frontX, -S.frontZ, S.frontX, -hz, 0, PAL.apron);
  flat(g, -S.frontX, hz, S.frontX, S.frontZ, 0, PAL.apron);
  flat(g, -S.frontX, -hz, -hx, hz, 0, PAL.apron);
  flat(g, hx, -hz, S.frontX, hz, 0, PAL.apron);
  // the apron under the corner fans' fronts (fills the gap to the corner points)
  // pitch: 12 mown stripes along X
  const n = 12;
  for (let k = 0; k < n; k++) {
    const x0 = -hx + ((2 * hx) / n) * k, x1 = x0 + (2 * hx) / n;
    flat(g, x0, -hz, x1, hz, 0.01, k % 2 ? PAL.grassA : PAL.grassB);
  }
  // markings (0.2 m)
  const L = PAL.line, y = 0.04, w = 0.12;
  flat(g, -hx, -hz - w, hx, -hz + w, y, L);
  flat(g, -hx, hz - w, hx, hz + w, y, L);
  flat(g, -hx - w, -hz, -hx + w, hz, y, L);
  flat(g, hx - w, -hz, hx + w, hz, y, L);
  flat(g, -w, -hz, w, hz, y, L);
  ring(g, 0, 0, 9.15, 0.24, y, 48, L);
  ring(g, 0, 0, 0.18, 0.36, y, 8, L);
  for (const sx of [-1, 1]) {
    const gx = sx * hx;
    // penalty area 16.5 × 40.3, goal area 5.5 × 18.3, spot at 11 m
    const pa = gx - sx * 16.5, ga = gx - sx * 5.5;
    flat(g, Math.min(gx, pa), -20.16 - w, Math.max(gx, pa), -20.16 + w, y, L);
    flat(g, Math.min(gx, pa), 20.16 - w, Math.max(gx, pa), 20.16 + w, y, L);
    flat(g, pa - w, -20.16, pa + w, 20.16, y, L);
    flat(g, Math.min(gx, ga), -9.16 - w, Math.max(gx, ga), -9.16 + w, y, L);
    flat(g, Math.min(gx, ga), 9.16 - w, Math.max(gx, ga), 9.16 + w, y, L);
    flat(g, ga - w, -9.16, ga + w, 9.16, y, L);
    ring(g, gx - sx * 11, 0, 0.15, 0.3, y, 8, L);
  }
  // LED ad boards around the pitch (1 m tall, 4 m off the lines), gaps at the corners
  let k = Math.floor(seed % AD.length);
  const board = (x0: number, z0: number, x1: number, z1: number) => {
    const len = Math.max(Math.abs(x1 - x0), Math.abs(z1 - z0));
    const m = Math.max(1, Math.round(len / 9));
    for (let i = 0; i < m; i++) {
      const a = i / m, b = (i + 1) / m;
      const xa = x0 + (x1 - x0) * a, xb = x0 + (x1 - x0) * b, za = z0 + (z1 - z0) * a, zb = z0 + (z1 - z0) * b;
      const hex = AD[k++ % AD.length];
      if (Math.abs(x1 - x0) > Math.abs(z1 - z0)) g.box(Math.min(xa, xb), 0, za - 0.15, Math.max(xa, xb) - 0.2, 1, za + 0.15, [0x2a2d35, 0x2a2d35, 0x2a2d35, 0x2a2d35, hex, hex]);
      else g.box(xa - 0.15, 0, Math.min(za, zb), xa + 0.15, 1, Math.max(za, zb) - 0.2, [hex, hex, 0x2a2d35, 0x2a2d35, 0x2a2d35, 0x2a2d35]);
    }
  };
  const bz = hz + 4, bx = hx + 5;
  board(-hx + 6, bz, hx - 6, bz);
  board(-hx + 6, -bz, -14, -bz); // a gap at the halfway line: the dugouts sit there
  board(14, -bz, hx - 6, -bz);
  board(bx, -hz + 4, bx, -5);
  board(bx, 5, bx, hz - 4);
  board(-bx, -hz + 4, -bx, -5);
  board(-bx, 5, -bx, hz - 4);
  // dugouts (team benches with a canopy) either side of halfway on −Z
  for (const sx of [-1, 1]) {
    const x0 = sx * 3.5, x1 = sx * 12;
    g.box(Math.min(x0, x1), 0, -hz - 6.2, Math.max(x0, x1), 0.5, -hz - 5.2, PAL.board);
    g.box(Math.min(x0, x1), 0, -hz - 7.2, Math.max(x0, x1), 2.2, -hz - 6.9, 0x8fd0ec);
    g.box(Math.min(x0, x1), 2.2, -hz - 7.2, Math.max(x0, x1), 2.35, -hz - 4.8, 0xdfe8ee);
  }
  // the four corner fans (inner corners of the stand fronts)
  fan(g, S.frontX, S.frontZ, 0, Math.PI / 2, 8);
  fan(g, S.frontX, -S.frontZ, Math.PI / 2, Math.PI, 8);
  fan(g, -S.frontX, -S.frontZ, Math.PI, Math.PI * 1.5, 8);
  fan(g, -S.frontX, S.frontZ, Math.PI * 1.5, Math.PI * 2, 8);
  return g.build();
}
