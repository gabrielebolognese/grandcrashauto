import * as THREE from 'three';
import { DARK, GLASS, GeoBuilder, MATTE, METAL, PAINT, RUBBER, VAR, mix, rgb, type Mat, type RGB } from '../../plane/models/builder';
import { PART, type HeliTypeId } from './types';
import { HELI_SPECS } from './config';

/**
 * P05 · three original helicopters, built in code with the plane GeoBuilder so they draw with the ONE shared plane
 * program (createPlaneMaterials): the whole airframe incl. rotors is a single mesh. Rotors, tail rotor, chin turret,
 * searchlight, camera ball and the Atlas ramp are plane-shader "surfaces" (aFx.x) rotated in the vertex shader by
 * per-instance uniforms (0 extra draw calls); blades hide under the blur disc (VAR.blades ↔ uFlags.w), shed blades
 * leave stubs (VAR.damaged(1)), a lost tail rotor / boom hides them (VAR.intact(2) / intact(3)). Root = centre of
 * mass, nose +Z, up +Y, left +X (CLAUDE.md conventions).
 */

/** Plane-shader surface ids used by the helis. */
export const SURF = { main: 1, tail: 2, aft: 3, ramp: 4, turret: 5, gun: 6, light: 7, camball: 8 } as const;
/** Variant codes: blades (hidden under the blur disc / when shed), stubs, tail rotor, boom. */
const V_BLADES = VAR.blades;
const V_STUBS = VAR.damaged(1);
const V_TAILROTOR = VAR.intact(2);
const V_BOOM = VAR.intact(3);
const V_BOOMSTUB = VAR.damaged(3);

export interface RotorDef {
  /** hub (root space) */
  hub: THREE.Vector3;
  /** spin axis (root space, unit) */
  axis: THREE.Vector3;
  r: number;
  blades: number;
  surf: number;
  /** +1 = counter-clockwise seen from above (+Y), −1 = clockwise */
  dir: 1 | -1;
  /** blade phase offset (rad) */
  phase: number;
  chord: number;
}

export interface ColliderDef {
  part: number;
  c: THREE.Vector3;
  h: THREE.Vector3;
  friction?: number;
}

export interface MountDef {
  name: string;
  local: THREE.Vector3;
  dir: THREE.Vector3;
  store?: string;
}

export interface HeliModel {
  type: HeliTypeId;
  geo: THREE.BufferGeometry;
  tris: number;
  /** main rotor(s): Mantis / Skyline 1, Atlas 2 */
  rotors: RotorDef[];
  /** anti-torque rotor (Atlas: none) */
  tail: RotorDef | null;
  colliders: ColliderDef[];
  mounts: MountDef[];
  /** lowest point (skid / wheel bottom), root y */
  bottomY: number;
  /** top of the rotor hub, root y */
  topY: number;
  /** nose / tail z */
  noseZ: number;
  tailZ: number;
  halfW: number;
  inertia: THREE.Vector3;
  /** cockpit eye (pilot seat) */
  eye: THREE.Vector3;
  /** chin turret pivot (Mantis) + barrel length */
  turret: { pivot: THREE.Vector3; len: number } | null;
  /** searchlight pivot (Skyline) */
  light: THREE.Vector3 | null;
  /** camera ball pivot (Skyline) */
  camball: THREE.Vector3 | null;
  /** ramp hinge + open angle (Atlas) */
  ramp: { hinge: THREE.Vector3; open: number; len: number } | null;
  /** boom section that flies off when the boom is lost (debris box) */
  boomCut: { c: THREE.Vector3; h: THREE.Vector3 } | null;
  /** body paint (debris colour) */
  paint: number;
  /** door (exit / board point) */
  door: THREE.Vector3;
}

// ─────────────────────────────── shape helpers ───────────────────────────────

interface Sec {
  z: number;
  hw: number;
  top: number;
  bot: number;
  /** superellipse exponent (2 = ellipse, 4 = boxy) */
  n?: number;
  /** x offset of the section centre */
  x?: number;
}

type Paint = (x: number, y: number, z: number) => RGB | null;

/**
 * Lofted superellipse sections along +Z (sorted). Smooth normals from the grid. `paint` overrides the vertex colour
 * (stripes, glass bands). Caps: flat fans at the first / last ring.
 */
function loft(b: GeoBuilder, secs: Sec[], seg: number, o: { capA?: boolean; capB?: boolean; paint?: Paint; mat?: (x: number, y: number, z: number) => Mat | null } = {}): void {
  const S = [...secs].sort((a, c) => a.z - c.z);
  const ns = S.length;
  const cols = seg + 1;
  const P: THREE.Vector3[] = [];
  const mids: number[] = [];
  for (const s of S) {
    const e = 2 / (s.n ?? 2.4);
    const mid = (s.top + s.bot) / 2;
    const hh = (s.top - s.bot) / 2;
    mids.push(mid);
    for (let j = 0; j <= seg; j++) {
      const t = (j / seg) * Math.PI * 2;
      const c = Math.cos(t);
      const sn = Math.sin(t);
      P.push(new THREE.Vector3((s.x ?? 0) + s.hw * Math.sign(c) * Math.pow(Math.abs(c), e), mid + hh * Math.sign(sn) * Math.pow(Math.abs(sn), e), s.z));
    }
  }
  const base = b.count;
  const du = new THREE.Vector3();
  const dv = new THREE.Vector3();
  const nn = new THREE.Vector3();
  const col0 = b.color;
  const mat0 = b.mat;
  for (let i = 0; i < ns; i++) {
    for (let j = 0; j <= seg; j++) {
      const jm = j === 0 ? seg - 1 : j - 1;
      const jp = j === seg ? 1 : j + 1;
      du.subVectors(P[i * cols + jp], P[i * cols + jm]);
      dv.subVectors(P[Math.min(ns - 1, i + 1) * cols + j], P[Math.max(0, i - 1) * cols + j]);
      nn.crossVectors(du, dv);
      const p = P[i * cols + j];
      if (nn.lengthSq() < 1e-12) {
        nn.set(p.x - (S[i].x ?? 0), p.y - mids[i], 0);
        if (nn.lengthSq() < 1e-12) nn.set(0, 0, i === 0 ? -1 : 1);
      }
      nn.normalize();
      if (o.paint) b.color = o.paint(p.x, p.y, p.z) ?? col0;
      if (o.mat) b.mat = o.mat(p.x, p.y, p.z) ?? mat0;
      b.vtx(p.x, p.y, p.z, nn.x, nn.y, nn.z);
    }
  }
  b.color = col0;
  b.mat = mat0;
  for (let i = 0; i < ns - 1; i++) {
    for (let j = 0; j < seg; j++) {
      const a = base + i * cols + j;
      b.quad(a, a + 1, a + cols + 1, a + cols);
    }
  }
  const cap = (i: number, front: boolean) => {
    const pts: THREE.Vector3[] = [];
    for (let j = 0; j < seg; j++) pts.push(P[i * cols + j]);
    if (!front) pts.reverse();
    b.poly(pts, new THREE.Vector3(0, 0, front ? 1 : -1));
  };
  if (o.capA && S[0].hw > 0.02) cap(0, false);
  if (o.capB && S[ns - 1].hw > 0.02) cap(ns - 1, true);
}

