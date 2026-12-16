import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { MountFrame } from './types';

/**
 * V08 hardware geometry: merged, non-indexed, vertex-coloured (`color`) + `aPaint` (1 = tinted by the vehicle's
 * paint through instanceColor, 0 = its own colour). Built at the 1.8 m-wide reference car; pieces scale per vehicle.
 * Frames: +Z forward, +X = the vehicle's left, y up. Every piece's origin is its mount point / pivot (documented).
 */

const H = Math.PI / 2;
export const GUN = 0x3b4049, INK = 0x23272f, DARK = 0x2e323a, STEEL = 0xa9b0b8, CORAL = 0xff7a6b, BUTTER = 0xffe39a,
  MINT = 0x9ee0c8, RUST = 0x9a5f3c, AQUA = 0x5cc8d6, PAINT = 0xffffff, BRASS = 0xc8a050;

const _c = new THREE.Color();
const _m = new THREE.Matrix4();
const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);

/** One piece of a merged geometry: colour + paint flag, placed by translation / rotation (Euler XYZ). */
function part(geo: THREE.BufferGeometry, col: number, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0, paint = 0): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo;
  if (g !== geo) geo.dispose();
  if (g.getAttribute('uv')) g.deleteAttribute('uv');
  if (g.getAttribute('uv1')) g.deleteAttribute('uv1');
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  _m.compose(_p.set(x, y, z), _q.setFromEuler(_e.set(rx, ry, rz)), _s);
  g.applyMatrix4(_m);
  const n = g.attributes.position.count;
  _c.setHex(col);
  const cols = new Float32Array(n * 3);
  for (let i = 0; i < cols.length; i += 3) _c.toArray(cols, i);
  g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  g.setAttribute('aPaint', new THREE.BufferAttribute(new Float32Array(n).fill(paint), 1));
  return g;
}

const box = (w: number, h: number, d: number) => new THREE.BoxGeometry(w, h, d);
/** Cylinder along +Z (radius top = the +Z end). */
const tubeZ = (r0: number, r1: number, len: number, seg = 10) => new THREE.CylinderGeometry(r1, r0, len, seg).rotateX(H);
/** Cylinder along +X. */
const tubeX = (r: number, len: number, seg = 8) => new THREE.CylinderGeometry(r, r, len, seg).rotateZ(-H);

/**
 * A prism along X from a convex (z, y) polygon (counter-clockwise seen from +X), from x0 to x1: flat-shaded,
 * non-indexed, with normals.
 */
export function prismX(pts: readonly (readonly [number, number])[], x0: number, x1: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const tri = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number) => {
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l, ny /= l, nz /= l;
    pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    for (let k = 0; k < 3; k++) nor.push(nx, ny, nz);
  };
  const n = pts.length;
  // caps: +X side wound CCW seen from +X (z, y) → in (x, y, z) a CCW (y, z)... use the fan and fix the winding by normal
  for (let i = 1; i < n - 1; i++) {
    const a = pts[0], b = pts[i], c = pts[i + 1];
    tri(x1, a[1], a[0], x1, c[1], c[0], x1, b[1], b[0]);
    tri(x0, a[1], a[0], x0, b[1], b[0], x0, c[1], c[0]);
  }
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    tri(x0, a[1], a[0], x1, b[1], b[0], x1, a[1], a[0]);
    tri(x0, a[1], a[0], x0, b[1], b[0], x1, b[1], b[0]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  // make every face point out of the prism (the polygon's winding may be either way)
  const P = g.attributes.position.array as Float32Array;
  const Nn = g.attributes.normal.array as Float32Array;
  let cz = 0, cy = 0;
  for (const p of pts) (cz += p[0]), (cy += p[1]);
  cz /= n;
  cy /= n;
  const cx = (x0 + x1) / 2;
  for (let t = 0; t < P.length; t += 9) {
    const mx = (P[t] + P[t + 3] + P[t + 6]) / 3 - cx, my = (P[t + 1] + P[t + 4] + P[t + 7]) / 3 - cy, mz = (P[t + 2] + P[t + 5] + P[t + 8]) / 3 - cz;
    if (mx * Nn[t] + my * Nn[t + 1] + mz * Nn[t + 2] < 0) {
      // flip: swap vertices 1 and 2, negate the normal
      for (let k = 0; k < 3; k++) {
        const a = P[t + 3 + k];
        P[t + 3 + k] = P[t + 6 + k];
        P[t + 6 + k] = a;
      }
      for (let k = 0; k < 9; k++) Nn[t + k] = -Nn[t + k];
    }
  }
  return g;
}

