import * as THREE from 'three';
import { GeoBuilder, M, box, cyl, cylX, cylZ, extrude, lathe } from '../../world/props/GeoBuilder';

/**
 * Fallback traffic vehicle geometries (R04) until V01/V03 provide `fleet.batch(defId)`: van, city bus, box truck,
 * semi (tractor + box trailer), tanker, car carrier and the taxi roof sign, plus the two cheap far-LOD silhouettes.
 * Same attribute layout as ICarFactory.instancingGeometry: position, normal, color (linear), paintMask
 * (1 paint, 0.5 glass, 0.25 lamp lens: warm-white front / red rear, 0 other). Vehicles face +Z, left side is +X,
 * origin on the ground under the vehicle centre. Everything is generated in code (original designs).
 */

const PAINT = { paint: 1 };
const GLASS = { paint: 0.5 };
const LAMP = { paint: 0.25 };
const HEAD = '#fff3d9';
const TAIL = '#e2251f';
const AMBER = '#ff9a2a';
const TYRE = '#1b1d20';
const DARK = '#15171a';
const TRIM = '#2c3036';
const CHROME = '#c9ced3';

/** Side outline (z, y): `top` runs front-bottom → over the roof → rear-bottom; the bottom edge (rear → front) gets
 * semicircular wheel arches (wheel centre at y = r, arch radius r + 0.07). */
function outline(top: number[][], yb: number, arches: [number, number][], segs = 6): number[][] {
  const pts = top.map((p) => [p[0], p[1]]);
  const sorted = [...arches].sort((a, b) => a[0] - b[0]);
  for (const [wz, r] of sorted) {
    const ra = r + 0.07;
    const d = Math.asin(Math.min(0.99, Math.max(-0.99, (r - yb) / ra)));
    const a0 = Math.PI + d, a1 = -d;
    for (let k = 0; k <= segs; k++) {
      const a = a0 + ((a1 - a0) * k) / segs;
      pts.push([wz + ra * Math.cos(a), r + ra * Math.sin(a)]);
    }
  }
  return pts;
}

/** Extruded side profile across the vehicle width (profile x = forward z). */
function side(pts: number[][], width: number, bevel = 0.03): THREE.BufferGeometry {
  return extrude(pts, width, bevel, 2).rotateY(-Math.PI / 2);
}

interface Axle {
  z: number;
  r: number;
  w: number;
  half: number; // centre of the (outer) tyre from the vehicle centreline
  dual?: boolean;
}

function wheels(b: GeoBuilder, axles: Axle[]): void {
  for (const a of axles) {
    for (const s of [-1, 1]) {
      const xs = a.dual ? [a.half, a.half - a.w - 0.04] : [a.half];
      for (const x of xs) {
        b.add(cylX(a.r, a.w, 12), TYRE, {}, M(s * x, a.r, a.z));
      }
      b.add(cylX(a.r * 0.58, a.w + 0.03, 8), '#aeb4ba', {}, M(s * a.half, a.r, a.z));
      b.add(cylX(a.r * 0.2, a.w + 0.06, 6), '#6d737a', {}, M(s * a.half, a.r, a.z));
    }
  }
}

function lampsFront(b: GeoBuilder, z: number, y: number, xOff: number, w = 0.34, h = 0.14): void {
  for (const s of [-1, 1]) {
    b.add(box(w, h, 0.06), HEAD, LAMP, M(s * xOff, y, z));
    b.add(box(0.14, 0.07, 0.06), AMBER, {}, M(s * (xOff + w / 2 + 0.1), y - 0.02, z - 0.01));
  }
}

function lampsRear(b: GeoBuilder, z: number, y: number, xOff: number, w = 0.3, h = 0.18): void {
  for (const s of [-1, 1]) b.add(box(w, h, 0.06), TAIL, LAMP, M(s * xOff, y, z));
}

