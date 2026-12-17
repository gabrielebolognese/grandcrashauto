import * as THREE from 'three';
import { Geo } from '../themepark/geo';
import { LOOP } from './config';

/**
 * Y09 · Hyperloop geometry (original designs). Everything but the glass tube shares ONE attribute set (position /
 * normal / color / aGlow, non-indexed: S10's Geo builder) so it all lives in ONE BatchedMesh:
 *  - pylons: slender white columns with a Y cradle under the tube, in height variants (the column sinks into the
 *    ground to the real height), + a low-detail variant for far ones. Origin = the tube axis point, +Z = the line.
 *  - station halls (100 m canopy, platforms, coral pressure-door rings), a lift shaft (unit height, scaled in Y),
 *    tunnel portals (concrete headwall + ring), pods (24 m capsules lit from within).
 * The tube section is its own cylinder (radius R, z 0..1, open, position + normal only) for the glass shader.
 * The ridden cabin is a separate mesh (seats, frames, light strip) in pod space (+Z forward).
 */

const WHITE = 0xf6f3ee;
const CREAM = 0xfff4e0;
const CORAL = 0xff7a6b;
const AQUA = 0x5cc8d6;
const BUTTER = 0xffe39a;
const STEEL = 0x9aa0aa;
const DARK = 0x2b2d36;
const CONCRETE = 0xc9c3b6;
const GLASS = 0x8fd0ec;

/** Pylon height variants (m, column length under the cradle). */
export const PYLON_H = [4, 8, 14, 22, 32, 45, 62, 85, 115, 155, 205, 265, 330];

export function pylonVariant(h: number): number {
  for (let i = 0; i < PYLON_H.length; i++) if (PYLON_H[i] >= h) return i;
  return PYLON_H.length - 1;
}

/** Glass tube section: radius R, from z = 0 to z = 1, 20 sides, open ends. */
export function tubeGeometry(): THREE.BufferGeometry {
  const R = LOOP.radius;
  const g = new THREE.CylinderGeometry(R, R, 1, 20, 1, true);
  g.translate(0, 0.5, 0);
  g.rotateX(Math.PI / 2);
  g.deleteAttribute('uv');
  g.computeBoundingSphere();
  return g;
}

/** Cradle under the tube (shared by pylons and station legs). */
function cradle(g: Geo, lo: boolean): void {
  const R = LOOP.radius;
  g.color(WHITE);
  g.box(0, -R - 0.9, 0, 3.9, 0.45, 0.8);
  if (!lo) {
    g.beam(3.6, -R - 0.9, 0, 3.15, -0.9, 0, 0.5, 0.7);
    g.beam(-3.6, -R - 0.9, 0, -3.15, -0.9, 0, 0.5, 0.7);
    g.color(CORAL, 1);
    g.box(3.95, -R - 0.9, 0, 0.12, 0.2, 0.5);
    g.box(-3.95, -R - 0.9, 0, 0.12, 0.2, 0.5);
    g.color(STEEL);
    g.box(1.4, -LOOP.trackY - LOOP.podR - 0.25 - 0.4, 0, 0.2, 0.4, 0.6);
    g.box(-1.4, -LOOP.trackY - LOOP.podR - 0.25 - 0.4, 0, 0.2, 0.4, 0.6);
  }
}

