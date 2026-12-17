import * as THREE from 'three';
import { GeoBuilder, METAL, DARK, MATTE, PAINT, type RGB, rgb, v3 } from './builder';
import { fusPoint, fusNormal, loftFuselage, type FusProfile } from './fuselage';
import { curve } from './builder';

/**
 * P07 · more aircraft: pieces for the procedural plane builder (design space, nose +Z, left +X):
 * float pontoons (seaplane floats, flying-boat tip floats), the cargo plane's rear loading ramp (a hinged surface on
 * the upswept tail), turboprop nacelles behind wing-mounted propellers.
 */

const STRUT: RGB = rgb(0x8d9096);

/**
 * A float pontoon lofted like a tiny fuselage: keel at yKeel, deck yKeel + h, half-width hw, from z0 (stern) to z1
 * (bow), centred on x. Top band `deck`, lower band `hull` (with a thin `stripe` at the chine).
 */
export function buildPontoon(
  b: GeoBuilder, x: number, yKeel: number, z0: number, z1: number, hw: number, h: number,
  colors: { deck: RGB; stripe: RGB; hull: RGB }, detail: 0 | 1 | 2,
): void {
  const L = z1 - z0;
  const yc = yKeel + h * 0.55;
  const u = (z: number) => (z - z0) / L; // 0 stern … 1 bow
  // bow rises (sheer), stern tapers to a step-less transom point
  const P: FusProfile = {
    zTail: z0,
    zNose: z1,
    w: (z) => hw * Math.pow(Math.max(0, Math.sin(Math.PI * Math.min(1, Math.max(0, u(z))))), 0.45),
    yTop: (z) => h * 0.45 - h * 0.25 * Math.pow(Math.max(0, u(z) - 0.75) / 0.25, 2),
    yBot: (z) => -h * 0.55 + h * 0.7 * Math.pow(Math.max(0, u(z) - 0.62) / 0.38, 1.6) + h * 0.35 * Math.pow(Math.max(0, 0.3 - u(z)) / 0.3, 1.4),
    n: curve([[z0, 2.0], [z0 + L * 0.5, 2.6], [z1, 2.0]]),
  };
  const ring = detail === 0 ? 18 : detail === 1 ? 10 : 6;
  const step = detail === 0 ? L / 14 : detail === 1 ? L / 7 : L / 3;
  b.push(new THREE.Matrix4().makeTranslation(x, yc, 0));
  loftFuselage(b, P, { bounds: [() => -0.15, () => -0.32], colors: [colors.deck, colors.stripe, colors.hull], rects: [] }, z0, z1, { ringSeg: ring, step, exact: false, win: false });
  b.pop();
}

/** Two-leg strut from a point on the body down to a float deck point (a pair of thin tubes, painted). */
export function buildStrutPair(b: GeoBuilder, top: THREE.Vector3, bottom: THREE.Vector3, r: number, spread: number, color: RGB = STRUT, detail: 0 | 1 | 2 = 0): void {
  b.set({ color, mat: PAINT });
  const seg = detail === 0 ? 8 : 4;
  for (const dz of [spread, -spread]) {
    b.push(new THREE.Matrix4());
    b.tube([top.clone().add(v3(0, 0, dz)), bottom.clone().add(v3(0, 0, dz * 0.4))], r, seg);
    b.pop();
  }
}

/**
 * Turboprop / radial nacelle behind a wing-mounted propeller (front = prop disc centre): cowl lathe aft along −Z,
 * a dark intake lip under the spinner and an exhaust stack on the outboard side.
 */
export function buildPropNacelle(b: GeoBuilder, front: THREE.Vector3, length: number, r: number, cowl: RGB, lip: RGB, detail: 0 | 1 | 2): void {
  const seg = detail === 0 ? 20 : detail === 1 ? 10 : 6;
  b.push(new THREE.Matrix4().makeTranslation(front.x, front.y, front.z));
  b.set({ color: lip, mat: METAL });
  b.lathe([[r * 0.62, -0.32], [r * 0.9, -0.12 - r * 0.25]], seg);
  b.set({ color: cowl, mat: PAINT });
  b.lathe([
    [r * 0.25, -length],
    [r * 0.62, -length * 0.82],
    [r * 0.95, -length * 0.5],
    [r, -length * 0.3],
    [r * 0.97, -0.12 - r * 0.6],
    [r * 0.9, -0.12 - r * 0.25],
  ], seg);
  if (detail < 2) {
    // chin intake (dark) + exhaust pipe on the outboard side
    b.set({ color: [0.04, 0.04, 0.05], mat: DARK });
    b.box(0, -r * 0.78, -0.5 - r * 0.3, r * 0.32, r * 0.14, r * 0.3);
    b.set({ color: rgb(0x5d5852), mat: METAL });
    const sx = Math.sign(front.x) || 1;
    b.cylinder(v3(sx * r * 0.82, r * 0.15, -length * 0.42), v3(sx * r * 0.95, r * 0.12, -length * 0.62), r * 0.14, r * 0.16, 6);
  }
  b.pop();
}