/** Truck cab (cab-over, flat face) occupying z ∈ [zf − len, zf], with chassis rails to `chassisRear`. */
function cab(b: GeoBuilder, zf: number, len: number, W: number, H: number, floor: number, chassisRear: number): void {
  const zr = zf - len;
  const pts = [
    [zf, floor], [zf + 0.04, floor + 0.55], [zf, H * 0.6], [zf - 0.22, H - 0.05], [zf - 0.4, H],
    [zr + 0.05, H], [zr, H - 0.1], [zr, floor],
  ];
  b.add(side(pts, W, 0.06), '#ffffff', PAINT);
  // windscreen + side windows
  b.add(box(W - 0.28, H * 0.3, 0.05), '#223040', GLASS, M(0, floor + (H - floor) * 0.66, zf - 0.14, -0.16));
  for (const s of [-1, 1]) {
    b.add(box(0.04, H * 0.26, len * 0.42), '#223040', GLASS, M(s * (W / 2 + 0.005), floor + (H - floor) * 0.66, zf - len * 0.34));
    b.add(box(0.06, 0.32, 0.12), DARK, {}, M(s * (W / 2 + 0.1), floor + (H - floor) * 0.62, zf - 0.25)); // mirror
    b.add(box(0.1, 0.06, 0.5), DARK, {}, M(s * (W / 2 + 0.05), floor + 0.25, zf - len * 0.55)); // step
  }
  // grille, bumper, lamps, sun visor
  b.add(box(W * 0.62, (H - floor) * 0.28, 0.05), TRIM, {}, M(0, floor + (H - floor) * 0.25, zf + 0.02));
  b.add(box(W + 0.04, 0.32, 0.22), '#3a3f46', {}, M(0, floor + 0.08, zf + 0.06));
  lampsFront(b, zf + 0.05, floor + 0.32, W / 2 - 0.32, 0.36, 0.16);
  b.add(box(W - 0.1, 0.08, 0.32), '#ffffff', PAINT, M(0, H - 0.02, zf - 0.22));
  // chassis rails + fuel tanks + exhaust stacks
  b.add(box(1.0, 0.28, zr - chassisRear + 0.2), '#22262b', {}, M(0, floor - 0.05, (zr + chassisRear) / 2));
  for (const s of [-1, 1]) {
    b.add(cylZ(0.3, 1.1, 8), CHROME, {}, M(s * (W / 2 - 0.35), floor - 0.12, zr - 0.7));
    b.add(cyl(0.07, 0.07, 1.3, 6), '#8a9096', {}, M(s * (W / 2 - 0.12), H + 0.3, zr - 0.08));
  }
}

// ───────────────────────────── vans, buses, trucks ─────────────────────────────

export function buildVan(): THREE.BufferGeometry {
  const b = new GeoBuilder('car', 0.25, 0.15);
  const W = 2.0, r = 0.36, zf = 2.55, zr = -2.55, yb = 0.32;
  const top = [[zf, yb], [zf + 0.05, 0.62], [zf - 0.02, 0.98], [zf - 0.5, 1.14], [zf - 0.95, 1.3], [zf - 1.55, 2.28], [zf - 1.75, 2.34], [zr + 0.08, 2.34], [zr, 2.26], [zr, yb]];
  b.add(side(outline(top, yb, [[1.75, r], [-1.65, r]]), W, 0.05), '#ffffff', PAINT);
  // windscreen, cab side windows, rear windows
  b.add(box(W - 0.22, 0.05, 1.08), '#223040', GLASS, M(0, 1.79, zf - 1.26, 1.03));
  for (const s of [-1, 1]) {
    b.add(box(0.04, 0.58, 0.82), '#223040', GLASS, M(s * (W / 2 + 0.006), 1.66, 0.75));
    b.add(box(0.012, 1.5, 0.012), DARK, {}, M(s * (W / 2 + 0.01), 1.2, 0.25)); // door seams
    b.add(box(0.012, 1.5, 0.012), DARK, {}, M(s * (W / 2 + 0.01), 1.2, -1.15));
    b.add(box(0.12, 0.16, 0.1), '#ffffff', PAINT, M(s * (W / 2 + 0.07), 1.45, 1.05)); // mirrors
  }
  for (const s of [-1, 1]) b.add(box(0.7, 0.7, 0.04), '#223040', GLASS, M(s * 0.5, 1.8, zr - 0.005));
  b.add(box(W - 0.05, 0.26, 0.16), TRIM, {}, M(0, 0.42, zf + 0.02));
  b.add(box(W - 0.05, 0.26, 0.16), TRIM, {}, M(0, 0.42, zr - 0.02));
  b.add(box(W * 0.5, 0.2, 0.04), DARK, {}, M(0, 0.82, zf + 0.0));
  lampsFront(b, zf + 0.0, 0.84, W / 2 - 0.26, 0.3, 0.16);
  lampsRear(b, zr - 0.01, 1.05, W / 2 - 0.12, 0.14, 0.42);
  b.add(box(W - 0.2, 0.1, 4.4), '#121417', {}, M(0, yb + 0.02, 0));
  wheels(b, [{ z: 1.75, r, w: 0.24, half: W / 2 - 0.16 }, { z: -1.65, r, w: 0.24, half: W / 2 - 0.16 }]);
  return b.build();
}