/** One pylon variant (index into PYLON_H): `lo` = a plain box column for far ones. */
export function pylonGeometry(v: number, lo: boolean): THREE.BufferGeometry {
  const R = LOOP.radius;
  const h = PYLON_H[v];
  const top = -R - 1.35;
  const bot = top - h - 3;
  const g = new Geo();
  cradle(g, lo);
  const rTop = 0.55 + h * 0.0035;
  const rBot = 0.85 + h * 0.008;
  g.color(WHITE);
  if (lo) {
    g.box(0, (top + bot) / 2, 0, (rTop + rBot) / 2, (top - bot) / 2, (rTop + rBot) / 2);
  } else {
    g.cyl(0, bot, 0, rBot, rTop, top - bot, 10, false, false);
    // coral light bands every 40 m on tall pylons, a plinth ring at the foot
    g.color(CORAL, 1);
    for (let y = top - 18; y > bot + 6; y -= 40) {
      const f = (top - y) / (top - bot);
      const r = rTop + (rBot - rTop) * f + 0.06;
      g.cyl(0, y - 0.3, 0, r, r, 0.6, 10, false, false);
    }
    g.color(CONCRETE);
    g.cyl(0, bot, 0, rBot + 0.9, rBot + 0.6, 3.6, 10, true, false);
  }
  return g.toGeometry();
}

/** Lift shaft: unit height (y 0..1, scaled in Y by the instance), 4 × 4 m, glass sides with a glowing core stripe. */
export function shaftGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  g.color(GLASS);
  g.box(0, 0.5, 0, 2, 0.5, 2, 0, false);
  g.color(WHITE);
  for (const [x, z] of [[2, 2], [-2, 2], [2, -2], [-2, -2]]) g.box(x, 0.5, z, 0.25, 0.5, 0.25);
  g.color(BUTTER, 1);
  g.box(0, 0.5, 2.05, 0.3, 0.5, 0.02);
  g.box(0, 0.5, -2.05, 0.3, 0.5, 0.02);
  return g.toGeometry();
}

/** Station hall around the tube at the pylon (origin = tube axis, +Z = the line, 100 m long). */
export function stationGeometry(): THREE.BufferGeometry {
  const R = LOOP.radius;
  const g = new Geo();
  const L = 50;
  const floor = -R + 0.6;
  // platforms both sides + deck under the tube
  g.color(0xd9d2c5);
  g.box(7.5, floor - 0.4, 0, 4.2, 0.4, L - 2, 0, true);
  g.box(-7.5, floor - 0.4, 0, 4.2, 0.4, L - 2, 0, true);
  g.color(WHITE);
  g.box(0, -R - 0.9, 0, 3.6, 0.6, L - 1, 0, true);
  // platform edges glow aqua
  g.color(AQUA, 1);
  g.box(3.35, floor + 0.02, 0, 0.12, 0.04, L - 2.5);
  g.box(-3.35, floor + 0.02, 0, 0.12, 0.04, L - 2.5);
  // columns + canopy
  g.color(WHITE);
  for (let z = -L + 4; z <= L - 4; z += 11.5) {
    for (const x of [11.2, -11.2]) g.cyl(x, floor, z, 0.35, 0.3, 10.5 - floor, 8, false, false);
  }
  g.color(CREAM);
  g.box(0, 10.6, 0, 12.6, 0.35, L, 0, true);
  // roof ribs (arched look) + light strip under the canopy
  g.color(WHITE);
  for (let z = -L + 2; z <= L - 2; z += 8) g.beam(-12.4, 10.2, z, 12.4, 10.2, z, 0.5, 0.6);
  g.color(BUTTER, 1);
  g.box(0, 10.2, 0, 0.4, 0.05, L - 3);
  g.box(6.5, 10.2, 0, 0.25, 0.05, L - 3);
  g.box(-6.5, 10.2, 0, 0.25, 0.05, L - 3);
  // glass wind screens behind the platforms (low, opaque tint)
  g.color(GLASS);
  g.box(11.6, floor + 1.4, 0, 0.08, 1.4, L - 3);
  g.box(-11.6, floor + 1.4, 0, 0.08, 1.4, L - 3);
  // coral pressure-door rings at both ends
  for (const z of [-L + 0.8, L - 0.8]) {
    g.color(CORAL, 0.6);
    ring(g, 0, 0, z, R + 0.25, R + 1.1, 1.4, 20);
    g.color(DARK);
    g.box(0, R + 1.6, z, 0.6, 0.5, 0.7);
  }
  // benches
  g.color(CORAL);
  for (let z = -L + 10; z <= L - 10; z += 20) {
    g.box(9.8, floor + 0.45, z, 0.5, 0.08, 2.2);
    g.box(-9.8, floor + 0.45, z, 0.5, 0.08, 2.2);
  }
  // lift landing toward the shaft (+X side, x 12..14)
  g.color(0xd9d2c5);
  g.box(13.6, floor - 0.4, 0, 2.4, 0.4, 3.2, 0, true);
  return g.toGeometry();
}