function merged(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

// ─────────────────────────────── roof turret ───────────────────────────────
/** Turret base: origin on the roof surface centre. The head pivots at TURRET_PIVOT above it. */
export const TURRET_PIVOT = 0.3;
export function turretBaseGeo(): THREE.BufferGeometry {
  return merged([
    part(box(0.92, 0.05, 1.0), DARK, 0, 0.025, 0),
    part(box(0.06, 0.07, 1.02), INK, 0.46, 0.05, 0),
    part(box(0.06, 0.07, 1.02), INK, -0.46, 0.05, 0),
    part(box(0.1, 0.1, 0.12), STEEL, 0.46, 0.04, 0.42),
    part(box(0.1, 0.1, 0.12), STEEL, -0.46, 0.04, 0.42),
    part(box(0.1, 0.1, 0.12), STEEL, 0.46, 0.04, -0.42),
    part(box(0.1, 0.1, 0.12), STEEL, -0.46, 0.04, -0.42),
    part(new THREE.CylinderGeometry(0.34, 0.38, 0.12, 20), GUN, 0, 0.11, 0),
    part(new THREE.CylinderGeometry(0.39, 0.39, 0.025, 20), CORAL, 0, 0.065, 0),
    part(box(0.5, 0.012, 0.06), BUTTER, 0, 0.056, 0.47),
  ]);
}

/** Barrel muzzles in the head frame (x, y, z). */
export const TURRET_MUZZLE: readonly [number, number, number][] = [[0.1, 0, 1.24], [-0.1, 0, 1.24]];
/** Turret head: origin = the pivot (yaw about y, pitch about x); twin barrels along +Z. */
export function turretHeadGeo(): THREE.BufferGeometry {
  const parts = [
    part(box(0.54, 0.26, 0.62), PAINT, 0, 0, -0.06, 0, 0, 0, 1),
    part(box(0.44, 0.07, 0.5), PAINT, 0, 0.16, -0.09, 0, 0, 0, 1),
    part(box(0.006, 0.05, 0.5), CORAL, 0.272, 0.03, -0.06),
    part(box(0.006, 0.05, 0.5), CORAL, -0.272, 0.03, -0.06),
    part(box(0.42, 0.2, 0.1), INK, 0, 0, 0.27),
    part(box(0.12, 0.2, 0.32), BUTTER, 0.34, -0.02, -0.08),
    part(box(0.125, 0.035, 0.325), INK, 0.34, 0.03, -0.08),
    part(box(0.14, 0.1, 0.14), DARK, -0.16, 0.19, 0.04),
    part(tubeZ(0.034, 0.034, 0.03, 10), AQUA, -0.16, 0.19, 0.12),
    part(box(0.03, 0.3, 0.03), INK, -0.22, 0.28, -0.25),
  ];
  for (const [x] of TURRET_MUZZLE) {
    parts.push(part(tubeZ(0.036, 0.03, 0.92, 10), GUN, x, 0, 0.75));
    parts.push(part(tubeZ(0.052, 0.052, 0.36, 10), INK, x, 0, 0.5));
    parts.push(part(tubeZ(0.055, 0.055, 0.1, 10), DARK, x, 0, 1.18));
  }
  return merged(parts);
}

// ─────────────────────────────── hood guns ───────────────────────────────
/** Barrel origins on the cradle (x, y, z) and the muzzle along the barrel frame. */
export const HOOD_BARRELS: readonly [number, number, number][] = [[0.15, 0.14, -0.06], [-0.15, 0.14, -0.06]];
export const HOOD_MUZZLE_Z = 1.08;
/** The cradle on the hood: origin on the hood surface. */
export function hoodBaseGeo(): THREE.BufferGeometry {
  return merged([
    part(box(0.52, 0.04, 0.46), DARK, 0, 0.02, 0),
    part(box(0.05, 0.16, 0.36), GUN, 0.25, 0.1, 0.02),
    part(box(0.05, 0.16, 0.36), GUN, -0.25, 0.1, 0.02),
    part(tubeX(0.03, 0.55), STEEL, 0, 0.14, 0.1),
    part(box(0.34, 0.16, 0.2), BUTTER, 0, 0.1, -0.22),
    part(box(0.345, 0.03, 0.205), INK, 0, 0.12, -0.22),
    part(box(0.3, 0.012, 0.05), CORAL, 0, 0.045, 0.22),
  ]);
}
/** One gun: origin on its axis at the receiver's rear; barrel along +Z (recoil slides it along -Z). */
export function hoodBarrelGeo(): THREE.BufferGeometry {
  return merged([
    part(box(0.1, 0.12, 0.34), GUN, 0, 0, 0.12),
    part(box(0.04, 0.05, 0.2), BRASS, 0.06, 0.02, 0.1),
    part(tubeZ(0.028, 0.024, 0.72, 10), DARK, 0, 0, 0.65),
    part(tubeZ(0.043, 0.043, 0.38, 10), INK, 0, 0, 0.5),
    part(tubeZ(0.047, 0.047, 0.015, 10), STEEL, 0, 0, 0.36),
    part(tubeZ(0.047, 0.047, 0.015, 10), STEEL, 0, 0, 0.5),
    part(tubeZ(0.047, 0.047, 0.015, 10), STEEL, 0, 0, 0.64),
    part(tubeZ(0.03, 0.038, 0.08, 10), DARK, 0, 0, 1.04),
  ]);
}

// ─────────────────────────────── roof missile pod (AI carriers; the player's is X02's rack) ───────────────────────────────
/** Tube mouths of the 2 × 4 pod (x, y, z) in the pod frame: origin on the roof surface centre. */
export const POD_TUBES: readonly [number, number, number][] = (() => {
  const out: [number, number, number][] = [];
  for (const y of [0.3, 0.12]) for (const x of [-0.27, -0.09, 0.09, 0.27]) out.push([x, y, 0.56]);
  return out;
})();
export function podGeo(): THREE.BufferGeometry {
  const parts = [
    // pedestal + launcher box (painted), dark face plate, hazard band
    part(box(0.5, 0.06, 0.7), DARK, 0, 0.03, 0),
    part(box(0.82, 0.4, 1.06), PAINT, 0, 0.21, 0.02, 0, 0, 0, 1),
    part(box(0.84, 0.03, 1.08), INK, 0, 0.42, 0.02),
    part(box(0.8, 0.38, 0.03), INK, 0, 0.21, 0.55),
    part(box(0.006, 0.08, 0.9), CORAL, 0.413, 0.32, 0.02),
    part(box(0.006, 0.08, 0.9), CORAL, -0.413, 0.32, 0.02),
    part(box(0.006, 0.04, 0.9), BUTTER, 0.413, 0.26, 0.02),
    part(box(0.006, 0.04, 0.9), BUTTER, -0.413, 0.26, 0.02),
    part(box(0.12, 0.12, 0.3), GUN, 0, 0.47, -0.3),
  ];
  for (const [x, y, z] of POD_TUBES) {
    parts.push(part(tubeZ(0.07, 0.07, 0.05, 10), STEEL, x, y, z));
    parts.push(part(new THREE.ConeGeometry(0.05, 0.1, 8).rotateX(H), CORAL, x, y, z - 0.01));
  }
  return merged(parts);
}

// ─────────────────────────────── rear mine dropper ───────────────────────────────
/** Hatch hinge and the chute exit in the dropper frame (origin = rear bumper top centre at the rear face). */
export const DROP_HINGE: readonly [number, number, number] = [0, -0.2, -0.29];
export const DROP_EXIT: readonly [number, number, number] = [0, -0.36, -0.42];
export function dropBoxGeo(): THREE.BufferGeometry {
  const parts = [
    part(box(0.86, 0.4, 0.34), DARK, 0, -0.05, -0.13),
    part(box(0.006, 0.3, 0.26), PAINT, 0.433, -0.05, -0.13, 0, 0, 0, 1),
    part(box(0.006, 0.3, 0.26), PAINT, -0.433, -0.05, -0.13, 0, 0, 0, 1),
    part(box(0.8, 0.3, 0.012), BUTTER, 0, -0.0, -0.304),
    part(box(0.36, 0.12, 0.22), INK, 0, -0.27, -0.17),
    part(box(0.05, 0.05, 0.3), GUN, 0.36, -0.2, 0.02),
    part(box(0.05, 0.05, 0.3), GUN, -0.36, -0.2, 0.02),
  ];
  // hazard chevrons on the back plate
  for (const x of [-0.3, -0.1, 0.1, 0.3]) parts.push(part(box(0.07, 0.26, 0.012), INK, x, 0, -0.312, 0, 0, 0.5));
  // rivets
  for (const x of [-0.37, 0.37]) for (const y of [-0.13, 0.13]) parts.push(part(box(0.024, 0.024, 0.012), STEEL, x, y, -0.318));
  // a rack of three mines on top, ready to go
  for (const x of [-0.26, 0, 0.26]) {
    parts.push(part(new THREE.CylinderGeometry(0.115, 0.125, 0.05, 14), MINT, x, 0.175, -0.13));
    parts.push(part(new THREE.CylinderGeometry(0.028, 0.028, 0.022, 8), CORAL, x, 0.21, -0.13));
  }
  parts.push(part(box(0.84, 0.03, 0.05), INK, 0, 0.165, -0.27));
  return merged(parts);
}
/** The chute hatch: origin = its hinge (top edge), hangs down (-y); opens by rotating about +X (swings out back). */
export function dropHatchGeo(): THREE.BufferGeometry {
  return merged([
    part(box(0.38, 0.15, 0.025), GUN, 0, -0.075, -0.0125),
    part(box(0.3, 0.022, 0.006), BUTTER, 0, -0.06, -0.028),
    part(tubeX(0.016, 0.4, 6), STEEL, 0, 0, 0),
  ]);
}

// ─────────────────────────────── front: ram plough + spikes ───────────────────────────────
/**
 * Ram plough at the reference size: a solid steel wedge 2.2 m wide, its blade rising at PLOUGH_DEG from the lip
 * (z = PLOUGH_RUN + 0.05, y = PLOUGH_Y0) to the top edge at the bumper (z = 0.05, y = PLOUGH_Y0 + PLOUGH_RISE).
 * Origin = the ground under the front face. Scaled (x by width, y = z by the nose height) per vehicle: the angle stays.
 */
export const PLOUGH_DEG = 35;
export const PLOUGH_Y0 = 0.14;
export const PLOUGH_RISE = 0.6;
export const PLOUGH_RUN = PLOUGH_RISE / Math.tan((PLOUGH_DEG * Math.PI) / 180);
export const PLOUGH_W = 2.2;
/** The wedge's side profile (z, y), shared by the mesh and the collider. */
export function ploughProfile(): [number, number][] {
  const z0 = 0.05;
  return [[z0, PLOUGH_Y0], [z0 + PLOUGH_RUN, PLOUGH_Y0], [z0, PLOUGH_Y0 + PLOUGH_RISE]];
}
export function ploughGeo(): THREE.BufferGeometry {
  const hw = PLOUGH_W / 2;
  const prof = ploughProfile();
  const body = prismX(prof, -hw, hw);
  const a = (PLOUGH_DEG * Math.PI) / 180;
  const midZ = 0.05 + PLOUGH_RUN / 2, midY = PLOUGH_Y0 + PLOUGH_RISE / 2;
  const nY = Math.cos(a), nZ = Math.sin(a);
  const len = Math.sqrt(PLOUGH_RUN * PLOUGH_RUN + PLOUGH_RISE * PLOUGH_RISE);
  const parts = [part(body, GUN, 0, 0, 0)];
  // bright cutting lip, a top bar, struts back to the bumper
  parts.push(part(box(PLOUGH_W + 0.04, 0.05, 0.09), STEEL, 0, PLOUGH_Y0 + 0.02, 0.05 + PLOUGH_RUN - 0.02));
  parts.push(part(tubeX(0.045, PLOUGH_W + 0.06, 8), STEEL, 0, PLOUGH_Y0 + PLOUGH_RISE, 0.06));
  for (const x of [-0.55, 0.55]) parts.push(part(box(0.08, 0.08, 0.22), INK, x, PLOUGH_Y0 + PLOUGH_RISE * 0.55, -0.02));
  // hazard stripes laid on the slope (coral / butter), rivets along the top edge
  const stripes = [-0.84, -0.42, 0, 0.42, 0.84];
  for (let i = 0; i < stripes.length; i++) {
    parts.push(part(box(0.16, 0.012, len * 0.86), i % 2 ? BUTTER : CORAL, stripes[i], midY + nY * 0.008, midZ + nZ * 0.008, a, 0, 0));
  }
  for (let x = -hw + 0.12; x <= hw - 0.1; x += 0.22) {
    parts.push(part(box(0.03, 0.03, 0.03), DARK, x, PLOUGH_Y0 + PLOUGH_RISE - 0.04 + nY * 0.01, 0.05 + 0.06 + nZ * 0.01));
  }
  // welded ribs on the sides
  for (const x of [-hw - 0.005, hw + 0.005]) parts.push(part(box(0.012, 0.06, PLOUGH_RUN * 0.7), RUST, x, PLOUGH_Y0 + 0.12, 0.05 + PLOUGH_RUN * 0.4));
  return merged(parts);
}

/** Spike bar across the front bumper: origin = the front bumper centre at the front face. */
export function spikeBarGeo(): THREE.BufferGeometry {
  const parts = [
    part(box(1.9, 0.09, 0.09), GUN, 0, 0, 0.1),
    part(box(1.92, 0.025, 0.1), CORAL, 0, 0.055, 0.1),
    part(box(0.08, 0.16, 0.14), INK, 0.6, 0, 0.0),
    part(box(0.08, 0.16, 0.14), INK, -0.6, 0, 0.0),
  ];
  for (let i = 0; i < 7; i++) {
    const x = -0.81 + i * 0.27;
    parts.push(part(new THREE.ConeGeometry(0.045, 0.36, 8).rotateX(H), STEEL, x, 0, 0.33));
    parts.push(part(new THREE.CylinderGeometry(0.055, 0.055, 0.04, 8).rotateX(H), DARK, x, 0, 0.16));
  }
  return merged(parts);
}

/** A hub spike: origin = the wheel centre plane; the spike points along +X (rotated 180° about y on the right side). */
export function hubSpikeGeo(): THREE.BufferGeometry {
  return merged([
    part(new THREE.CylinderGeometry(0.15, 0.17, 0.06, 14).rotateZ(-H), GUN, 0.03, 0, 0),
    part(new THREE.CylinderGeometry(0.075, 0.09, 0.08, 10).rotateZ(-H), STEEL, 0.1, 0, 0),
    part(new THREE.ConeGeometry(0.06, 0.34, 10).rotateZ(-H), STEEL, 0.31, 0, 0),
    part(new THREE.CylinderGeometry(0.065, 0.065, 0.025, 10).rotateZ(-H), CORAL, 0.15, 0, 0),
  ]);
}

// ─────────────────────────────── armour (per vehicle shape) ───────────────────────────────
/**
 * Riveted plates over the side windows (two view slits each), a welded grille over the windscreen, slats over the
 * rear glass and steel plates on the doors. Built in the vehicle's root frame from its MountFrame.
 */
export function armourGeo(f: MountFrame): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const t = 0.03;
  const roofY = f.roof.y;
  const xs = f.halfW - f.inset * 0.6;
  // side windows: a trapezoid plate per side between the belt and the roof edge, view slits, rivets
  const zA = f.zCowl - 0.08, zB = f.zRG + 0.08;
  const zTa = f.zAT - 0.04, zTb = f.zRoofR + 0.04;
  if (zA - zB > 0.4 && roofY - f.belt > 0.2) {
    const yb = Math.min(f.belt, f.beltR) + 0.02, yt = roofY - 0.06;
    const prof: [number, number][] = [[zB, yb], [zA, yb], [Math.min(zA, zTa), yt], [Math.max(zB, zTb), yt]];
    for (const side of [1, -1]) {
      const x = side * xs;
      parts.push(part(prismX(prof, x - t / 2, x + t / 2), GUN, 0, 0, 0));
      const midY = (yb + yt) / 2;
      const slitL = (Math.min(zA, zTa) - Math.max(zB, zTb)) * 0.8;
      const slitZ = (Math.min(zA, zTa) + Math.max(zB, zTb)) / 2;
      for (const dy of [0.07, -0.05]) parts.push(part(box(0.008, 0.025, Math.max(0.1, slitL)), INK, x + side * (t / 2 + 0.002), midY + dy, slitZ));
      for (const z of [zB + 0.08, (zA + zB) / 2, zA - 0.08]) {
        for (const y of [yb + 0.05, yt - 0.05]) parts.push(part(box(0.012, 0.03, 0.03), STEEL, x + side * (t / 2 + 0.004), y, z));
      }
      parts.push(part(box(0.006, 0.035, Math.max(0.2, zA - zB) * 0.9), RUST, x + side * (t / 2 + 0.003), yb + 0.02, (zA + zB) / 2));
    }
  }
  // windscreen grille: a frame + vertical and horizontal bars on the windscreen slope
  const wz0 = f.zCowl, wy0 = f.belt + 0.03, wz1 = f.zAT, wy1 = roofY - 0.03;
  const wdz = wz1 - wz0, wdy = wy1 - wy0;
  const wlen = Math.sqrt(wdz * wdz + wdy * wdy);
  if (wlen > 0.25) {
    const tilt = Math.atan2(wdy, -wdz); // the bar's local +Y along the slope, toward the roof
    const ww = (f.halfW - f.inset) * 2 * 0.92;
    const mz = (wz0 + wz1) / 2, my = (wy0 + wy1) / 2;
    const nz = Math.sin(tilt), ny = Math.cos(tilt); // out of the glass
    const off = 0.035;
    for (let i = 0; i <= 6; i++) {
      const x = -ww / 2 + (ww * i) / 6;
      parts.push(part(box(0.03, wlen, 0.03), i === 0 || i === 6 ? GUN : DARK, x, my + ny * off, mz + nz * off, tilt - H, 0, 0));
    }
    for (const k of [0.04, 0.5, 0.96]) {
      const z = wz0 + wdz * k, y = wy0 + wdy * k;
      parts.push(part(box(ww + 0.04, 0.035, 0.035), k === 0.5 ? DARK : GUN, 0, y + ny * (off + 0.01), z + nz * (off + 0.01), tilt - H, 0, 0));
    }
  }
  // rear glass slats
  const rz0 = f.zRoofR, ry0 = roofY - 0.04, rz1 = f.zRG, ry1 = f.beltR + 0.03;
  const rdz = rz1 - rz0, rdy = ry1 - ry0;
  const rlen = Math.sqrt(rdz * rdz + rdy * rdy);
  if (rlen > 0.2) {
    const rw = (f.halfW - f.inset) * 2 * 0.9;
    for (let i = 0; i < 4; i++) {
      const k = 0.15 + i * 0.23;
      const z = rz0 + rdz * k, y = ry0 + rdy * k;
      const ang = Math.atan2(-rdy, -rdz);
      parts.push(part(box(rw, 0.035, rlen * 0.17), i % 2 ? GUN : RUST, 0, y + 0.03, z - 0.02, ang, 0, 0));
    }
  }
  // door plates: low on the sides over the door zone (or the middle third of the body)
  let dF = f.doorF, dR = f.doorR;
  if (!Number.isFinite(dF) || !Number.isFinite(dR) || dF - dR < 0.4) {
    dF = f.zf - (f.zf - f.zr) * 0.33;
    dR = f.zr + (f.zf - f.zr) * 0.33;
  }
  const py0 = Math.max(f.bottom + 0.12, 0.25), py1 = Math.min(f.belt, f.beltR) - 0.04;
  if (py1 - py0 > 0.15) {
    for (const side of [1, -1]) {
      const x = side * (f.halfW + 0.012);
      parts.push(part(box(0.022, py1 - py0, dF - dR), GUN, x, (py0 + py1) / 2, (dF + dR) / 2));
      parts.push(part(box(0.026, 0.04, dF - dR + 0.02), STEEL, x, py1 - 0.02, (dF + dR) / 2));
      for (let z = dR + 0.08; z <= dF - 0.06; z += 0.22) {
        parts.push(part(box(0.03, 0.03, 0.03), DARK, x + side * 0.012, py0 + 0.05, z));
        parts.push(part(box(0.03, 0.03, 0.03), DARK, x + side * 0.012, py1 - 0.08, z));
      }
      parts.push(part(box(0.026, 0.12, 0.16), RUST, x, (py0 + py1) / 2 - 0.03, dR + (dF - dR) * 0.35, 0, 0, 0.12));
    }
  }
  if (!parts.length) parts.push(part(box(0.01, 0.01, 0.01), GUN, 0, -10, 0));
  return merged(parts);
}
