import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';

/**
 * T7-N07 · the LEVIATHAN airframe (original design): a 92 m flying-boat hull with hard chines and a planing step,
 * stubby anhedral wings with endplate floats, two canard pylons on the forward hull carrying 4 + 4 turbofans (the
 * PAR nacelles: each side's row swings nose-up to blow under the wings), a tall T-tail, three pairs of dorsal missile
 * tubes and a twin-cannon turret on the dorsal ring. Livery: cream upper hull, coral cheat line along the chine, deep
 * teal belly, glazed nose.
 * Frame (root space): +Z nose, +X = LEFT (port), Y up, origin ≈ centre of mass. Every geometry is non-indexed with
 * flat normals + vertex colours (one shared vc.glossy material). Parts are kept apart for the breakup (wingL, wingR,
 * tail, hullFwd, hullAft, 8 engines); the intact airframe draws ONE merged mesh + the two nacelle rows + the turret.
 */

export const COL = {
  cream: 0xf4efe4,
  white: 0xfbfaf6,
  coral: 0xff7a6b,
  teal: 0x146c94,
  tealDark: 0x0f4f6e,
  wing: 0xdfe3e8,
  wingDark: 0x9aa6b2,
  glass: 0x24303c,
  steel: 0x8a93a0,
  dark: 0x2c3036,
  intake: 0xffb38a,
  tube: 0x9aa3ae,
  butter: 0xffe39a,
  torn: 0x3a3430,
};

/** Key points (root space). */
export const DIMS = {
  L: 92,
  span: 44,
  /** keel under the planing step (the lowest point) */
  bellyY: -4.2,
  /** step point used for the water / ground contact */
  step: new THREE.Vector3(0, -4.2, -6),
  nose: new THREE.Vector3(0, -1.2, 42),
  noseKeel: new THREE.Vector3(0, -3, 34),
  tailKeel: new THREE.Vector3(0, -0.6, -36),
  /** wingtip float bottoms (L = +X) */
  tipL: new THREE.Vector3(22, -4.8, -1),
  tipR: new THREE.Vector3(-22, -4.8, -1),
  /** wing roots at the trailing edge (spray tunnel emitters) */
  rootL: new THREE.Vector3(6, -2.2, -12),
  rootR: new THREE.Vector3(-6, -2.2, -12),
  /** nacelle pivots (rows) and the 4 engine centres in pivot space (left row: +X; the right row mirrors) */
  pivotL: new THREE.Vector3(0, 2.6, 22),
  pivotR: new THREE.Vector3(0, 2.6, 22),
  engX: [6.8, 9.8, 12.8, 15.8] as readonly number[],
  engY: 1.05,
  engZ: 1,
  engLen: 8,
  engR: 1.35,
  /** dorsal missile tubes (root space muzzles + launch direction) */
  tubes: [
    new THREE.Vector3(1.7, 7.0, 12.5),
    new THREE.Vector3(-1.7, 7.0, 12.5),
    new THREE.Vector3(1.7, 7.0, 2.5),
    new THREE.Vector3(-1.7, 7.0, 2.5),
    new THREE.Vector3(1.7, 7.0, -7.5),
    new THREE.Vector3(-1.7, 7.0, -7.5),
  ] as readonly THREE.Vector3[],
  tubeDir: new THREE.Vector3(0, Math.sin(0.14), Math.cos(0.14)),
  /** turret ring centre (the head rotates there) */
  turret: new THREE.Vector3(0, 6.2, -27),
  eye: new THREE.Vector3(0, 6.1, 35),
  finTop: new THREE.Vector3(0, 19.5, -42),
};

const _c = new THREE.Color();