/** A flat plate in the Y-Z plane (fins), outline [z, y][] CCW seen from +X, thickness th, centred at x. */
function slabYZ(b: GeoBuilder, pts0: [number, number][], x: number, th: number): void {
  // CCW seen from +X means CCW in (−z, y)
  const pts = area2(pts0.map(([z, y]) => [-z, y] as [number, number])) < 0 ? [...pts0].reverse() : pts0;
  const L = pts.map(([z, y]) => new THREE.Vector3(x + th / 2, y, z));
  const R = pts.map(([z, y]) => new THREE.Vector3(x - th / 2, y, z));
  b.poly(L, new THREE.Vector3(1, 0, 0));
  b.poly([...R].reverse(), new THREE.Vector3(-1, 0, 0));
  for (let i = 0; i < pts.length; i++) {
    const k = (i + 1) % pts.length;
    b.fquadF(L[i], L[k], R[k], R[i], edgeOut(L, i, k, 'yz'));
  }
}

/** A flat plate in the X-Z plane (wings, stabilisers), outline [x, z][], thickness th, centred at y. */
function slabXZ(b: GeoBuilder, pts: [number, number][], y: number, th: number): void {
  const T = pts.map(([x, z]) => new THREE.Vector3(x, y + th / 2, z));
  const B = pts.map(([x, z]) => new THREE.Vector3(x, y - th / 2, z));
  // winding: CCW seen from +Y
  const ccw = area2(pts) > 0;
  b.poly(ccw ? [...T].reverse() : T, new THREE.Vector3(0, 1, 0));
  b.poly(ccw ? B : [...B].reverse(), new THREE.Vector3(0, -1, 0));
  for (let i = 0; i < pts.length; i++) {
    const k = (i + 1) % pts.length;
    b.fquadF(T[i], T[k], B[k], B[i], edgeOut(T, i, k, 'xz'));
  }
}

function area2(p: [number, number][]): number {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const k = (i + 1) % p.length;
    a += p[i][0] * p[k][1] - p[k][0] * p[i][1];
  }
  return a;
}

/** Outward direction of edge i→k of a planar outline (away from its centroid). */
function edgeOut(pts: THREE.Vector3[], i: number, k: number, plane: 'yz' | 'xz'): THREE.Vector3 {
  const c = new THREE.Vector3();
  for (const p of pts) c.add(p);
  c.multiplyScalar(1 / pts.length);
  const m = new THREE.Vector3().addVectors(pts[i], pts[k]).multiplyScalar(0.5).sub(c);
  if (plane === 'yz') m.x = 0;
  else m.y = 0;
  return m.lengthSq() > 1e-9 ? m.normalize() : new THREE.Vector3(0, 1, 0);
}

/** Box with a rotation (radians, YXZ) around its own centre. */
function rbox(b: GeoBuilder, c: THREE.Vector3, h: THREE.Vector3, rx = 0, ry = 0, rz = 0): void {
  const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rx, ry, rz, 'YXZ')).setPosition(c);
  b.push(m);
  b.box(0, 0, 0, h.x, h.y, h.z);
  b.pop();
}

function sphere(b: GeoBuilder, c: THREE.Vector3, r: number, seg = 12, squashY = 1): void {
  const prof: [number, number][] = [];
  const n = Math.max(4, Math.round(seg / 2));
  for (let i = 0; i <= n; i++) {
    const a = -Math.PI / 2 + (i / n) * Math.PI;
    prof.push([Math.max(1e-3, Math.cos(a) * r), Math.sin(a) * r]);
  }
  // lathe around Z: rotate so the poles are on Y
  const m = new THREE.Matrix4().makeRotationX(-Math.PI / 2).premultiply(new THREE.Matrix4().makeScale(1, squashY, 1)).setPosition(c);
  b.push(m);
  b.lathe(prof, seg);
  b.pop();
}

const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