/**
 * The cargo plane's rear loading ramp: a hinged panel over the upswept belly from z0 (aft lip) to z1 (hinge, front),
 * θ within ±theta of the keel, built ON the skin (off) with a dark ribbed inner face and edge strips. The skin under it
 * is painted as the dark hold (a FusRect), so an open ramp shows the hold. Rotates aft-end-down about −X at the hinge.
 */
export function buildRamp(b: GeoBuilder, P: FusProfile, ramp: { z0: number; z1: number; theta: number }, color: RGB, surf: number, detail: 0 | 1): { pivot: THREE.Vector3; axis: THREE.Vector3 } {
  const nz = detail === 0 ? 10 : 4;
  const nt = detail === 0 ? 8 : 4;
  const off = 0.03;
  const grid: THREE.Vector3[][] = [];
  const norm: THREE.Vector3[][] = [];
  for (let i = 0; i <= nz; i++) {
    const z = ramp.z0 + ((ramp.z1 - ramp.z0) * i) / nz;
    const row: THREE.Vector3[] = [];
    const nrow: THREE.Vector3[] = [];
    for (let j = 0; j <= nt; j++) {
      const t = Math.PI - ramp.theta + (2 * ramp.theta * j) / nt;
      const n = fusNormal(P, z, t);
      row.push(fusPoint(P, z, t).addScaledVector(n, off));
      nrow.push(n);
    }
    grid.push(row);
    norm.push(nrow);
  }
  b.surf = surf;
  b.set({ color, mat: PAINT });
  for (let i = 0; i < nz; i++) {
    for (let j = 0; j < nt; j++) {
      const a = grid[i][j], c = grid[i][j + 1], d = grid[i + 1][j + 1], e = grid[i + 1][j];
      b.fquadF(a, c, d, e, norm[i][j]);
    }
  }
  // inner face: ribbed dark floor (the ramp you drive up)
  const sh = (p: THREE.Vector3, n: THREE.Vector3) => p.clone().addScaledVector(n, -0.09);
  for (let i = 0; i < nz; i++) {
    b.set({ color: i % 2 ? rgb(0x45484f) : rgb(0x34363d), mat: MATTE });
    for (let j = 0; j < nt; j++) {
      const a = grid[i][j], c = grid[i][j + 1], d = grid[i + 1][j + 1], e = grid[i + 1][j];
      b.fquadF(sh(a, norm[i][j]), sh(c, norm[i][j + 1]), sh(d, norm[i + 1][j + 1]), sh(e, norm[i + 1][j]), norm[i][j].clone().negate());
    }
  }
  // side edges + the aft lip
  b.set({ color: rgb(0x3b3e44), mat: METAL });
  for (const j of [0, nt]) {
    for (let i = 0; i < nz; i++) {
      const a = grid[i][j], c = grid[i + 1][j];
      b.fquadF(a, c, sh(c, norm[i + 1][j]), sh(a, norm[i][j]), v3(j === 0 ? 1 : -1, 0, 0));
    }
  }
  for (let j = 0; j < nt; j++) {
    const a = grid[0][j], c = grid[0][j + 1];
    b.fquadF(a, c, sh(c, norm[0][j + 1]), sh(a, norm[0][j]), v3(0, 0, -1));
  }
  // yellow-black loading chevrons on the lip (inner face)
  if (detail === 0) {
    for (let j = 0; j < nt; j++) {
      b.set({ color: j % 2 ? rgb(0xffd23a) : rgb(0x1c1d20), mat: PAINT });
      const a = grid[0][j], c = grid[0][j + 1], d = grid[1][j + 1], e = grid[1][j];
      const k = 0.28;
      const d2 = a.clone().lerp(e, k), c2 = c.clone().lerp(d, k);
      b.fquadF(sh(a, norm[0][j]).addScaledVector(norm[0][j], -0.005), sh(c, norm[0][j + 1]).addScaledVector(norm[0][j + 1], -0.005), sh(c2, norm[0][j + 1]).addScaledVector(norm[0][j + 1], -0.005), sh(d2, norm[0][j]).addScaledVector(norm[0][j], -0.005), norm[0][j].clone().negate());
    }
  }
  b.surf = 0;
  const h = fusPoint(P, ramp.z1, Math.PI);
  return { pivot: v3(0, h.y, ramp.z1), axis: v3(-1, 0, 0) };
}