/** Accumulates painted triangles for one part (non-indexed). */
class PartGeo {
  private pos: number[] = [];
  private col: number[] = [];

  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, color: number): void {
    this.pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    _c.setHex(color);
    for (let i = 0; i < 3; i++) this.col.push(_c.r, _c.g, _c.b);
  }

  /** Quad a b c d (counter-clockwise seen from outside). */
  quad(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, color: number): void {
    this.tri(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, color);
    this.tri(a.x, a.y, a.z, c.x, c.y, c.z, d.x, d.y, d.z, color);
  }

  /** Append a three geometry (transformed by m), painted one colour. */
  add(g: THREE.BufferGeometry, color: number, m?: THREE.Matrix4): void {
    const ng = g.index ? g.toNonIndexed() : g;
    if (m) ng.applyMatrix4(m);
    const p = ng.getAttribute('position');
    _c.setHex(color);
    for (let i = 0; i < p.count; i++) {
      this.pos.push(p.getX(i), p.getY(i), p.getZ(i));
      this.col.push(_c.r, _c.g, _c.b);
    }
    if (ng !== g) ng.dispose();
    g.dispose();
  }

  box(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, color: number, rx = 0, ry = 0): void {
    const g = new THREE.BoxGeometry(sx, sy, sz);
    _m.makeRotationFromEuler(_e.set(rx, ry, 0, 'YXZ')).setPosition(cx, cy, cz);
    this.add(g, color, _m);
  }

  /** Cylinder along +Z (radii at -Z / +Z end). */
  cylZ(cx: number, cy: number, cz: number, r0: number, r1: number, len: number, color: number, seg = 10, pitch = 0): void {
    const g = new THREE.CylinderGeometry(r1, r0, len, seg, 1, false);
    g.rotateX(Math.PI / 2);
    _m.makeRotationX(-pitch).setPosition(cx, cy, cz);
    this.add(g, color, _m);
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeVertexNormals();
    g.computeBoundingSphere();
    this.pos = [];
    this.col = [];
    return g;
  }
}
const _m = new THREE.Matrix4();
const _e = new THREE.Euler();

interface Station {
  z: number;
  keel: number;
  chine: number;
  top: number;
  hw: number;
  thw: number;
}

/** The hull lines (nose → tail). Two stations at z −6 make the planing step. */
const HULL: Station[] = [
  { z: 46, keel: 0.6, chine: 1.0, top: 2.4, hw: 0.4, thw: 0.3 },
  { z: 42, keel: -1.6, chine: -0.6, top: 4.4, hw: 3.3, thw: 2.3 },
  { z: 36, keel: -3.0, chine: -1.8, top: 5.4, hw: 4.6, thw: 3.4 },
  { z: 28, keel: -3.8, chine: -2.4, top: 5.8, hw: 5.0, thw: 3.8 },
  { z: 12, keel: -4.2, chine: -2.6, top: 5.8, hw: 5.0, thw: 3.8 },
  { z: 0, keel: -4.2, chine: -2.6, top: 5.8, hw: 5.0, thw: 3.8 },
  { z: -6, keel: -4.2, chine: -2.6, top: 5.7, hw: 5.0, thw: 3.8 },
  { z: -6.05, keel: -3.5, chine: -2.3, top: 5.7, hw: 4.9, thw: 3.8 },
  { z: -24, keel: -2.3, chine: -1.5, top: 5.3, hw: 4.5, thw: 3.6 },
  { z: -38, keel: -0.2, chine: 0.4, top: 5.0, hw: 3.3, thw: 2.8 },
  { z: -46, keel: 2.6, chine: 2.9, top: 4.6, hw: 1.1, thw: 1.0 },
];

/** Cross-section ring of a station (8 points, from the keel round the left side, the top and the right side). */
function ring(s: Station, out: THREE.Vector3[]): THREE.Vector3[] {
  const mid = (s.chine + s.top) * 0.5;
  const pts: [number, number][] = [
    [0, s.keel],
    [s.hw, s.chine],
    [s.hw * 1.03, mid],
    [s.thw, s.top - 0.7],
    [0, s.top],
    [-s.thw, s.top - 0.7],
    [-s.hw * 1.03, mid],
    [-s.hw, s.chine],
  ];
  for (let i = 0; i < 8; i++) (out[i] ??= new THREE.Vector3()).set(pts[i][0], pts[i][1], s.z);
  return out;
}

/** Band colours around the ring (edge i → i+1). */
function bandColor(edge: number, z: number): number {
  if (edge === 0 || edge === 7) return COL.teal;
  if (edge === 1 || edge === 6) return COL.coral;
  // glazed nose: the upper side bands between z 33 and 43
  if ((edge === 2 || edge === 5) && z > 33 && z < 43) return COL.glass;
  if ((edge === 3 || edge === 4) && z > 38 && z < 43) return COL.glass;
  return COL.cream;
}