/** Rotor blades on surface `surf` around `hub` (axis +Y): n blades from r0 to r, + their shed stubs. */
function mainBlades(b: GeoBuilder, R: RotorDef, colBlade: RGB, colTip: RGB): void {
  const { hub, r, blades, surf, phase, chord } = R;
  b.surf = surf;
  b.part = PART.mainRotor;
  const r0 = Math.max(0.3, r * 0.05);
  for (let k = 0; k < blades; k++) {
    const a = phase + (k / blades) * Math.PI * 2;
    const m = new THREE.Matrix4().makeRotationY(a).setPosition(hub);
    b.push(m);
    // full blade (hidden under the blur disc / when shed) with painted tips
    b.variant = V_BLADES;
    b.set({ color: colBlade, mat: MATTE });
    const tip = r * 0.92;
    b.box(0, 0.02, (r0 + tip) / 2, chord / 2, 0.045, (tip - r0) / 2);
    b.set({ color: colTip });
    b.box(0, 0.02, (tip + r) / 2, chord / 2, 0.045, (r - tip) / 2);
    // stub left on the hub when the blades shear
    b.variant = V_STUBS;
    b.set({ color: colBlade });
    b.push(new THREE.Matrix4().makeRotationX(0.35 * (k % 2 ? 1 : -1)));
    b.box(0, 0, r0 + 0.35, chord / 2, 0.05, 0.35);
    b.pop();
    b.pop();
  }
  b.variant = 0;
  // hub + grips (spin with the rotor, always visible)
  b.set({ color: rgb(0x3a3d44), mat: METAL });
  b.cylinder(v(hub.x, hub.y - 0.14, hub.z), v(hub.x, hub.y + 0.16, hub.z), r0 * 0.9, r0 * 0.75, 10);
  for (let k = 0; k < blades; k++) {
    const a = phase + (k / blades) * Math.PI * 2;
    b.push(new THREE.Matrix4().makeRotationY(a).setPosition(hub));
    b.box(0, 0.02, r0 * 0.95, chord * 0.32, 0.07, r0 * 0.4);
    b.pop();
  }
  b.surf = 0;
}

/** Tail rotor (axis X) on surface SURF.tail: blades + hub, hidden when the tail rotor is lost (stub shown). */
function tailBlades(b: GeoBuilder, T: RotorDef, col: RGB): void {
  b.surf = T.surf;
  b.part = PART.tailRotor;
  b.variant = V_TAILROTOR;
  b.set({ color: col, mat: MATTE });
  for (let k = 0; k < T.blades; k++) {
    const a = T.phase + (k / T.blades) * Math.PI * 2;
    b.push(new THREE.Matrix4().makeRotationX(a).setPosition(T.hub));
    b.box(0, T.r * 0.55, 0, 0.04, T.r * 0.45, T.chord / 2);
    b.pop();
  }
  b.set({ color: rgb(0x3a3d44), mat: METAL });
  b.cylinder(v(T.hub.x - 0.1, T.hub.y, T.hub.z), v(T.hub.x + 0.12, T.hub.y, T.hub.z), 0.14, 0.1, 8);
  b.variant = 0;
  b.surf = 0;
}

/** Skid gear: two tubes + cross tubes (part gear). */
function skids(b: GeoBuilder, x: number, y: number, z0: number, z1: number, crossZ: number[], bodyX: number, bodyY: number, col: RGB): void {
  b.part = PART.gear;
  b.set({ color: col, mat: METAL });
  const r = 0.065;
  for (const s of [1, -1]) {
    b.tube([v(s * x, y, z0), v(s * x, y, z1 - 0.35), v(s * x, y + 0.12, z1), v(s * x, y + 0.32, z1 + 0.22)], r, 6);
    for (const cz of crossZ) b.tube([v(s * bodyX, bodyY, cz + 0.08), v(s * (x * 0.9), y + 0.35, cz), v(s * x, y, cz - 0.05)], r * 0.9, 6);
  }
}

// ─────────────────────────────── Mantis AH-6 ───────────────────────────────