export function buildBus(): THREE.BufferGeometry {
  const b = new GeoBuilder('car', 0.3, 0.12);
  const W = 2.55, r = 0.5, zf = 6.0, zr = -6.0, yb = 0.42, H = 3.15;
  const top = [[zf, yb], [zf + 0.05, 0.9], [zf, 2.95], [zf - 0.2, H], [zr + 0.15, H], [zr, H - 0.1], [zr, yb]];
  b.add(side(outline(top, yb, [[3.55, r], [-3.35, r]]), W, 0.08), '#ffffff', PAINT);
  // big windscreen + destination sign
  b.add(box(W - 0.2, 1.55, 0.05), '#223040', GLASS, M(0, 1.95, zf + 0.02));
  b.add(box(W - 0.5, 0.26, 0.05), '#ffd34d', LAMP, M(0, 2.92, zf + 0.03));
  // window band both sides (doors on the right/curb side = −X)
  for (const s of [-1, 1]) {
    b.add(box(0.05, 1.05, 10.3), '#223040', GLASS, M(s * (W / 2 + 0.006), 2.2, -0.45));
    for (let z = -5.2; z < 4.9; z += 1.45) b.add(box(0.06, 1.05, 0.08), TRIM, {}, M(s * (W / 2 + 0.012), 2.2, z));
  }
  for (const z of [4.55, 0.2]) b.add(box(0.06, 2.3, 1.2), '#2a3a48', GLASS, M(-(W / 2 + 0.01), 1.6, z));
  // roof AC pod, bumpers, lamps, rear window
  b.add(box(1.5, 0.28, 2.6), '#e8e6e0', {}, M(0, H + 0.14, 0.6));
  b.add(box(W + 0.02, 0.36, 0.2), TRIM, {}, M(0, 0.55, zf + 0.05));
  b.add(box(W + 0.02, 0.36, 0.2), TRIM, {}, M(0, 0.55, zr - 0.05));
  lampsFront(b, zf + 0.06, 0.92, W / 2 - 0.35, 0.36, 0.2);
  lampsRear(b, zr - 0.04, 1.0, W / 2 - 0.18, 0.2, 0.5);
  b.add(box(W - 0.3, 0.75, 0.05), '#223040', GLASS, M(0, 2.45, zr - 0.02));
  b.add(box(W - 0.2, 0.12, 11.2), '#121417', {}, M(0, yb + 0.02, 0));
  wheels(b, [{ z: 3.55, r, w: 0.3, half: W / 2 - 0.2 }, { z: -3.35, r, w: 0.28, half: W / 2 - 0.18, dual: true }]);
  return b.build();
}