function loft(g: PartGeo, stations: Station[], capA: boolean, capB: boolean): void {
  const A: THREE.Vector3[] = [], B: THREE.Vector3[] = [];
  for (let s = 0; s < stations.length - 1; s++) {
    ring(stations[s], A);
    ring(stations[s + 1], B);
    const zc = (stations[s].z + stations[s + 1].z) / 2;
    for (let i = 0; i < 8; i++) {
      const j = (i + 1) % 8;
      // stations run nose → tail (z decreasing): A = front
      g.quad(A[i], B[i], B[j], A[j], bandColor(i, zc));
    }
  }
  const cap = (s: Station, flip: boolean) => {
    ring(s, A);
    const cy = (s.keel + s.top) / 2;
    for (let i = 0; i < 8; i++) {
      const j = (i + 1) % 8;
      if (flip) g.tri(0, cy, s.z, A[j].x, A[j].y, A[j].z, A[i].x, A[i].y, A[i].z, COL.torn);
      else g.tri(0, cy, s.z, A[i].x, A[i].y, A[i].z, A[j].x, A[j].y, A[j].z, COL.torn);
    }
  };
  if (capA) cap(stations[0], false);
  if (capB) cap(stations[stations.length - 1], true);
}

/** A tapered airfoil-ish slab between a root and a tip section (sides: +1 left wing, −1 right). */
function wing(g: PartGeo, side: 1 | -1): void {
  const x0 = 4.6 * side, x1 = 22 * side;
  const root = { le: 12, te: -14, y: -1.0, t: 2.0 };
  const tip = { le: 6, te: -8, y: -2.4, t: 0.8 };
  const sec = (x: number, s: typeof root) => {
    const z30 = s.le - (s.le - s.te) * 0.3;
    return [
      new THREE.Vector3(x, s.y, s.le),
      new THREE.Vector3(x, s.y + s.t / 2, z30),
      new THREE.Vector3(x, s.y, s.te),
      new THREE.Vector3(x, s.y - s.t / 2, z30),
    ];
  };
  const R = sec(x0, root), T = sec(x1, tip);
  const cols = [COL.wing, COL.wing, COL.tealDark, COL.tealDark];
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    if (side === 1) g.quad(R[i], T[i], T[j], R[j], cols[i]);
    else g.quad(R[j], T[j], T[i], R[i], cols[i]);
  }
  // tip cap
  if (side === 1) {
    g.tri(T[0].x, T[0].y, T[0].z, T[2].x, T[2].y, T[2].z, T[1].x, T[1].y, T[1].z, COL.coral);
    g.tri(T[0].x, T[0].y, T[0].z, T[3].x, T[3].y, T[3].z, T[2].x, T[2].y, T[2].z, COL.coral);
  } else {
    g.tri(T[0].x, T[0].y, T[0].z, T[1].x, T[1].y, T[1].z, T[2].x, T[2].y, T[2].z, COL.coral);
    g.tri(T[0].x, T[0].y, T[0].z, T[2].x, T[2].y, T[2].z, T[3].x, T[3].y, T[3].z, COL.coral);
  }
  // endplate + float
  g.box(22 * side, -3.4, -1, 0.4, 2.2, 13, COL.wingDark);
  g.cylZ(22 * side, -4.0, -1, 0.9, 0.9, 15, COL.cream, 8);
  g.cylZ(22 * side, -4.0, 7.2, 0.9, 0.15, 1.6, COL.coral, 8);
  // flap hinge line (darker strip near the trailing edge)
  g.box((x0 + x1) / 2, -1.55, -11.3, Math.abs(x1 - x0) * 0.95, 0.22, 1.2, COL.wingDark, 0, 0);
}