function buildMantis(): HeliModel {
  const b = new GeoBuilder();
  const sand = rgb(0xb3a77a);
  const sandD = rgb(0x8c8462);
  const coral = rgb(0xff7a6b);
  const glass = rgb(0x22344a);
  const dark = rgb(0x2c2f36);
  const metal = rgb(0x6b6f78);
  const stripe: Paint = (_x, y, z) => (z > -3.4 && y > -0.42 && y < -0.2 ? coral : y < -0.85 ? sandD : null);

  // fuselage (cabin)
  b.part = PART.cabin;
  b.set({ color: sand, mat: PAINT });
  loft(b, [
    { z: -3.6, hw: 0.4, top: 0.62, bot: -0.1, n: 2.3 },
    { z: -2.4, hw: 0.66, top: 0.86, bot: -0.72, n: 2.6 },
    { z: -1.0, hw: 0.82, top: 1.02, bot: -1.0, n: 2.8 },
    { z: 0.6, hw: 0.82, top: 1.0, bot: -1.08, n: 2.8 },
    { z: 1.9, hw: 0.66, top: 0.62, bot: -1.1, n: 2.6 },
    { z: 3.2, hw: 0.58, top: 0.22, bot: -1.02, n: 2.5 },
    { z: 4.1, hw: 0.44, top: -0.04, bot: -0.86, n: 2.4 },
    { z: 4.7, hw: 0.2, top: -0.22, bot: -0.62, n: 2.2 },
    { z: 4.95, hw: 0.04, top: -0.38, bot: -0.46, n: 2 },
  ], 28, { paint: stripe });
  // stepped tandem canopy
  b.set({ color: glass, mat: GLASS });
  loft(b, [
    { z: 0.45, hw: 0.5, top: 1.12, bot: 0.6, n: 2.2 },
    { z: 1.1, hw: 0.58, top: 1.3, bot: 0.5, n: 2.4 },
    { z: 1.9, hw: 0.56, top: 1.24, bot: 0.38, n: 2.4 },
    { z: 2.05, hw: 0.55, top: 0.88, bot: 0.25, n: 2.4 },
    { z: 2.75, hw: 0.54, top: 0.9, bot: 0.05, n: 2.4 },
    { z: 3.5, hw: 0.48, top: 0.62, bot: -0.08, n: 2.3 },
    { z: 4.2, hw: 0.32, top: 0.1, bot: -0.22, n: 2.2 },
  ], 20, { capA: true });
  // canopy frames
  b.set({ color: dark, mat: DARK });
  rbox(b, v(0, 1.27, 1.98), v(0.6, 0.03, 0.04));
  rbox(b, v(0, 0.93, 3.25), v(0.53, 0.03, 0.04));
  rbox(b, v(0, 1.3, 1.2), v(0.025, 0.03, 0.75));
  // engines + fairing (engine part)
  b.part = PART.engine;
  b.set({ color: sand, mat: PAINT });
  loft(b, [
    { z: -1.9, hw: 0.4, top: 1.3, bot: 0.8, n: 2.6 },
    { z: -0.6, hw: 0.56, top: 1.32, bot: 0.8, n: 3 },
    { z: 0.7, hw: 0.5, top: 1.24, bot: 0.8, n: 3 },
    { z: 1.2, hw: 0.3, top: 1.05, bot: 0.85, n: 2.4 },
  ], 16, { capA: true });
  for (const s of [1, -1]) {
    b.set({ color: sand, mat: PAINT });
    b.cylinder(v(s * 0.8, 0.98, 0.85), v(s * 0.8, 0.98, -1.75), 0.36, 0.3, 14);
    b.set({ color: dark, mat: DARK });
    b.cylinder(v(s * 0.8, 0.98, 0.84), v(s * 0.8, 0.98, 0.9), 0.31, 0.29, 12);
    b.set({ color: metal, mat: METAL });
    b.cylinder(v(s * 0.88, 1.02, -1.7), v(s * 1.18, 1.12, -2.3), 0.2, 0.22, 10);
    b.set({ color: rgb(0x141518), mat: DARK });
    b.cylinder(v(s * 1.17, 1.12, -2.28), v(s * 1.19, 1.12, -2.32), 0.17, 0.19, 10, false);
  }
  // mast
  b.set({ color: dark, mat: METAL });
  b.cylinder(v(0, 1.25, 0.25), v(0, 2.02, 0.25), 0.17, 0.14, 10);
  // tail boom (variant: hidden when the boom is shot off; a torn stub shows instead)
  b.part = PART.tailBoom;
  b.variant = V_BOOM;
  b.set({ color: sand, mat: PAINT });
  loft(b, [
    { z: -9.35, hw: 0.15, top: 0.58, bot: 0.24, n: 2.2 },
    { z: -6.5, hw: 0.24, top: 0.62, bot: 0.08, n: 2.4 },
    { z: -3.55, hw: 0.39, top: 0.6, bot: -0.08, n: 2.3 },
  ], 14, { capA: true, paint: (_x, y, z) => (z < -6.8 && z > -7.6 && y > 0.2 ? coral : null) });
  // fin + tail plane + tail-rotor gearbox
  slabYZ(b, [[-8.55, 0.45], [-9.45, 2.15], [-9.95, 2.2], [-9.55, 0.4]], 0, 0.13);
  slabXZ(b, [[1.3, -7.85], [1.25, -8.35], [-1.25, -8.35], [-1.3, -7.85]], 0.5, 0.08);
  b.set({ color: coral, mat: PAINT });
  slabYZ(b, [[-9.33, 1.85], [-9.45, 2.15], [-9.95, 2.2], [-9.86, 1.92]], 0, 0.14);
  b.set({ color: dark, mat: METAL });
  b.cylinder(v(0.05, 1.55, -9.55), v(0.28, 1.55, -9.55), 0.14, 0.12, 8);
  b.variant = V_BOOMSTUB;
  b.set({ color: rgb(0x2b2622), mat: DARK });
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2;
    rbox(b, v(Math.cos(a) * 0.28, 0.26 + Math.sin(a) * 0.28, -3.75), v(0.08, 0.08, 0.22), Math.sin(a) * 0.5, 0, a);
  }
  b.variant = 0;
  // stub wings + stores
  for (const s of [1, -1] as const) {
    b.part = s > 0 ? PART.stubL : PART.stubR;
    b.set({ color: sand, mat: PAINT });
    slabXZ(b, [[s * 0.7, 0.45], [s * 2.55, 0.05], [s * 2.55, -0.72], [s * 0.7, -0.95]], -0.25, 0.14);
    // pylons
    b.set({ color: sandD, mat: PAINT });
    rbox(b, v(s * 1.6, -0.42, -0.15), v(0.07, 0.14, 0.45));
    rbox(b, v(s * 2.35, -0.42, -0.2), v(0.06, 0.13, 0.4));
    // rocket pod
    b.set({ color: rgb(0x5d6046), mat: MATTE });
    b.cylinder(v(s * 1.6, -0.68, -1.05), v(s * 1.6, -0.68, 1.0), 0.27, 0.27, 12);
    b.set({ color: dark, mat: DARK });
    b.cylinder(v(s * 1.6, -0.68, 0.99), v(s * 1.6, -0.68, 1.02), 0.24, 0.22, 12);
    b.set({ color: coral, mat: PAINT });
    b.cylinder(v(s * 1.6, -0.68, 0.7), v(s * 1.6, -0.68, 0.82), 0.275, 0.275, 12, false);
    // ATGM rack (2 tubes stacked)
    for (const ty of [-0.6, -0.82]) {
      b.set({ color: rgb(0x4f5340), mat: MATTE });
      b.cylinder(v(s * 2.35, ty, -0.85), v(s * 2.35, ty, 0.85), 0.1, 0.1, 10);
      b.set({ color: rgb(0xd9d2c5), mat: PAINT });
      b.cylinder(v(s * 2.35, ty, 0.85), v(s * 2.35, ty, 0.97), 0.09, 0.05, 10);
    }
  }
  // chin turret: ball (yaw) + barrel (yaw + pitch)
  const tp = v(0, -1.18, 3.75);
  b.part = PART.turret;
  b.surf = SURF.turret;
  b.set({ color: rgb(0x4a4c46), mat: METAL });
  sphere(b, tp, 0.34, 12, 0.85);
  b.surf = SURF.gun;
  b.set({ color: rgb(0x2a2b2e), mat: METAL });
  b.cylinder(v(tp.x, tp.y - 0.02, tp.z + 0.15), v(tp.x, tp.y - 0.02, tp.z + 0.75), 0.11, 0.1, 10);
  b.cylinder(v(tp.x, tp.y - 0.02, tp.z + 0.75), v(tp.x, tp.y - 0.02, tp.z + 1.55), 0.045, 0.045, 8);
  b.cylinder(v(tp.x, tp.y - 0.02, tp.z + 1.5), v(tp.x, tp.y - 0.02, tp.z + 1.62), 0.07, 0.065, 8);
  b.surf = 0;
  // sensor nose
  b.part = PART.cabin;
  b.set({ color: rgb(0x3c3e44), mat: METAL });
  sphere(b, v(0, -0.62, 4.82), 0.24, 10);
  b.set({ color: rgb(0x111318), mat: GLASS });
  sphere(b, v(0, -0.62, 5.02), 0.1, 8);
  // skids
  skids(b, 1.15, -1.8, -1.6, 2.35, [1.25, -0.95], 0.62, -0.85, rgb(0x55585e));
  // rotors
  const main: RotorDef = { hub: v(0, 2.1, 0.25), axis: v(0, 1, 0), r: HELI_SPECS.mantis.rotorD / 2, blades: 4, surf: SURF.main, dir: 1, phase: 0.3, chord: 0.52 };
  mainBlades(b, main, rgb(0x2f3136), coral);
  const tail: RotorDef = { hub: v(0.36, 1.55, -9.55), axis: v(1, 0, 0), r: 1.35, blades: 4, surf: SURF.tail, dir: 1, phase: 0.4, chord: 0.22 };
  tailBlades(b, tail, rgb(0x2f3136));

  const geo = b.build();
  return {
    type: 'mantis', geo, tris: b.triangles, rotors: [main], tail,
    colliders: [
      { part: PART.cabin, c: v(0, -0.05, 0.6), h: v(0.75, 1.0, 3.9) },
      { part: PART.engine, c: v(0, 1.05, -0.5), h: v(0.95, 0.35, 1.3) },
      { part: PART.tailBoom, c: v(0, 0.32, -6.4), h: v(0.3, 0.3, 3.0) },
      { part: PART.tailRotor, c: v(0, 1.3, -9.4), h: v(0.25, 0.9, 0.5) },
      { part: PART.stubL, c: v(1.75, -0.45, -0.2), h: v(0.9, 0.38, 0.85) },
      { part: PART.stubR, c: v(-1.75, -0.45, -0.2), h: v(0.9, 0.38, 0.85) },
      { part: PART.gear, c: v(1.15, -1.78, 0.35), h: v(0.09, 0.08, 1.95), friction: 0.9 },
      { part: PART.gear, c: v(-1.15, -1.78, 0.35), h: v(0.09, 0.08, 1.95), friction: 0.9 },
    ],
    mounts: [
      { name: 'gun', local: v(0, -1.2, 5.4), dir: v(0, 0, 1) },
      { name: 'pod', local: v(1.6, -0.68, 1.1), dir: v(0, 0, 1), store: 'rocketPod' },
      { name: 'pod2', local: v(-1.6, -0.68, 1.1), dir: v(0, 0, 1), store: 'rocketPod' },
      { name: 'pod3', local: v(2.35, -0.6, 1.0), dir: v(0, 0, 1), store: 'atgm' },
      { name: 'pod4', local: v(-2.35, -0.6, 1.0), dir: v(0, 0, 1), store: 'atgm' },
      { name: 'pod5', local: v(2.35, -0.82, 1.0), dir: v(0, 0, 1), store: 'atgm' },
      { name: 'pod6', local: v(-2.35, -0.82, 1.0), dir: v(0, 0, 1), store: 'atgm' },
      { name: 'belly', local: v(0, -1.3, 0), dir: v(0, 0, 1) },
    ],
    bottomY: -1.87, topY: 2.3, noseZ: 5.0, tailZ: -9.95, halfW: 2.6,
    inertia: inertiaOf(5500, 3.2, 4.2, 14.5),
    eye: v(0, 1.02, 1.25),
    turret: { pivot: tp, len: 1.62 },
    light: null, camball: null, ramp: null,
    boomCut: { c: v(0, 0.4, -6.6), h: v(0.3, 0.35, 3.0) },
    paint: 0xb3a77a,
    door: v(1.2, -0.6, 1.4),
  };
}