/** T5-N04 · a stretch limousine (7.2 m): long low body, six side windows, chrome trim, a roof antenna. */
export function buildLimo(): THREE.BufferGeometry {
  const b = new GeoBuilder('car', 0.22, 0.12);
  const W = 1.92, r = 0.34, zf = 3.6, zr = -3.6, yb = 0.28;
  const top = [[zf, yb], [zf + 0.06, 0.55], [zf - 0.05, 0.78], [zf - 1.05, 0.92], [zf - 1.7, 1.42], [zr + 1.0, 1.45], [zr + 0.45, 1.05], [zr + 0.05, 0.88], [zr, yb]];
  b.add(side(outline(top, yb, [[2.55, r], [-2.65, r]]), W, 0.05), '#ffffff', PAINT);
  b.add(box(W - 0.2, 0.05, 0.85), '#1a2230', GLASS, M(0, 1.18, zf - 1.42, 0.62));
  b.add(box(W - 0.24, 0.05, 0.6), '#1a2230', GLASS, M(0, 1.24, zr + 0.72, -0.72));
  for (const s of [-1, 1]) {
    for (let k = 0; k < 6; k++) b.add(box(0.04, 0.36, 0.78), '#1a2230', GLASS, M(s * (W / 2 + 0.006), 1.15, zf - 2.25 - k * 0.86));
    b.add(box(0.03, 0.06, 6.6), CHROME, {}, M(s * (W / 2 + 0.012), 0.92, -0.2));
    b.add(box(0.1, 0.12, 0.08), '#ffffff', PAINT, M(s * (W / 2 + 0.06), 1.0, zf - 1.45));
  }
  b.add(box(W * 0.55, 0.22, 0.05), CHROME, {}, M(0, 0.6, zf + 0.04));
  b.add(box(W + 0.02, 0.2, 0.16), TRIM, {}, M(0, 0.4, zf + 0.02));
  b.add(box(W + 0.02, 0.2, 0.16), TRIM, {}, M(0, 0.4, zr - 0.02));
  lampsFront(b, zf + 0.02, 0.66, W / 2 - 0.3, 0.32, 0.12);
  lampsRear(b, zr - 0.01, 0.74, W / 2 - 0.15, 0.24, 0.14);
  b.add(cyl(0.02, 0.02, 0.5, 4), '#30343a', {}, M(0, 1.7, zr + 1.4));
  b.add(box(W - 0.2, 0.1, 6.9), '#121417', {}, M(0, yb + 0.02, 0));
  wheels(b, [{ z: 2.55, r, w: 0.24, half: W / 2 - 0.14 }, { z: -2.65, r, w: 0.24, half: W / 2 - 0.14 }]);
  return b.build();
}

/** T5-N04 · a party bus (12 m): blacked-out glass, a chrome roof rail round an open deck, a disco-ball pod. */
export function buildPartyBus(): THREE.BufferGeometry {
  const b = new GeoBuilder('car', 0.3, 0.12);
  const W = 2.55, r = 0.5, zf = 6.0, zr = -6.0, yb = 0.42, H = 3.15;
  const top = [[zf, yb], [zf + 0.05, 0.9], [zf, 2.95], [zf - 0.2, H], [zr + 0.15, H], [zr, H - 0.1], [zr, yb]];
  b.add(side(outline(top, yb, [[3.55, r], [-3.35, r]]), W, 0.08), '#ffffff', PAINT);
  b.add(box(W - 0.2, 1.45, 0.05), '#10121a', GLASS, M(0, 2.0, zf + 0.02));
  for (const s of [-1, 1]) {
    b.add(box(0.05, 1.15, 10.4), '#10121a', GLASS, M(s * (W / 2 + 0.006), 2.15, -0.45));
    b.add(box(0.06, 0.1, 11.2), '#ff4fa3', LAMP, M(s * (W / 2 + 0.02), 0.62, 0));
    for (let z = -5.4; z <= 5.4; z += 1.8) b.add(cyl(0.04, 0.04, 0.9, 4), CHROME, {}, M(s * (W / 2 - 0.1), H + 0.45, z));
    b.add(box(0.06, 0.06, 11.0), CHROME, {}, M(s * (W / 2 - 0.1), H + 0.9, 0));
  }
  b.add(box(W - 0.3, 0.1, 10.6), '#2a2333', {}, M(0, H + 0.05, 0));
  b.add(cyl(0.45, 0.45, 0.1, 10), CHROME, {}, M(0, H + 0.15, 1.5));
  b.add(box(0.55, 0.55, 0.55), '#e8e8f0', GLASS, M(0, H + 0.6, 1.5));
  b.add(box(W + 0.02, 0.36, 0.2), TRIM, {}, M(0, 0.55, zf + 0.05));
  b.add(box(W + 0.02, 0.36, 0.2), TRIM, {}, M(0, 0.55, zr - 0.05));
  lampsFront(b, zf + 0.06, 0.92, W / 2 - 0.35, 0.36, 0.2);
  lampsRear(b, zr - 0.04, 1.0, W / 2 - 0.18, 0.2, 0.5);
  b.add(box(W - 0.2, 0.12, 11.2), '#121417', {}, M(0, yb + 0.02, 0));
  wheels(b, [{ z: 3.55, r, w: 0.3, half: W / 2 - 0.2 }, { z: -3.35, r, w: 0.28, half: W / 2 - 0.18, dual: true }]);
  return b.build();
}