function tail(g: PartGeo): void {
  // fin: a swept slab
  const a = [new THREE.Vector3(0, 5.2, -28), new THREE.Vector3(0, 5.0, -45.5), new THREE.Vector3(0, 19.4, -47.5), new THREE.Vector3(0, 19.4, -38.5)];
  const t = 0.55;
  const L = a.map((p) => p.clone().setX(t));
  const R = a.map((p) => p.clone().setX(-t));
  g.quad(L[0], L[1], L[2], L[3], COL.cream);
  g.quad(R[3], R[2], R[1], R[0], COL.cream);
  g.quad(L[3], L[2], R[2], R[3], COL.coral);
  g.quad(L[0], L[3], R[3], R[0], COL.cream);
  g.quad(L[1], R[1], R[2], L[2], COL.cream);
  // coral band near the top
  g.box(0, 17.6, -43.4, 1.25, 2.2, 8.0, COL.coral);
  // the T: horizontal stabiliser (slightly swept)
  for (const s of [1, -1] as const) {
    const r0 = new THREE.Vector3(0, 19.6, -38.8), r1 = new THREE.Vector3(0, 19.6, -47.6);
    const t0 = new THREE.Vector3(14 * s, 19.9, -43.5), t1 = new THREE.Vector3(14 * s, 19.9, -48.6);
    const up = 0.35;
    const A = [r0.clone().setY(r0.y + up), r1.clone().setY(r1.y + up), t1.clone().setY(t1.y + up * 0.5), t0.clone().setY(t0.y + up * 0.5)];
    const B = [r0.clone().setY(r0.y - up), r1.clone().setY(r1.y - up), t1.clone().setY(t1.y - up * 0.5), t0.clone().setY(t0.y - up * 0.5)];
    if (s === 1) {
      g.quad(A[0], A[3], A[2], A[1], COL.white);
      g.quad(B[1], B[2], B[3], B[0], COL.wingDark);
      g.quad(A[3], B[3], B[2], A[2], COL.coral);
      g.quad(A[0], B[0], B[3], A[3], COL.white);
    } else {
      g.quad(A[1], A[2], A[3], A[0], COL.white);
      g.quad(B[0], B[3], B[2], B[1], COL.wingDark);
      g.quad(A[2], B[2], B[3], A[3], COL.coral);
      g.quad(A[3], B[3], B[0], A[0], COL.white);
    }
  }
}

/** One turbofan in its own frame (centre at the origin, intake +Z), with its pylon stub below. */
function engineGeo(): THREE.BufferGeometry {
  const g = new PartGeo();
  const L = DIMS.engLen, R = DIMS.engR;
  g.cylZ(0, 0, 0, R * 0.92, R, L, COL.white, 12);
  g.cylZ(0, 0, L / 2 + 0.35, R * 1.04, R * 1.06, 0.7, COL.intake, 12);
  g.cylZ(0, 0, L / 2 + 0.72, R * 0.55, R * 0.55, 0.05, COL.dark, 10);
  g.cylZ(0, 0, -L / 2 - 0.55, R * 0.6, R * 0.85, 1.1, COL.dark, 10);
  g.box(0, -R - 0.35, -0.2, 0.45, 0.9, L * 0.55, COL.steel);
  return g.build();
}

export interface LevPart {
  name: 'hullFwd' | 'hullAft' | 'wingL' | 'wingR' | 'tail';
  geo: THREE.BufferGeometry;
  /** root-space centre of the part */
  center: THREE.Vector3;
  massK: number;
}

export interface LevModel {
  root: THREE.Group;
  /** the merged intact airframe */
  body: THREE.Mesh;
  /** the two PAR nacelle rows (rotation.x = −tilt: nose up, exhaust down) */
  nacL: THREE.Group;
  nacR: THREE.Group;
  turret: THREE.Group;
  parts: LevPart[];
  engine: THREE.BufferGeometry;
  material: THREE.Material;
  dispose(): void;
}

let SHARED: { parts: LevPart[]; merged: THREE.BufferGeometry; rowL: THREE.BufferGeometry; rowR: THREE.BufferGeometry; engine: THREE.BufferGeometry; turret: THREE.BufferGeometry; users: number } | null = null;