/** A ring in the XY plane (centre, inner / outer radius, depth along Z). */
function ring(g: Geo, cx: number, cy: number, cz: number, r0: number, r1: number, depth: number, n: number): void {
  const z0 = cz - depth / 2, z1 = cz + depth / 2;
  for (let k = 0; k < n; k++) {
    const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    // outer
    g.quad(cx + c0 * r1, cy + s0 * r1, z0, cx + c1 * r1, cy + s1 * r1, z0, cx + c1 * r1, cy + s1 * r1, z1, cx + c0 * r1, cy + s0 * r1, z1);
    // inner
    g.quad(cx + c0 * r0, cy + s0 * r0, z1, cx + c1 * r0, cy + s1 * r0, z1, cx + c1 * r0, cy + s1 * r0, z0, cx + c0 * r0, cy + s0 * r0, z0);
    // faces
    g.quad(cx + c0 * r0, cy + s0 * r0, z0, cx + c1 * r0, cy + s1 * r0, z0, cx + c1 * r1, cy + s1 * r1, z0, cx + c0 * r1, cy + s0 * r1, z0);
    g.quad(cx + c0 * r1, cy + s0 * r1, z1, cx + c1 * r1, cy + s1 * r1, z1, cx + c1 * r0, cy + s1 * r0, z1, cx + c0 * r0, cy + s0 * r0, z1);
  }
}

/** Tunnel portal (origin = the tube axis at the mouth, the tunnel runs toward −Z). */
export function portalGeometry(): THREE.BufferGeometry {
  const R = LOOP.radius;
  const g = new Geo();
  g.color(CONCRETE);
  // headwall: a frame around the ring (four blocks), sunk into the slope
  g.box(0, R + 3.2, -1.5, 9, 1.8, 2);
  g.box(0, -R - 6, -1.5, 9, 4.5, 2);
  g.box(6.6, -1.5, -1.5, 2.4, 6.5, 2);
  g.box(-6.6, -1.5, -1.5, 2.4, 6.5, 2);
  g.color(WHITE);
  ring(g, 0, 0, 0.2, R + 0.15, R + 1.4, 1.6, 22);
  g.color(AQUA, 1);
  ring(g, 0, 0, 1.05, R + 0.3, R + 0.6, 0.12, 22);
  g.color(DARK);
  // the bore: a short dark sleeve into the hill
  for (let k = 0; k < 14; k++) {
    const a0 = (k / 14) * Math.PI * 2, a1 = ((k + 1) / 14) * Math.PI * 2;
    const r = R + 0.1;
    g.quad(Math.cos(a1) * r, Math.sin(a1) * r, -0.5, Math.cos(a0) * r, Math.sin(a0) * r, -0.5, Math.cos(a0) * r, Math.sin(a0) * r, -14, Math.cos(a1) * r, Math.sin(a1) * r, -14);
  }
  return g.toGeometry();
}