export function buildBoxTruck(): THREE.BufferGeometry {
  const b = new GeoBuilder('car', 0.3, 0.12);
  const W = 2.35, r = 0.46, floor = 0.95, zf = 3.6;
  cab(b, zf, 2.2, W, 2.85, floor, -3.6);
  // cargo box (white, cream or paint)
  b.add(box(W + 0.05, 2.4, 5.1), '#f4f1ea', {}, M(0, floor + 0.15 + 1.2, -1.05));
  b.add(box(W + 0.08, 0.1, 5.15), '#ffffff', PAINT, M(0, floor + 0.15 + 2.38, -1.05));
  b.add(box(W + 0.08, 0.42, 5.15), '#ffffff', PAINT, M(0, floor + 0.38, -1.05)); // painted stripe
  b.add(box(W - 0.1, 2.25, 0.04), '#d8d4ca', {}, M(0, floor + 1.3, -3.62));
  b.add(box(0.03, 2.2, 0.03), '#8f8a80', {}, M(0, floor + 1.3, -3.65));
  lampsRear(b, -3.66, floor + 0.05, W / 2 - 0.2, 0.22, 0.2);
  b.add(box(W - 0.3, 0.2, 0.12), '#2f3338', {}, M(0, 0.62, -3.6));
  wheels(b, [{ z: 2.45, r, w: 0.3, half: W / 2 - 0.2 }, { z: -2.15, r, w: 0.28, half: W / 2 - 0.18, dual: true }]);
  return b.build();
}

function tractor(b: GeoBuilder, zf: number, W: number, r: number): void {
  const floor = 1.12;
  cab(b, zf, 2.5, W, 3.5, floor, zf - 6.2);
  b.add(box(W - 0.3, 0.12, 1.6), '#2b2f35', {}, M(0, 1.34, zf - 4.6)); // fifth wheel plate
}

function trailerWheels(zs: number[], r: number, W: number): Axle[] {
  return zs.map((z) => ({ z, r, w: 0.28, half: W / 2 - 0.18, dual: true }));
}

export function buildSemi(): THREE.BufferGeometry {
  const b = new GeoBuilder('car', 0.3, 0.12);
  const W = 2.55, r = 0.52, zf = 8.25;
  tractor(b, zf, W, r);
  // box trailer z ∈ [−8.25, 4.75]
  const z0 = 4.75, z1 = -8.25, yb = 1.3, H = 4.0;
  b.add(box(W, H - yb, z0 - z1), '#ffffff', PAINT, M(0, (yb + H) / 2, (z0 + z1) / 2));
  b.add(box(W + 0.03, 0.12, z0 - z1 + 0.02), '#d9d6cf', {}, M(0, H + 0.02, (z0 + z1) / 2));
  b.add(box(W + 0.03, 0.16, z0 - z1 + 0.02), '#3a3f46', {}, M(0, yb - 0.02, (z0 + z1) / 2));
  for (let z = z1 + 1.1; z < z0 - 0.5; z += 1.3) for (const s of [-1, 1]) b.add(box(0.03, H - yb - 0.2, 0.06), '#e6e2da', {}, M(s * (W / 2 + 0.01), (yb + H) / 2, z));
  b.add(box(W - 0.1, H - yb - 0.1, 0.04), '#cfcac0', {}, M(0, (yb + H) / 2, z1 - 0.02));
  lampsRear(b, z1 - 0.05, yb - 0.1, W / 2 - 0.22, 0.24, 0.2);
  b.add(box(W - 0.4, 0.3, 0.1), '#2f3338', {}, M(0, 0.7, z1 + 0.1)); // underride bar
  for (const s of [-1, 1]) b.add(box(0.06, 0.5, 5.5), '#9aa0a6', {}, M(s * (W / 2 - 0.05), yb - 0.35, -1.2)); // side skirts
  wheels(b, [{ z: zf - 1.45, r, w: 0.32, half: W / 2 - 0.2 }, ...trailerWheels([zf - 4.25, zf - 5.6, -5.6, -6.95], r, W)]);
  return b.build();
}