function buildShared(): NonNullable<typeof SHARED> {
  const parts: LevPart[] = [];
  const mk = (name: LevPart['name'], g: PartGeo, massK: number) => {
    const geo = g.build();
    geo.computeBoundingBox();
    const c = new THREE.Vector3();
    geo.boundingBox!.getCenter(c);
    parts.push({ name, geo, center: c, massK });
  };
  // hull forward (z ≥ 0): nose, glazing, the canard pylons, the forward tubes
  const hf = new PartGeo();
  loft(hf, HULL.slice(0, 6), false, true);
  for (const s of [1, -1] as const) {
    // canard pylon stub carrying the engine row
    hf.box(11.2 * s, 2.4, 22, 13.2, 0.9, 6.5, COL.wing, 0, 0);
    hf.box(5.2 * s, 2.4, 22, 1.4, 1.6, 7.5, COL.coral);
  }
  for (let i = 0; i < 2; i++) for (const s of [1, -1] as const) hf.cylZ(1.7 * s, 6.5, 8 - i * 10, 0.95, 0.95, 9, COL.tube, 8, 0.14);
  hf.box(0, 6.0, 30, 2.6, 0.5, 3, COL.steel);
  mk('hullFwd', hf, 0.3);
  // hull aft (z ≤ 0): the step, the turret ring, the aft tubes
  const ha = new PartGeo();
  loft(ha, HULL.slice(5), true, false);
  for (const s of [1, -1] as const) ha.cylZ(1.7 * s, 6.5, -12, 0.95, 0.95, 9, COL.tube, 8, 0.14);
  ha.cylZ(DIMS.turret.x, DIMS.turret.y - 0.5, DIMS.turret.z, 1.8, 1.8, 0.01, COL.dark, 12);
  {
    const ring = new THREE.CylinderGeometry(1.9, 2.1, 0.8, 14);
    _m.makeTranslation(DIMS.turret.x, DIMS.turret.y - 0.6, DIMS.turret.z);
    ha.add(ring, COL.steel, _m);
  }
  mk('hullAft', ha, 0.3);
  const wl = new PartGeo();
  wing(wl, 1);
  mk('wingL', wl, 0.16);
  const wr = new PartGeo();
  wing(wr, -1);
  mk('wingR', wr, 0.16);
  const tl = new PartGeo();
  tail(tl);
  mk('tail', tl, 0.08);
  const merged = mergeGeometries(parts.map((p) => p.geo), false)!;
  merged.computeBoundingSphere();
  const engine = engineGeo();
  const row = (side: 1 | -1) => {
    const gs: THREE.BufferGeometry[] = [];
    for (const x of DIMS.engX) {
      const e = engine.clone();
      e.translate(x * side, DIMS.engY, DIMS.engZ);
      gs.push(e);
    }
    const m = mergeGeometries(gs, false)!;
    for (const e of gs) e.dispose();
    m.computeBoundingSphere();
    return m;
  };
  const tg = new PartGeo();
  tg.cylZ(0, 0.4, 0, 1.35, 1.35, 2.6, COL.cream, 10);
  tg.box(0, 0.9, -0.2, 2.2, 0.9, 2.2, COL.cream);
  tg.cylZ(0.45, 0.35, 2.6, 0.2, 0.17, 3.6, COL.dark, 6);
  tg.cylZ(-0.45, 0.35, 2.6, 0.2, 0.17, 3.6, COL.dark, 6);
  tg.box(0, 1.15, 0.7, 1.0, 0.3, 0.9, COL.glass);
  return { parts, merged, rowL: row(1), rowR: row(-1), engine, turret: tg.build(), users: 0 };
}

/** Engine centres in root space with the rows at rest (tilt 0): side 1 = left row. */
export function engineRest(i: number, out: THREE.Vector3): THREE.Vector3 {
  const side = i < 4 ? 1 : -1;
  const p = side === 1 ? DIMS.pivotL : DIMS.pivotR;
  return out.set(DIMS.engX[i % 4] * side + p.x, DIMS.engY + p.y, DIMS.engZ + p.z);
}

/** A Leviathan (shared geometries, one material). */
export function buildLeviathan(ctx: GameContext, owner: string): LevModel {
  const S = (SHARED ??= buildShared());
  S.users++;
  const mat = libMaterial('vc.glossy', ctx);
  const root = new THREE.Group();
  root.name = 'leviathan';
  root.userData.owner = owner;
  const body = new THREE.Mesh(S.merged, mat);
  body.castShadow = true;
  body.receiveShadow = true;
  root.add(body);
  const nac = (geo: THREE.BufferGeometry, p: THREE.Vector3) => {
    const g = new THREE.Group();
    g.position.copy(p);
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = true;
    g.add(m);
    root.add(g);
    return g;
  };
  const nacL = nac(S.rowL, DIMS.pivotL);
  const nacR = nac(S.rowR, DIMS.pivotR);
  const turret = new THREE.Group();
  turret.position.copy(DIMS.turret);
  turret.rotation.order = 'YXZ';
  turret.add(new THREE.Mesh(S.turret, mat));
  root.add(turret);
  let disposed = false;
  return {
    root,
    body,
    nacL,
    nacR,
    turret,
    parts: S.parts,
    engine: S.engine,
    material: mat,
    dispose() {
      if (disposed) return;
      disposed = true;
      root.removeFromParent();
      // the geometries are shared by every Leviathan for the session (kit ≈ 10k triangles)
      if (SHARED) SHARED.users--;
    },
  };
}