/** Pod (origin = its centre, +Z = nose): 24 m capsule, white with a coral stripe, a warm window band lit from within. */
export function podGeometry(): THREE.BufferGeometry {
  const r = LOOP.podR;
  const half = LOOP.podLen / 2;
  const body = half - 4;
  const g = new Geo();
  const m = new THREE.Matrix4().makeRotationX(Math.PI / 2);
  // body along +Z: Geo.cyl is along +Y, rotate it
  g.setMatrix(m);
  g.color(WHITE);
  g.cyl(0, -body, 0, r, r, body * 2, 14, false, false);
  // nose (front, +Z) and tail cones
  g.color(WHITE);
  g.cyl(0, body, 0, r, r * 0.55, 2.6, 14, false, false);
  g.color(DARK, 0.25);
  g.cyl(0, body + 2.6, 0, r * 0.55, 0.05, 1.4, 14, false, false);
  g.color(WHITE);
  g.cyl(0, -body - 2.6, 0, r * 0.7, r, 2.6, 14, false, false);
  g.color(CORAL, 0.8);
  g.cyl(0, -body - 3.6, 0, 0.2, r * 0.7, 1.0, 14, false, false);
  g.setMatrix(null);
  // window band both sides, lit from within
  g.color(BUTTER, 1);
  g.box(r * 0.93, 0.25, 0, 0.12, 0.32, body - 0.6);
  g.box(-r * 0.93, 0.25, 0, 0.12, 0.32, body - 0.6);
  // coral stripe
  g.color(CORAL);
  g.box(r * 0.9, -0.45, 0, 0.12, 0.1, body + 1.5);
  g.box(-r * 0.9, -0.45, 0, 0.12, 0.1, body + 1.5);
  // aqua running lights + the rail shoe
  g.color(AQUA, 1);
  g.box(0, r * 0.96, 0, 0.1, 0.05, body);
  g.color(STEEL);
  g.box(0, -r - 0.12, 0, 0.35, 0.15, body - 1);
  return g.toGeometry();
}

/** The ridden cabin (pod space, +Z forward): floor, seat rows, window pillars, a ceiling light strip, the windshield frame. */
export function cabinGeometry(): THREE.BufferGeometry {
  const r = LOOP.podR;
  const half = LOOP.podLen / 2;
  const g = new Geo();
  g.color(0x3a3d48);
  g.box(0, -r * 0.62, 0, r * 0.75, 0.05, half - 2.5, 0, true);
  // seat rows facing forward
  for (let z = -half + 5; z <= half - 4.5; z += 1.6) {
    for (const x of [0.55, -0.55]) {
      g.color(CORAL);
      g.box(x, -r * 0.62 + 0.25, z, 0.36, 0.06, 0.3);
      g.color(0xe8e4dc);
      g.box(x, -r * 0.62 + 0.6, z - 0.3, 0.36, 0.32, 0.05);
    }
  }
  // window pillars (thin, so the world smears past between them)
  g.color(WHITE);
  for (let z = -half + 4; z <= half - 3.5; z += 2.4) {
    g.beam(r * 0.86, -0.35, z, r * 0.6, 0.85, z, 0.08, 0.08);
    g.beam(-r * 0.86, -0.35, z, -r * 0.6, 0.85, z, 0.08, 0.08);
  }
  // ceiling + light strip
  g.color(0xe8e4dc);
  g.box(0, r * 0.82, 0, 0.55, 0.04, half - 3);
  g.color(0xdff6ff, 1);
  g.box(0, r * 0.78, 0, 0.12, 0.02, half - 3.4);
  // lower walls
  g.color(0xe8e4dc);
  g.box(r * 0.86, -0.55, 0, 0.04, 0.22, half - 2.5);
  g.box(-r * 0.86, -0.55, 0, 0.04, 0.22, half - 2.5);
  // windshield frame at the nose + the dash
  const zf = half - 2.6;
  g.color(WHITE);
  g.beam(0.75, -0.3, zf, 0.4, 0.75, zf + 0.6, 0.1, 0.1);
  g.beam(-0.75, -0.3, zf, -0.4, 0.75, zf + 0.6, 0.1, 0.1);
  g.beam(-0.45, 0.78, zf + 0.6, 0.45, 0.78, zf + 0.6, 0.1, 0.1);
  g.color(DARK);
  g.box(0, -0.45, zf - 0.2, 0.8, 0.2, 0.35);
  g.color(AQUA, 1);
  g.box(0, -0.24, zf - 0.2, 0.5, 0.02, 0.25);
  return g.toGeometry();
}