export function buildTanker(): THREE.BufferGeometry {
  const b = new GeoBuilder('car', 0.3, 0.12);
  const W = 2.55, r = 0.52, zf = 8.0;
  tractor(b, zf, W, r);
  const z0 = 4.4, z1 = -7.6, R = 1.18, y = 2.55;
  // tank: lathe barrel with domed ends, rotated to lie along Z (painted)
  const len = z0 - z1;
  const prof: number[][] = [[0, -len / 2 - 0.35], [R * 0.6, -len / 2 - 0.27], [R * 0.92, -len / 2 - 0.12], [R, -len / 2], [R, len / 2], [R * 0.92, len / 2 + 0.12], [R * 0.6, len / 2 + 0.27], [0, len / 2 + 0.35]];
  b.add(lathe(prof, 14, 50).rotateX(Math.PI / 2), '#ffffff', PAINT, M(0, y, (z0 + z1) / 2));
  for (const z of [z0 - 0.6, (z0 + z1) / 2, z1 + 0.6]) b.add(cylZ(R + 0.025, 0.14, 14), CHROME, {}, M(0, y, z));
  b.add(box(0.5, 0.06, len - 1), '#8a9096', {}, M(0, y + R + 0.05, (z0 + z1) / 2)); // catwalk
  for (const z of [z0 - 2, z1 + 2.5]) b.add(cyl(0.32, 0.32, 0.22, 10), CHROME, {}, M(0, y + R + 0.06, z)); // hatches
  b.add(box(W - 0.2, 0.25, len), '#2c3036', {}, M(0, y - R - 0.05, (z0 + z1) / 2));
  b.add(box(0.06, 1.6, 0.06), CHROME, {}, M(W / 2 - 0.25, y - 0.2, z1 - 0.3)); // ladder rails
  lampsRear(b, z1 - 0.42, 1.0, W / 2 - 0.22, 0.24, 0.2);
  b.add(box(W - 0.4, 0.3, 0.1), '#2f3338', {}, M(0, 0.72, z1 - 0.3));
  // hazard diamond plates
  for (const s of [-1, 1]) b.add(box(0.03, 0.5, 0.5), '#ff8f1f', {}, M(s * (R + 0.02), y, z1 + 1.2).multiply(M(0, 0, 0, Math.PI / 4)));
  wheels(b, [{ z: zf - 1.45, r, w: 0.32, half: W / 2 - 0.2 }, ...trailerWheels([zf - 4.25, zf - 5.6, -5.3, -6.65], r, W)]);
  return b.build();
}

/** Car carrier: tractor + two-deck trailer with 7 small cars baked on (colours baked: `carrierCars()` gives their
 * local poses for the spill). */
export const CARRIER_SLOTS: { z: number; y: number; pitch: number }[] = [
  { z: 7.6, y: 4.15, pitch: -0.08 }, // over the cab
  { z: 3.0, y: 3.15, pitch: 0.06 },
  { z: -1.6, y: 3.25, pitch: 0 },
  { z: -6.2, y: 3.05, pitch: -0.1 },
  { z: 3.2, y: 1.05, pitch: 0 },
  { z: -1.4, y: 0.95, pitch: 0 },
  { z: -6.0, y: 1.0, pitch: 0.04 },
];
export const CARRIER_COLORS = ['#ff7a6b', '#5cc8d6', '#ffe39a', '#f4f4f0', '#b8a6e8', '#2e3a55', '#9ee0c8'];

