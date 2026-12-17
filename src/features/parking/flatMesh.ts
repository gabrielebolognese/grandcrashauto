import * as THREE from 'three';
import { GB, TB } from './geo';
import { FL, flatLanes, type DeckModel } from './gen';

/**
 * T5-N02 · Town deck geometry (deck axes: x across, open side −x faces the street, ramp lanes on +x; z along).
 * Slab pieces (origin = the slab segment centre, top at +T): plate + the landing at the A end (−z); odd floors use the
 * same geometry mirrored in z (landing at B). Ramp piece: one lane strip rising one floor from z0 to z1 (instance x =
 * the lane centre, odd floors mirrored).
 */

const C = { top: 0xc4bdb2, under: 0x9e978f, fascia: 0xf1e9dc, curb: 0xd9d2c5, line: 0xf6f2ea, asphalt: 0x5d606b, dash: 0xffe39a, coral: 0xff7a6b, column: 0xe4ddd2 };

export const flatT = (m: DeckModel): number => m.slabT / 2;
export const rampZ = (m: DeckModel): [number, number] => [-m.D / 2 + FL.landing, m.D / 2 - FL.landing];

/** Plate + landing (A end) + walls (lane boundary beyond the landing, open-side curb, outer parapet), bay lines. */
export function buildFlatSlab(m: DeckModel, roof = false): THREE.BufferGeometry {
  const b = new GB();
  const T = flatT(m), th = m.slabT;
  const ln = flatLanes(m.W);
  const x0 = -m.W / 2, xp = ln.plate, x1 = m.W / 2, z0 = -m.D / 2, z1 = m.D / 2, zl = z0 + FL.landing;
  // plate
  b.box((x0 + xp) / 2, 0, 0, (xp - x0) / 2, th / 2, m.D / 2, C.fascia, 0, C.top);
  // landing across the lanes
  b.box((xp + x1) / 2, 0, (z0 + zl) / 2, (x1 - xp) / 2, th / 2, FL.landing / 2, C.fascia, 0, C.top);
  // curb on the open side (−x) and the ends of the plate
  b.box(x0 + 0.15, T + 0.22, (z0 + 7 + z1) / 2, 0.15, 0.22, (z1 - z0 - 7) / 2, C.curb); // open at the A end (the driveway)
  b.box((x0 + xp) / 2, T + 0.22, z1 - 0.15, (xp - x0) / 2, 0.22, 0.15, C.curb);
  // wall between the plate and the lanes beyond the landing
  b.box(xp + 0.12, T + 0.5, (zl + z1) / 2, 0.12, 0.5, (z1 - zl) / 2, C.curb);
  // parapet on the outer lane edge of the landing + the landing end
  b.box(x1 - 0.15, T + 0.5, (z0 + zl) / 2, 0.15, 0.5, FL.landing / 2, C.curb);
  b.box((xp + x1) / 2, T + 0.5, z0 + 0.15, (x1 - xp) / 2, 0.5, 0.15, C.curb);
  // bay lines (rows A and B)
  const rowA = x0 + FL.bayD, rowB0 = rowA + FL.aisle;
  const n = Math.floor((m.D - 2) / FL.bayW);
  for (let j = 0; j <= n; j++) {
    const z = z0 + 1 + j * FL.bayW;
    b.box(x0 + FL.bayD / 2 + 0.2, T + 0.012, z, FL.bayD / 2 - 0.2, 0.006, 0.06, C.line);
    if (rowB0 + FL.bayD <= xp + 0.01 && Math.abs(z) <= m.D / 2 - FL.landing) b.box(rowB0 + FL.bayD / 2, T + 0.012, z, FL.bayD / 2 - 0.2, 0.006, 0.06, C.line);
  }
  if (roof) {
    // roof: parapet all round the plate's far end, a coral stripe on the plate edge
    b.box((x0 + xp) / 2, T + 0.5, z1 - 0.15, (xp - x0) / 2, 0.5, 0.15, C.curb);
  }
  // coral band on the open fascia (the town deck's signature)
  b.box(x0 - 0.02, -0.02, 0, 0.02, th / 2 - 0.04, m.D / 2, C.coral);
  return b.build();
}

/** One lane ramp (centred on the lane, rising floorH from z0 to z1) with side walls. */
export function buildFlatRamp(m: DeckModel): THREE.BufferGeometry {
  const b = new GB();
  const T = flatT(m);
  const [za, zb] = rampZ(m);
  const hw = FL.lane / 2;
  const y = (z: number): number => T + ((z - za) / (zb - za)) * m.floorH;
  const N = 6;
  for (let i = 0; i < N; i++) {
    const a = za + ((zb - za) * i) / N, c = za + ((zb - za) * (i + 1)) / N;
    const ya = y(a), yc = y(c);
    b.quad([-hw, ya, a], [hw, ya, a], [hw, yc, c], [-hw, yc, c], C.asphalt);
    b.quad([-hw, ya - 0.3, a], [-hw, yc - 0.3, c], [hw, yc - 0.3, c], [hw, ya - 0.3, a], C.under);
    for (const s of [-1, 1]) {
      const x = s * (hw - 0.1);
      b.quad([x, ya - 0.3, a], [x, yc - 0.3, c], [x, yc + 0.8, c], [x, ya + 0.8, a], C.curb);
    }
    if (i % 2 === 0) b.quad([-0.07, ya + 0.012, a], [0.07, ya + 0.012, a], [0.07, yc + 0.012, c], [-0.07, yc + 0.012, c], C.dash);
  }
  return b.build();
}