// ─────────────────────────────── Atlas CH-9 ───────────────────────────────

function buildAtlas(): HeliModel {
  const b = new GeoBuilder();
  const butter = rgb(0xffe39a);
  const belly = rgb(0x8a8f99);
  const dark = rgb(0x2c2f36);
  const glass = rgb(0x22344a);
  const coral = rgb(0xff7a6b);
  const paint: Paint = (_x, y) => (y < -0.9 ? belly : y > -0.32 && y < -0.08 ? coral : null);
  b.part = PART.cabin;
  b.set({ color: butter, mat: PAINT });
  loft(b, [
    { z: -6.4, hw: 1.5, top: 1.45, bot: -1.55, n: 4.5 },
    { z: 4.6, hw: 1.5, top: 1.45, bot: -1.55, n: 4.5 },
    { z: 6.4, hw: 1.42, top: 1.2, bot: -1.5, n: 4 },
    { z: 7.6, hw: 1.12, top: 0.55, bot: -1.38, n: 3.4 },
    { z: 8.3, hw: 0.72, top: -0.05, bot: -1.15, n: 2.8 },
    { z: 8.55, hw: 0.28, top: -0.45, bot: -0.9, n: 2.2 },
  ], 28, { paint, capA: true });
  // windscreen + cockpit glass
  b.set({ color: glass, mat: GLASS });
  loft(b, [
    { z: 6.2, hw: 1.3, top: 1.2, bot: 0.15, n: 3.2 },
    { z: 7.45, hw: 1.06, top: 0.62, bot: -0.25, n: 3 },
    { z: 8.18, hw: 0.7, top: 0.02, bot: -0.6, n: 2.6 },
  ], 22, { capA: true });
  // cabin windows (row of dark panes) each side
  for (const s of [1, -1]) {
    for (let k = 0; k < 7; k++) {
      const z = 4.2 - k * 1.35;
      b.poly(s > 0
        ? [v(1.505, 0.25, z + 0.38), v(1.505, 0.25, z - 0.38), v(1.505, 0.85, z - 0.38), v(1.505, 0.85, z + 0.38)]
        : [v(-1.505, 0.25, z - 0.38), v(-1.505, 0.25, z + 0.38), v(-1.505, 0.85, z + 0.38), v(-1.505, 0.85, z - 0.38)], v(s, 0, 0));
    }
  }
  // sponsons (fuel)
  b.set({ color: butter, mat: PAINT });
  for (const s of [1, -1]) loft(b, [
    { z: -4.6, hw: 0.32, top: -0.62, bot: -1.5, n: 3, x: s * 1.68 },
    { z: -3.6, hw: 0.42, top: -0.5, bot: -1.55, n: 3.4, x: s * 1.75 },
    { z: 3.4, hw: 0.42, top: -0.5, bot: -1.55, n: 3.4, x: s * 1.75 },
    { z: 4.3, hw: 0.28, top: -0.7, bot: -1.45, n: 3, x: s * 1.7 },
  ], 14, { paint, capA: true, capB: true });
  // forward pylon (mainRotor part) + aft pylon (tail boom role) + engines (engine part)
  b.part = PART.mainRotor;
  b.set({ color: butter, mat: PAINT });
  loft(b, [
    { z: 4.8, hw: 0.5, top: 1.9, bot: 1.2, n: 3 },
    { z: 5.6, hw: 0.75, top: 2.45, bot: 1.2, n: 3.2 },
    { z: 6.9, hw: 0.7, top: 2.42, bot: 1.1, n: 3.2 },
    { z: 7.4, hw: 0.4, top: 1.9, bot: 0.8, n: 2.6 },
  ], 16, { capA: true, capB: true });
  b.part = PART.tailBoom;
  loft(b, [
    { z: -8.0, hw: 0.55, top: 3.35, bot: 0.0, n: 3.6 },
    { z: -7.2, hw: 0.9, top: 3.45, bot: -0.4, n: 4 },
    { z: -5.6, hw: 0.95, top: 3.3, bot: 0.9, n: 4 },
    { z: -3.8, hw: 0.6, top: 2.2, bot: 1.2, n: 3.2 },
  ], 18, { capA: true, capB: true, paint: (_x, y) => (y > 2.9 ? coral : null) });
  b.part = PART.engine;
  for (const s of [1, -1]) {
    b.set({ color: rgb(0xc9cdd3), mat: METAL });
    b.cylinder(v(s * 1.45, 2.05, -3.4), v(s * 1.45, 2.05, -7.0), 0.5, 0.42, 14);
    b.set({ color: dark, mat: DARK });
    b.cylinder(v(s * 1.45, 2.05, -3.42), v(s * 1.45, 2.05, -3.34), 0.43, 0.41, 12);
    b.set({ color: rgb(0x141518), mat: DARK });
    b.cylinder(v(s * 1.45, 2.05, -7.0), v(s * 1.45, 2.05, -7.25), 0.38, 0.33, 12, false);
    b.set({ color: butter, mat: PAINT });
    rbox(b, v(s * 1.1, 1.85, -5.2), v(0.35, 0.12, 1.2));
  }
  // masts
  b.set({ color: dark, mat: METAL });
  b.cylinder(v(0, 2.3, 6.2), v(0, 2.72, 6.2), 0.2, 0.17, 10);
  b.cylinder(v(0, 3.3, -6.6), v(0, 3.68, -6.6), 0.2, 0.17, 10);
  // ramp (hinged at the cabin floor's rear edge)
  const hinge = v(0, -1.52, -6.4);
  const rampLen = 3.08;
  const up = Math.atan2(2.85, 1.25);
  b.part = PART.ramp;
  b.surf = SURF.ramp;
  b.set({ color: butter, mat: PAINT });
  b.push(new THREE.Matrix4().makeRotationX(-(Math.PI / 2 - up)).setPosition(hinge));
  // plate from the hinge, along local +Y then leaning back (rotation above): outer face toward −Z
  b.box(0, rampLen / 2, -0.07, 1.34, rampLen / 2, 0.07);
  b.set({ color: rgb(0x6a6e76), mat: METAL });
  for (let k = 0; k < 5; k++) b.box(0, 0.35 + k * 0.6, 0.02, 1.2, 0.04, 0.03);
  b.pop();
  b.surf = 0;
  // inner bulkhead seen with the ramp down (dark cargo bay)
  b.part = PART.cabin;
  b.set({ color: rgb(0x34363c), mat: DARK });
  b.poly([v(-1.42, -1.5, -6.38), v(1.42, -1.5, -6.38), v(1.42, 1.4, -6.38), v(-1.42, 1.4, -6.38)].reverse(), v(0, 0, -1));
  // wheels
  b.part = PART.gear;
  for (const [x, z] of [[1.4, 4.0], [-1.4, 4.0], [1.55, -4.5], [-1.55, -4.5], [1.95, -4.5], [-1.95, -4.5]] as const) {
    b.set({ color: rgb(0x1e1f22), mat: RUBBER });
    b.cylinder(v(x - 0.14, -2.05, z), v(x + 0.14, -2.05, z), 0.38, 0.38, 14);
    b.set({ color: rgb(0x9a9ea6), mat: METAL });
    b.cylinder(v(x * 0.85, -1.4, z), v(x, -2.05, z), 0.07, 0.07, 6, false);
  }
  // rotors: tandem, counter-rotating, 3 blades each, phased 60°
  const R = HELI_SPECS.atlas.rotorD / 2;
  const front: RotorDef = { hub: v(0, 2.78, 6.2), axis: v(0, 1, 0), r: R, blades: 3, surf: SURF.main, dir: 1, phase: 0, chord: 0.72 };
  const aft: RotorDef = { hub: v(0, 3.74, -6.6), axis: v(0, 1, 0), r: R, blades: 3, surf: SURF.aft, dir: -1, phase: Math.PI / 3, chord: 0.72 };
  mainBlades(b, front, rgb(0x2f3136), rgb(0xfff4e0));
  mainBlades(b, aft, rgb(0x2f3136), rgb(0xfff4e0));
  const geo = b.build();
  return {
    type: 'atlas', geo, tris: b.triangles, rotors: [front, aft], tail: null,
    colliders: [
      { part: PART.cabin, c: v(0, -0.05, 0.9), h: v(1.55, 1.5, 7.3) },
      { part: PART.mainRotor, c: v(0, 1.85, 6.0), h: v(0.75, 0.6, 1.1) },
      { part: PART.tailBoom, c: v(0, 2.2, -6.2), h: v(1.0, 1.25, 1.5) },
      { part: PART.engine, c: v(0, 2.05, -5.2), h: v(1.95, 0.5, 1.8) },
      { part: PART.ramp, c: v(0, -0.15, -7.05), h: v(1.35, 1.3, 0.55) },
      { part: PART.gear, c: v(0, -2.05, 4.0), h: v(1.6, 0.38, 0.38), friction: 0.9 },
      { part: PART.gear, c: v(0, -2.05, -4.5), h: v(2.1, 0.38, 0.38), friction: 0.9 },
    ],
    mounts: [
      { name: 'gunL', local: v(1.6, 0.45, 5.0), dir: v(0, 0, 1) },
      { name: 'gunR', local: v(-1.6, 0.45, 5.0), dir: v(0, 0, 1) },
      { name: 'pod', local: v(1.9, -1.0, 3.6), dir: v(0, 0, 1) },
      { name: 'pod2', local: v(-1.9, -1.0, 3.6), dir: v(0, 0, 1) },
      { name: 'belly', local: v(0, -1.2, -7.9), dir: v(0, 0, -1) },
    ],
    bottomY: -2.43, topY: 3.95, noseZ: 8.55, tailZ: -8.1, halfW: 2.2,
    inertia: inertiaOf(15000, 4.4, 6, 17),
    eye: v(0.55, 0.55, 7.1),
    turret: null, light: null, camball: null,
    ramp: { hinge, open: -(up + Math.asin(0.86 / rampLen)) + 0.02, len: rampLen },
    boomCut: { c: v(0, 2.6, -6.6), h: v(0.9, 0.9, 1.3) },
    paint: 0xffe39a,
    door: v(1.7, -1.0, 5.2),
  };
}