export function buildCarrier(farCar: THREE.BufferGeometry | null): THREE.BufferGeometry {
  const b = new GeoBuilder('car', 0.3, 0.12);
  const W = 2.55, r = 0.52, zf = 10.5;
  tractor(b, zf, W, r);
  const z0 = 5.2, z1 = -8.6;
  const steel = '#9097a0';
  // lower deck rails + upper deck frame
  b.add(box(W, 0.18, z0 - z1), '#3a3f46', {}, M(0, 0.62, (z0 + z1) / 2));
  for (const s of [-1, 1]) {
    b.add(box(0.12, 0.12, z0 - z1 + 4.6), steel, {}, M(s * (W / 2 - 0.05), 2.7, (z0 + z1) / 2 + 2.3)); // upper rails (reach over the cab)
    b.add(box(0.1, 0.1, z0 - z1), steel, {}, M(s * (W / 2 - 0.05), 1.0, (z0 + z1) / 2));
    for (let z = z1 + 0.3; z <= z0 + 0.1; z += 2.3) b.add(box(0.1, 2.2, 0.1), steel, {}, M(s * (W / 2 - 0.05), 1.65, z));
    b.add(box(0.1, 1.3, 0.1), steel, {}, M(s * (W / 2 - 0.05), 3.3, zf - 1.0)); // over-cab posts
  }
  b.add(box(W - 0.3, 0.06, z0 - z1 + 4.6), '#5b636c', {}, M(0, 2.62, (z0 + z1) / 2 + 2.3));
  // the cars (their own baked colours; far-car silhouette ×0.95) — the empty variant is what is left after a spill
  if (farCar) {
    CARRIER_SLOTS.forEach((sl, k) => {
      b.add(farCar, CARRIER_COLORS[k % CARRIER_COLORS.length], {}, M(0, sl.y, sl.z, sl.pitch, 0, 0, 0.95, 0.95, 0.95));
    });
  }
  lampsRear(b, z1 - 0.05, 0.9, W / 2 - 0.22, 0.24, 0.2);
  wheels(b, [{ z: zf - 1.45, r, w: 0.32, half: W / 2 - 0.2 }, ...trailerWheels([zf - 4.25, zf - 5.6, -6.3, -7.6], r, W)]);
  return b.build();
}

/** Taxi roof sign (merged onto a car geometry): butter lens that glows at night like a lamp. */
export function taxiSign(roofY: number, z: number): THREE.BufferGeometry {
  const b = new GeoBuilder('car', 0, 0);
  b.add(box(0.62, 0.2, 0.26), '#ffd34d', LAMP, M(0, roofY + 0.1, z));
  b.add(box(0.66, 0.04, 0.3), '#222222', {}, M(0, roofY + 0.01, z));
  return b.build();
}

// ───────────────────────────── far LOD silhouettes ─────────────────────────────

/** Far car (reference 4.3 × 1.8 × 1.42, ≈ 60 tris): body + cabin + lamp lenses + wheel blocks. */
export function buildFarCarLow(): THREE.BufferGeometry {
  const b = new GeoBuilder('car', 0, 0);
  const top = [[2.15, 0.28], [2.18, 0.62], [1.9, 0.74], [0.8, 0.84], [-1.75, 0.88], [-2.15, 0.82], [-2.15, 0.28]];
  b.add(side(top, 1.8, 0), '#ffffff', PAINT);
  b.add(side([[0.85, 0.82], [0.1, 1.38], [-1.0, 1.4], [-1.75, 0.86]], 1.56, 0), '#223040', GLASS);
  for (const s of [-1, 1]) {
    b.add(box(0.36, 0.12, 0.04), HEAD, LAMP, M(s * 0.6, 0.6, 2.18));
    b.add(box(0.4, 0.12, 0.04), TAIL, LAMP, M(s * 0.6, 0.7, -2.16));
  }
  b.add(box(1.86, 0.5, 0.66), TYRE, {}, M(0, 0.3, 1.35));
  b.add(box(1.86, 0.5, 0.66), TYRE, {}, M(0, 0.3, -1.3));
  return b.build();
}

/** Far box vehicle (reference L 1 × W 1 × H 1, scaled per kind; ≈ 40 tris): body, window band, lamps, wheels. */
export function buildFarBox(): THREE.BufferGeometry {
  const b = new GeoBuilder('car', 0, 0);
  b.add(box(1, 0.78, 1), '#ffffff', PAINT, M(0, 0.55, 0));
  b.add(box(1.01, 0.16, 0.94), '#223040', GLASS, M(0, 0.78, 0.01));
  b.add(box(0.98, 0.2, 0.012), '#223040', GLASS, M(0, 0.75, 0.5));
  for (const s of [-1, 1]) {
    b.add(box(0.14, 0.05, 0.01), HEAD, LAMP, M(s * 0.36, 0.24, 0.505));
    b.add(box(0.14, 0.06, 0.01), TAIL, LAMP, M(s * 0.36, 0.28, -0.505));
  }
  b.add(box(1.02, 0.16, 0.8), TYRE, {}, M(0, 0.1, 0));
  return b.build();
}