/** A column (centred). */
export function buildFlatColumn(m: DeckModel): THREE.BufferGeometry {
  const b = new GB();
  b.box(0, 0, 0, 0.25, (m.floorH - m.slabT) / 2, 0.25, C.column);
  return b.build();
}

/** Street level: a plinth under floor 0 (hides the slope) + the deck name sign posts. */
export function buildFlatBase(m: DeckModel, plinth: number): THREE.BufferGeometry {
  const b = new GB();
  const T = flatT(m);
  if (plinth > 0.05) b.box(0, -m.slabT / 2 - plinth / 2 + T, 0, m.W / 2, plinth / 2, m.D / 2, 0xb3ab9f);
  // "P" sign on a mast at the open-side corner
  b.box(-m.W / 2 - 1.2, 3.5, -m.D / 2 + 1, 0.12, 3.5, 0.12, 0x8a9099);
  b.box(-m.W / 2 - 1.2, 6.6, -m.D / 2 + 1, 0.08, 0.9, 0.9, 0x2f6fb5);
  b.box(-m.W / 2 - 1.15, 6.6, -m.D / 2 + 1, 0.04, 0.55, 0.12, 0xffffff);
  b.box(-m.W / 2 - 1.15, 6.9, -m.D / 2 + 1.25, 0.04, 0.25, 0.22, 0xffffff);
  return b.build();
}

/** Roof kicker (on half the decks): a wedge at the B end of the plate pointing +z (off the end). */
export function kickerGeo(b: GB | null, t: TB | null, m: DeckModel): void {
  const T = flatT(m);
  const x = -m.W / 2 + FL.bayD + FL.aisle / 2, z1 = m.D / 2 - 0.4, len = 7, h = 1.9, hw = 2.2;
  const za = z1 - len;
  const P = (dx: number, z: number, y: number): number[] => [x + dx, y, z];
  if (b) {
    b.quad(P(-hw, za, T), P(hw, za, T), P(hw, z1, T + h), P(-hw, z1, T + h), C.coral);
    for (const s of [-1, 1]) b.tri(x + s * hw, T, za, x + s * hw, T, z1, x + s * hw, T + h, z1, C.fascia);
    b.quad(P(-hw, z1, T), P(hw, z1, T), P(hw, z1, T + h), P(-hw, z1, T + h), C.fascia);
  }
  if (t) t.quad(P(-hw, za, T), P(hw, za, T), P(hw, z1, T + h), P(-hw, z1, T + h));
}

/** Slab trimesh (even floor, landing at A; z mirrored by `mz` = −1 for odd floors). */
export function flatSlabTrimesh(m: DeckModel, mz: number, roof: boolean): TB {
  const t = new TB();
  const T = flatT(m);
  const ln = flatLanes(m.W);
  const x0 = -m.W / 2, xp = ln.plate, x1 = m.W / 2, z0 = -m.D / 2, z1 = m.D / 2, zl = z0 + FL.landing;
  const Z = (z: number): number => z * mz;
  const rect = (ax: number, az: number, bx: number, bz: number, y: number): void => t.quad([ax, y, Z(az)], [bx, y, Z(az)], [bx, y, Z(bz)], [ax, y, Z(bz)]);
  const wall = (ax: number, az: number, bx: number, bz: number, y: number, h: number): void => t.quad([ax, y, Z(az)], [bx, y, Z(bz)], [bx, y + h, Z(bz)], [ax, y + h, Z(az)]);
  rect(x0, z0, xp, z1, T);
  rect(xp, z0, x1, zl, T);
  wall(x0 + 0.3, z0 + 7, x0 + 0.3, z1, T, 0.44);
  wall(xp, zl, xp, z1, T, 1.0);
  wall(x1 - 0.3, z0, x1 - 0.3, zl, T, 1.0);
  wall(xp, z0 + 0.3, x1, z0 + 0.3, T, 1.0);
  if (roof) wall(x0, z1 - 0.3, xp, z1 - 0.3, T, 1.0);
  return t;
}

/** Lane ramp trimesh (lane-centred, rising from z0 to z1; mirrored by mz). */
export function flatRampTrimesh(m: DeckModel, mz: number): TB {
  const t = new TB();
  const T = flatT(m);
  const [za, zb] = rampZ(m);
  const hw = FL.lane / 2;
  const y = (z: number): number => T + ((z - za) / (zb - za)) * m.floorH;
  const N = 4;
  for (let i = 0; i < N; i++) {
    const a = za + ((zb - za) * i) / N, c = za + ((zb - za) * (i + 1)) / N;
    t.quad([-hw, y(a), a * mz], [hw, y(a), a * mz], [hw, y(c), c * mz], [-hw, y(c), c * mz]);
    for (const s of [-1, 1]) {
      const x = s * (hw - 0.1);
      t.quad([x, y(a), a * mz], [x, y(c), c * mz], [x, y(c) + 0.8, c * mz], [x, y(a) + 0.8, a * mz]);
    }
  }
  return t;
}