// ─────────────────────────────── Skyline 4 ───────────────────────────────

function buildSkyline(): HeliModel {
  const b = new GeoBuilder();
  const white = rgb(0xf6f7f4);
  const aqua = rgb(0x5cc8d6);
  const aquaD = rgb(0x2f9fb0);
  const glass = rgb(0x1f3446);
  const dark = rgb(0x2c2f36);
  const isGlass = (x: number, y: number, z: number) => (z > 0.65 && y > -0.42) || (z > 0.25 && y > 0.5) || (z > -1.0 && z < 0.2 && y > 0.02 && y < 0.78 && Math.abs(x) > 0.4);
  b.part = PART.cabin;
  b.set({ color: white, mat: PAINT });
  loft(b, [
    { z: -1.95, hw: 0.48, top: 0.74, bot: -0.42, n: 2.4 },
    { z: -1.2, hw: 0.72, top: 0.95, bot: -0.7, n: 2.6 },
    { z: 0.2, hw: 0.78, top: 0.98, bot: -0.8, n: 2.6 },
    { z: 1.3, hw: 0.74, top: 0.8, bot: -0.8, n: 2.4 },
    { z: 2.1, hw: 0.56, top: 0.35, bot: -0.7, n: 2.2 },
    { z: 2.5, hw: 0.3, top: 0.0, bot: -0.5, n: 2.1 },
    { z: 2.62, hw: 0.06, top: -0.18, bot: -0.3, n: 2 },
  ], 30, {
    capA: true,
    paint: (x, y, z) => (isGlass(x, y, z) ? glass : y > -0.5 && y < -0.28 ? aqua : y < -0.62 ? aquaD : null),
    mat: (x, y, z) => (isGlass(x, y, z) ? GLASS : null),
  });
  // engine fairing
  b.part = PART.engine;
  b.set({ color: white, mat: PAINT });
  loft(b, [
    { z: -1.7, hw: 0.32, top: 1.28, bot: 0.85, n: 2.6 },
    { z: -0.7, hw: 0.45, top: 1.36, bot: 0.85, n: 3 },
    { z: 0.25, hw: 0.4, top: 1.25, bot: 0.88, n: 2.8 },
    { z: 0.6, hw: 0.2, top: 1.05, bot: 0.9, n: 2.4 },
  ], 14, { capA: true, paint: (_x, y) => (y > 1.2 ? aqua : null) });
  b.set({ color: dark, mat: METAL });
  b.cylinder(v(0, 1.3, -0.3), v(0, 1.72, -0.3), 0.12, 0.1, 8);
  b.set({ color: rgb(0x141518), mat: DARK });
  b.cylinder(v(0, 1.1, -1.65), v(0, 1.2, -1.95), 0.14, 0.16, 8);
  // boom + T-tail
  b.part = PART.tailBoom;
  b.variant = V_BOOM;
  b.set({ color: white, mat: PAINT });
  loft(b, [
    { z: -6.75, hw: 0.09, top: 0.56, bot: 0.36, n: 2 },
    { z: -4.0, hw: 0.15, top: 0.6, bot: 0.3, n: 2.1 },
    { z: -1.85, hw: 0.24, top: 0.68, bot: 0.16, n: 2.2 },
  ], 12, { capA: true, paint: (_x, y, z) => (z < -2.4 && z > -5.6 && y > 0.4 && y < 0.55 ? aqua : null) });
  slabYZ(b, [[-6.1, 0.42], [-6.75, 1.45], [-7.05, 1.48], [-6.85, 0.36]], 0, 0.09);
  slabXZ(b, [[0.95, -5.15], [0.9, -5.55], [-0.9, -5.55], [-0.95, -5.15]], 0.45, 0.06);
  b.set({ color: aqua, mat: PAINT });
  slabYZ(b, [[-6.55, 1.1], [-6.75, 1.45], [-7.05, 1.48], [-6.95, 1.12]], 0, 0.1);
  b.variant = V_BOOMSTUB;
  b.set({ color: rgb(0x2b2622), mat: DARK });
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2;
    rbox(b, v(Math.cos(a) * 0.17, 0.42 + Math.sin(a) * 0.2, -2.05), v(0.05, 0.05, 0.16), Math.sin(a) * 0.5, 0, a);
  }
  b.variant = 0;
  // skids
  skids(b, 0.95, -1.45, -1.25, 1.95, [1.0, -0.75], 0.5, -0.7, rgb(0xb9bec6));
  // camera ball (yaw) + searchlight (yaw)
  const cb = v(0, -0.92, 2.0);
  b.part = PART.turret;
  b.surf = SURF.camball;
  b.set({ color: rgb(0xe8eaec), mat: PAINT });
  sphere(b, cb, 0.27, 12);
  b.set({ color: rgb(0x0c0e12), mat: GLASS });
  b.cylinder(v(cb.x, cb.y, cb.z + 0.18), v(cb.x, cb.y, cb.z + 0.3), 0.12, 0.12, 10);
  b.set({ color: rgb(0x2a7fd0), mat: GLASS });
  b.cylinder(v(cb.x, cb.y, cb.z + 0.3), v(cb.x, cb.y, cb.z + 0.31), 0.1, 0.1, 10);
  b.surf = SURF.light;
  const lp = v(-0.62, -0.88, 0.9);
  b.set({ color: rgb(0x3a3d44), mat: METAL });
  b.cylinder(v(lp.x, lp.y, lp.z - 0.22), v(lp.x, lp.y, lp.z + 0.18), 0.17, 0.2, 10);
  b.set({ color: rgb(0xfff4d8), mat: GLASS });
  b.cylinder(v(lp.x, lp.y, lp.z + 0.18), v(lp.x, lp.y, lp.z + 0.2), 0.18, 0.18, 10);
  b.surf = 0;
  // rotors
  const main: RotorDef = { hub: v(0, 1.78, -0.3), axis: v(0, 1, 0), r: HELI_SPECS.skyline.rotorD / 2, blades: 2, surf: SURF.main, dir: 1, phase: 0.2, chord: 0.33 };
  mainBlades(b, main, rgb(0x2f3136), aqua);
  const tail: RotorDef = { hub: v(0.2, 0.95, -6.75), axis: v(1, 0, 0), r: 0.82, blades: 2, surf: SURF.tail, dir: 1, phase: 0.1, chord: 0.16 };
  tailBlades(b, tail, rgb(0x2f3136));
  const geo = b.build();
  return {
    type: 'skyline', geo, tris: b.triangles, rotors: [main], tail,
    colliders: [
      { part: PART.cabin, c: v(0, 0.05, 0.3), h: v(0.75, 0.88, 1.6) },
      { part: PART.engine, c: v(0, 1.1, -0.6), h: v(0.45, 0.25, 0.85) },
      { part: PART.tailBoom, c: v(0, 0.45, -4.3), h: v(0.18, 0.2, 2.4) },
      { part: PART.tailRotor, c: v(0, 0.95, -6.6), h: v(0.2, 0.6, 0.4) },
      { part: PART.gear, c: v(0.95, -1.45, 0.35), h: v(0.07, 0.07, 1.55), friction: 0.9 },
      { part: PART.gear, c: v(-0.95, -1.45, 0.35), h: v(0.07, 0.07, 1.55), friction: 0.9 },
    ],
    mounts: [
      { name: 'gun', local: v(0, -0.95, 2.4), dir: v(0, 0, 1) },
      { name: 'pod', local: v(0.95, -1.3, 1.7), dir: v(0, 0, 1) },
      { name: 'pod2', local: v(-0.95, -1.3, 1.7), dir: v(0, 0, 1) },
      { name: 'belly', local: v(0, -1.0, 0), dir: v(0, 0, 1) },
    ],
    bottomY: -1.52, topY: 1.95, noseZ: 2.65, tailZ: -7.05, halfW: 1.0,
    inertia: inertiaOf(1600, 2.2, 3.4, 9.7),
    eye: v(0.32, 0.55, 1.0),
    turret: null,
    light: lp, camball: cb, ramp: null,
    boomCut: { c: v(0, 0.5, -4.4), h: v(0.2, 0.25, 2.4) },
    paint: 0xf6f7f4,
    door: v(1.0, -0.5, 0.0),
  };
}

function inertiaOf(m: number, w: number, h: number, l: number): THREE.Vector3 {
  const k = 0.5; // mass concentrated near the middle
  return v((m * (h * h + l * l) * k) / 12, (m * (w * w + l * l) * k) / 12, (m * (w * w + h * h) * k) / 12);
}

const cache = new Map<HeliTypeId, HeliModel>();

/** Build (once per type) the airframe template. Geometry is shared by every instance: never dispose it. */
export function heliModel(type: HeliTypeId): HeliModel {
  let m = cache.get(type);
  if (!m) {
    m = type === 'mantis' ? buildMantis() : type === 'atlas' ? buildAtlas() : buildSkyline();
    m.geo.name = `heli:${type}`;
    cache.set(type, m);
  }
  return m;
}

/** Colour helper for debris (paint mixed toward soot). */
export function soot(hex: number, k: number): number {
  const c = rgb(hex);
  const d = mix(c, [0.03, 0.028, 0.025], k);
  return new THREE.Color(d[0], d[1], d[2]).getHex();
}
