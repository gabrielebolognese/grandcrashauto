import * as THREE from 'three';
import { COG_TEETH, CW, PEND_L, PISTON_R, PISTON_STROKE, TT_TEETH, addendum } from '../../terrain/gen/mechanisms';

/**
 * B20 · the clockwork geometry kit: every mechanism part as one flat-shaded non-indexed geometry with `position`,
 * `normal`, `color` (LINEAR) and `aMat` = (kind, param, glow) for material.ts. Two LODs per part (0 near, 1 far).
 *
 * Unit conventions (the instance matrix scales them):
 *  - turntable gear: pitch radius 1, top face at y = 0, bottom at y = −1 (scale r, thickness, r); solid disc;
 *  - cogwheel: pitch radius 1, thickness 1 centred on y = 0 (the axle = local Y), spokes; scale r, thickness, r;
 *  - piston frame / head, pendulum frame / arm, drawbridge gate, lamps, signals, vents, orrery: real metres;
 *  - drawbridge leaf: hinge at the origin, deck top at y = 0, the leaf runs along +Z for 1 unit (scale z = length);
 *  - clock tower, mainspring base / coil: height 1 (uniform scale = height); clock hand: length 1 along +Y.
 * Faces are counter-clockwise seen from outside (front-side material).
 */

export const MAT = { brass: 0, polished: 1, copper: 2, verdigris: 3, steel: 4, iron: 5, face: 6, glow: 7, hazard: 8, stone: 9 } as const;

const C = (hex: number) => new THREE.Color().setHex(hex);
export const COL = {
  brass: C(0xc8a04a),
  polished: C(0xe8c86a),
  copper: C(0xc8743a),
  verdigris: C(0x5aa890),
  steel: C(0x8a9098),
  iron: C(0x3a3e44),
  dark: C(0x24272c),
  face: C(0xf4ead2),
  glow: C(0xffb060),
  lamp: C(0xffd890),
  hazard: C(0xe8b82a),
  red: C(0xff3020),
  white: C(0xffffff),
  furnace: C(0xff8a3a),
  stone: C(0x9a9284),
};

const _p = new THREE.Vector3();

/** Triangle accumulator with a transform, a colour and a material kind. */
export class KAcc {
  pos: number[] = [];
  col: number[] = [];
  mat: number[] = [];
  /** Current colour (linear), material kind, param, glow. */
  c = COL.brass;
  kind: number = MAT.brass;
  param = 0;
  glow = 0;
  /** Current transform (null = identity). */
  m: THREE.Matrix4 | null = null;

  set(c: THREE.Color, kind: number, param = 0, glow = 0): this {
    this.c = c;
    this.kind = kind;
    this.param = param;
    this.glow = glow;
    return this;
  }

  private v(x: number, y: number, z: number): void {
    _p.set(x, y, z);
    if (this.m) _p.applyMatrix4(this.m);
    this.pos.push(_p.x, _p.y, _p.z);
    this.col.push(this.c.r, this.c.g, this.c.b);
    this.mat.push(this.kind, this.param, this.glow);
  }

  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number): void {
    this.v(ax, ay, az);
    this.v(bx, by, bz);
    this.v(cx, cy, cz);
  }

  /** Quad a b c d (counter-clockwise from outside), arrays of 3. */
  quad(a: number[], b: number[], c: number[], d: number[]): void {
    this.tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    this.tri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2]);
  }

  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aMat', new THREE.Float32BufferAttribute(this.mat, 3));
    g.computeVertexNormals();
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

// ─────────────────────────────── primitives ───────────────────────────────

/** Axis-aligned box (centre, half extents) in the current frame. */
export function box(a: KAcc, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, skipBottom = false): void {
  // face: normal axis, t1, t2 with t1 × t2 = n
  const F: [number[], number[], number[]][] = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [0, 0, 1], [1, 0, 0]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
  ];
  const h = [hx, hy, hz];
  for (const [n, t1, t2] of F) {
    if (skipBottom && n[1] === -1) continue;
    const corner = (s1: number, s2: number) => {
      const out = [cx, cy, cz];
      for (let k = 0; k < 3; k++) out[k] += n[k] * h[k] + t1[k] * s1 * h[k] + t2[k] * s2 * h[k];
      return out;
    };
    a.quad(corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1));
  }
}

/** Box between two points (a beam) of square section w (any direction): built in its own frame. */
export function beam(a: KAcc, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, w: number, d = w): void {
  const dir = new THREE.Vector3(x1 - x0, y1 - y0, z1 - z0);
  const L = dir.length();
  if (L < 1e-6) return;
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.multiplyScalar(1 / L));
  const m = new THREE.Matrix4().compose(new THREE.Vector3((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2), q, new THREE.Vector3(1, 1, 1));
  const prev = a.m;
  a.m = prev ? prev.clone().multiply(m) : m;
  box(a, 0, 0, 0, w / 2, L / 2, d / 2);
  a.m = prev;
}

/** Cylinder / cone frustum along +Y from y0 (radius r0) to y1 (radius r1), centred on (cx, cz). */
export function cyl(a: KAcc, cx: number, y0: number, cz: number, r0: number, r1: number, y1: number, seg: number, capTop = true, capBottom = false): void {
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * Math.PI * 2;
    const a1 = ((i + 1) / seg) * Math.PI * 2;
    const c0 = Math.cos(a0);
    const s0 = Math.sin(a0);
    const c1 = Math.cos(a1);
    const s1 = Math.sin(a1);
    a.quad([cx + c0 * r0, y0, cz + s0 * r0], [cx + c0 * r1, y1, cz + s0 * r1], [cx + c1 * r1, y1, cz + s1 * r1], [cx + c1 * r0, y0, cz + s1 * r0]);
    if (capTop && r1 > 0) a.tri(cx, y1, cz, cx + c1 * r1, y1, cz + s1 * r1, cx + c0 * r1, y1, cz + s0 * r1);
    if (capBottom && r0 > 0) a.tri(cx, y0, cz, cx + c0 * r0, y0, cz + s0 * r0, cx + c1 * r0, y0, cz + s1 * r0);
  }
}

/** Flat annulus facing +Y (up = true) or −Y at height y. */
export function annulus(a: KAcc, y: number, rIn: number, rOut: number, seg: number, up = true): void {
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * Math.PI * 2;
    const a1 = ((i + 1) / seg) * Math.PI * 2;
    const p = (r: number, t: number) => [Math.cos(t) * r, y, Math.sin(t) * r];
    if (up) a.quad(p(rOut, a1), p(rOut, a0), p(rIn, a0), p(rIn, a1));
    else a.quad(p(rOut, a0), p(rOut, a1), p(rIn, a1), p(rIn, a0));
  }
}

/** Surface of revolution: profile (r, y) pairs bottom → top (outer surface), revolved around Y. */
export function lathe(a: KAcc, prof: number[], seg: number, colorAt?: (k: number) => void): void {
  const n = prof.length / 2;
  for (let k = 0; k < n - 1; k++) {
    colorAt?.(k);
    const r0 = prof[k * 2];
    const y0 = prof[k * 2 + 1];
    const r1 = prof[k * 2 + 2];
    const y1 = prof[k * 2 + 3];
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2;
      const a1 = ((i + 1) / seg) * Math.PI * 2;
      const c0 = Math.cos(a0);
      const s0 = Math.sin(a0);
      const c1 = Math.cos(a1);
      const s1 = Math.sin(a1);
      if (r0 < 1e-6) a.tri(0, y0, 0, c0 * r1, y1, s0 * r1, c1 * r1, y1, s1 * r1);
      else if (r1 < 1e-6) a.tri(c0 * r0, y0, s0 * r0, 0, y1, 0, c1 * r0, y0, s1 * r0);
      else a.quad([c0 * r0, y0, s0 * r0], [c0 * r1, y1, s0 * r1], [c1 * r1, y1, s1 * r1], [c1 * r0, y0, s1 * r0]);
    }
  }
}

/** A low-poly sphere (lat-long) of radius r at c. */
export function sphere(a: KAcc, cx: number, cy: number, cz: number, r: number, seg: number): void {
  const rings = Math.max(3, Math.round(seg / 2));
  const prof: number[] = [];
  for (let k = 0; k <= rings; k++) {
    const t = -Math.PI / 2 + (k / rings) * Math.PI;
    prof.push(Math.cos(t) * r, Math.sin(t) * r);
  }
  const prev = a.m;
  const m = new THREE.Matrix4().makeTranslation(cx, cy, cz);
  a.m = prev ? prev.clone().multiply(m) : m;
  lathe(a, prof, seg);
  a.m = prev;
}

/** Run with a temporary extra transform. */
function withM(a: KAcc, m: THREE.Matrix4, fn: () => void): void {
  const prev = a.m;
  a.m = prev ? prev.clone().multiply(m) : m;
  fn();
  a.m = prev;
}

// ─────────────────────────────── gears ───────────────────────────────

/** Tooth outline (x, z pairs, angle increasing) around pitch radius 1; `missing` teeth are cut to the root. */
function toothOutline(teeth: number, lod: number, missing: Set<number> | null): number[] {
  const add = addendum(teeth);
  const tip = 1 + add;
  const root = 1 - add * 1.15;
  const pts: number[] = [];
  const prof: [number, number][] = lod === 0 ? [[0, root], [0.2, root], [0.32, tip], [0.68, tip], [0.8, root]] : [[0.1, root], [0.35, tip], [0.65, tip]];
  const w = (Math.PI * 2) / teeth;
  for (let k = 0; k < teeth; k++) {
    // tooth centre at angle k·w (tooth 0 on +X)
    const a0 = k * w - w / 2;
    const gone = missing?.has(k);
    for (const [f, r] of prof) {
      const a = a0 + f * w;
      const rr = gone ? root : r;
      pts.push(Math.cos(a) * rr, Math.sin(a) * rr);
    }
  }
  return pts;
}

/** Prism of an outline between y0 and y1: top ring to the inner radius rIn (0 = centre fan), outer walls. */
function prismRing(a: KAcc, pts: number[], y0: number, y1: number, rIn: number, top = true, bottom = false, innerWall = false, walls = true): void {
  const n = pts.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = pts[i * 2];
    const az = pts[i * 2 + 1];
    const bx = pts[j * 2];
    const bz = pts[j * 2 + 1];
    if (walls) a.quad([ax, y0, az], [ax, y1, az], [bx, y1, bz], [bx, y0, bz]);
    const ta = Math.atan2(az, ax);
    let tb = Math.atan2(bz, bx);
    if (tb < ta) tb += Math.PI * 2;
    const ix = Math.cos(ta) * rIn;
    const iz = Math.sin(ta) * rIn;
    const jx = Math.cos(tb) * rIn;
    const jz = Math.sin(tb) * rIn;
    if (top) {
      if (rIn > 0) a.quad([bx, y1, bz], [ax, y1, az], [ix, y1, iz], [jx, y1, jz]);
      else a.tri(0, y1, 0, bx, y1, bz, ax, y1, az);
    }
    if (bottom) {
      if (rIn > 0) a.quad([ax, y0, az], [bx, y0, bz], [jx, y0, jz], [ix, y0, iz]);
      else a.tri(0, y0, 0, ax, y0, az, bx, y0, bz);
    }
    if (innerWall && rIn > 0) a.quad([jx, y0, jz], [jx, y1, jz], [ix, y1, iz], [ix, y0, iz]);
  }
}

/** Seeded set of missing teeth (the broken variants). */
function brokenSet(teeth: number): Set<number> {
  const s = new Set<number>();
  let h = teeth * 7919;
  const want = Math.max(4, Math.round(teeth * 0.3));
  while (s.size < want) {
    h = (Math.imul(h, 1103515245) + 12345) >>> 0;
    s.add(h % teeth);
  }
  return s;
}

/** Turntable: solid disc, pitch radius 1, top at 0, bottom at −1. Painted rings + spoke sectors on top. */
export function turntableGeo(teeth: number, lod: number, broken = false): THREE.BufferGeometry {
  const a = new KAcc();
  const pts = toothOutline(teeth, lod, broken ? brokenSet(teeth) : null);
  const add = addendum(teeth);
  const root = 1 - add * 1.15;
  const band = root - 0.06;
  a.set(COL.polished, MAT.polished);
  if (lod > 0) {
    // far: the tooth ring's top and one brass fan (the walls hide in the pit from afar)
    prismRing(a, pts, -1, 0, band, true, false, false, false);
    a.set(COL.brass, MAT.brass, 0.4);
    annulus(a, 0, 0.0001, band, 24, true);
    return a.geometry();
  }
  prismRing(a, pts, -1, 0, band, true, false, false);
  const seg = Math.max(48, teeth * 2);
  // inner field: brass ring with 8 dark copper spoke sectors, a polished ring, the iron hub cap
  a.set(COL.brass, MAT.brass, 0.4);
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * Math.PI * 2;
    const a1 = ((i + 1) / seg) * Math.PI * 2;
    const am = (a0 + a1) / 2;
    const sector = Math.floor(((am / (Math.PI * 2)) * 16) % 2);
    const p = (r: number, t: number) => [Math.cos(t) * r, 0, Math.sin(t) * r];
    a.set(COL.brass, MAT.brass, 0.4);
    a.quad(p(band, a1), p(band, a0), p(0.82, a0), p(0.82, a1));
    a.set(sector ? COL.copper : COL.brass, sector ? MAT.copper : MAT.brass, 0.5);
    a.quad(p(0.82, a1), p(0.82, a0), p(0.26, a0), p(0.26, a1));
    a.set(COL.polished, MAT.polished);
    a.quad(p(0.26, a1), p(0.26, a0), p(0.18, a0), p(0.18, a1));
    a.set(COL.iron, MAT.iron);
    a.tri(0, 0, 0, Math.cos(a1) * 0.18, 0, Math.sin(a1) * 0.18, Math.cos(a0) * 0.18, 0, Math.sin(a0) * 0.18);
  }
  return a.geometry();
}

/** Upright cogwheel: rim + teeth, 6 spokes, hub, axle stubs; pitch radius 1, thickness 1 centred on y = 0. */
export function cogwheelGeo(teeth: number, lod: number, broken = false): THREE.BufferGeometry {
  const a = new KAcc();
  const pts = toothOutline(teeth, lod, broken ? brokenSet(teeth) : null);
  const add = addendum(teeth);
  const rimIn = 1 - add * 1.15 - 0.16;
  a.set(COL.brass, MAT.brass, 0.6);
  prismRing(a, pts, -0.5, 0.5, rimIn, true, true, lod === 0);
  // spokes (copper with verdigris)
  const spokes = 6;
  a.set(COL.copper, MAT.verdigris, 0.55);
  for (let k = 0; k < spokes; k++) {
    const t = (k / spokes) * Math.PI * 2;
    withM(a, new THREE.Matrix4().makeRotationY(-t), () => box(a, (rimIn + 0.15) / 2 + 0.02, 0, 0, (rimIn - 0.15) / 2 + 0.02, 0.3, 0.055));
  }
  // hub + axle
  const seg = lod === 0 ? 20 : 10;
  a.set(COL.iron, MAT.iron);
  cyl(a, 0, -0.65, 0, 0.17, 0.17, 0.65, seg, true, true);
  a.set(COL.polished, MAT.polished);
  cyl(a, 0, -1.0, 0, 0.07, 0.07, 1.0, seg, true, true);
  if (lod === 0) {
    a.set(COL.polished, MAT.polished);
    annulus(a, 0.651, 0.11, 0.17, seg, true);
    annulus(a, -0.651, 0.11, 0.17, seg, false);
  }
  return a.geometry();
}

// ─────────────────────────────── pistons ───────────────────────────────

/** Piston frame dims (m) of variant vi = rIdx · 3 + sIdx. */
export function pistonDims(vi: number): { r: number; stroke: number; headT: number; leg: number; housingY: number; housingR: number; top: number } {
  const r = PISTON_R[Math.floor(vi / 3)];
  const stroke = PISTON_STROKE[vi % 3];
  const headT = r * 0.4;
  const housingY = stroke + headT + 3;
  const housingR = r * 0.62;
  return { r, stroke, headT, leg: r * 1.05 + 7, housingY, housingR, top: housingY + stroke + 10 + r * 0.4 };
}

/** The static press: four legs, a top frame, the copper housing with brass bands, pipes and a furnace lamp. */
export function pistonFrameGeo(vi: number, lod: number): THREE.BufferGeometry {
  const a = new KAcc();
  const D = pistonDims(vi);
  const L = D.leg;
  const lw = Math.max(3, D.r * 0.2);
  const seg = lod === 0 ? 20 : 10;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      // legs in banded iron, foot plates
      a.set(COL.iron, MAT.iron);
      box(a, sx * L, D.housingY / 2, sz * L, lw / 2, D.housingY / 2, lw / 2, true);
      if (lod === 0) {
        a.set(COL.brass, MAT.brass, 0.3);
        for (let y = 8; y < D.housingY - 4; y += 14) box(a, sx * L, y, sz * L, lw / 2 + 0.3, 0.6, lw / 2 + 0.3);
        a.set(COL.hazard, MAT.hazard);
        box(a, sx * L, 1.5, sz * L, lw / 2 + 0.2, 1.5, lw / 2 + 0.2);
      }
      // diagonal braces to the housing
      a.set(COL.steel, MAT.steel);
      beam(a, sx * L, D.housingY - 1, sz * L, sx * D.housingR * 0.7, D.housingY + 3, sz * D.housingR * 0.7, lw * 0.6);
    }
  }
  // top cross frame
  a.set(COL.steel, MAT.steel);
  box(a, 0, D.housingY, 0, L + lw / 2, 1.2, lw * 0.4);
  box(a, 0, D.housingY, 0, lw * 0.4, 1.2, L + lw / 2);
  // housing (copper with brass bands) and the dome cap
  const h0 = D.housingY;
  const h1 = D.top - D.r * 0.4;
  a.set(COL.copper, MAT.copper, 0.3);
  cyl(a, 0, h0, 0, D.housingR, D.housingR, h1, seg, false, true);
  a.set(COL.brass, MAT.brass, 0.2);
  for (let k = 1; k < 4; k++) {
    const y = h0 + ((h1 - h0) * k) / 4;
    cyl(a, 0, y - 0.8, 0, D.housingR + 0.5, D.housingR + 0.5, y + 0.8, seg, true, true);
  }
  a.set(COL.polished, MAT.polished);
  lathe(a, [D.housingR + 0.6, h1, D.housingR * 0.8, h1 + D.r * 0.22, D.housingR * 0.35, h1 + D.r * 0.36, 0, h1 + D.r * 0.4], seg);
  // furnace port + a lamp on top
  a.set(COL.furnace, MAT.glow, 0, 1);
  box(a, 0, h0 + (h1 - h0) * 0.35, D.housingR + 0.2, D.housingR * 0.28, D.housingR * 0.22, 0.4);
  a.set(COL.lamp, MAT.glow, 0, 1);
  sphere(a, 0, h1 + D.r * 0.4 + 1.6, 0, 1.6, lod === 0 ? 8 : 4);
  if (lod === 0) {
    // steam pipes down one leg
    a.set(COL.copper, MAT.copper, 0.6);
    beam(a, D.housingR, h0 + 6, 0, L - lw, h0 - 2, 0, 1.6);
    beam(a, L - lw, h0 - 2, 0, L - lw, 2, 0, 1.6);
    a.set(COL.polished, MAT.polished);
    box(a, L - lw, 5, 0, 1.6, 1, 1.6);
  }
  return a.geometry();
}

/** Moving head: the hammer disc (hazard rim) and its rod up into the housing; head bottom at y = 0. */
export function pistonHeadGeo(vi: number, lod: number): THREE.BufferGeometry {
  const a = new KAcc();
  const D = pistonDims(vi);
  const seg = lod === 0 ? 28 : 12;
  a.set(COL.steel, MAT.steel);
  cyl(a, 0, 0, 0, D.r, D.r, D.headT * 0.15, seg, false, true);
  a.set(COL.hazard, MAT.hazard);
  cyl(a, 0, D.headT * 0.15, 0, D.r, D.r, D.headT * 0.55, seg, false, false);
  a.set(COL.brass, MAT.brass, 0.3);
  cyl(a, 0, D.headT * 0.55, 0, D.r, D.r * 0.8, D.headT, seg, true, false);
  a.set(COL.polished, MAT.polished);
  cyl(a, 0, D.headT, 0, D.r * 0.24, D.r * 0.24, D.headT + D.stroke + 6, lod === 0 ? 14 : 8, true, false);
  return a.geometry();
}

// ─────────────────────────────── pendulums ───────────────────────────────

/** Pendulum dims (m) of length variant li. */
export function pendDims(li: number): { L: number; bobR: number; pivot: number; D: number; legV: number } {
  const L = PEND_L[li];
  const bobR = 14 + li * 2.5;
  return { L, bobR, pivot: L + bobR + CW.bobClear, D: bobR * 0.35 + 12, legV: CW.roadHalf + 9 };
}

/** Two iron arches over the road (along local Z = the road) carrying the axle at the pivot height. */
export function pendFrameGeo(li: number, lod: number): THREE.BufferGeometry {
  const a = new KAcc();
  const P = pendDims(li);
  const lw = 5;
  const top = P.pivot + 10;
  for (const su of [-1, 1]) {
    const z = su * P.D;
    for (const sv of [-1, 1]) {
      const x = sv * P.legV;
      a.set(COL.iron, MAT.iron);
      // legs lean in a touch: foot wider than the top
      beam(a, x * 1.5, 0, z, x, top, z, lw, lw);
      if (lod === 0) {
        a.set(COL.brass, MAT.brass, 0.4);
        for (let y = 20; y < top - 10; y += 40) box(a, x * (1.5 - 0.5 * (y / top)), y, z, lw / 2 + 0.4, 0.8, lw / 2 + 0.4);
        a.set(COL.hazard, MAT.hazard);
        box(a, x * 1.5, 2, z, lw / 2 + 0.3, 2, lw / 2 + 0.3);
      }
    }
    // crossbeam + a brass bearing housing
    a.set(COL.steel, MAT.steel);
    box(a, 0, top - 3, z, P.legV + lw / 2, 3, lw / 2);
    a.set(COL.polished, MAT.polished);
    box(a, 0, P.pivot, z, 4, 4, lw / 2 + 0.5);
    // the signal lamp housing hangs under the beam (the lamp itself is a tinted instance)
  }
  // the axle
  a.set(COL.polished, MAT.polished);
  withM(a, new THREE.Matrix4().makeRotationX(Math.PI / 2), () => cyl(a, 0, -P.D - 4, -P.pivot, 2.4, 2.4, P.D + 4, lod === 0 ? 14 : 8, true, true));
  return a.geometry();
}

/** The swinging arm: a flat bar from the pivot (origin) down to the brass lens bob (centre at y = −L), swing plane XY. */
export function pendArmGeo(li: number, lod: number, snapped = false): THREE.BufferGeometry {
  const a = new KAcc();
  const P = pendDims(li);
  a.set(COL.steel, MAT.steel);
  if (snapped) {
    // the rod torn off a third of the way down: a jagged stump
    const L = P.L * 0.62;
    box(a, 0, -L / 2, 0, 1.6, L / 2, 1.0);
    a.set(COL.iron, MAT.iron);
    a.tri(-1.6, -L, 1.0, 1.6, -L, 1.0, 0.4, -L - 6, 1.0);
    a.tri(1.6, -L, -1.0, -1.6, -L, -1.0, -0.4, -L - 5, -1.0);
    return a.geometry();
  }
  box(a, 0, -P.L / 2, 0, 1.6, P.L / 2, 1.0);
  if (lod === 0) {
    a.set(COL.brass, MAT.brass, 0.3);
    for (let y = 30; y < P.L - P.bobR; y += 45) box(a, 0, -y, 0, 2.0, 1.2, 1.3);
  }
  // the bob: a lens disc facing ±Z (the road), polished rim, verdigris face
  const seg = lod === 0 ? 32 : 14;
  const t = P.bobR * 0.32;
  withM(a, new THREE.Matrix4().makeTranslation(0, -P.L, 0).multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2)), () => {
    a.set(COL.polished, MAT.polished);
    cyl(a, 0, -t * 0.5, 0, P.bobR, P.bobR, t * 0.5, seg, false, false);
    a.set(COL.brass, MAT.brass, 0.7);
    lathe(a, [P.bobR, t * 0.5, P.bobR * 0.7, t * 0.85, P.bobR * 0.3, t, 0, t * 1.02], seg);
    withM(a, new THREE.Matrix4().makeRotationX(Math.PI), () => lathe(a, [P.bobR, t * 0.5, P.bobR * 0.7, t * 0.85, P.bobR * 0.3, t, 0, t * 1.02], seg));
  });
  return a.geometry();
}

// ─────────────────────────────── drawbridges ───────────────────────────────

/** Leaf: hinge at the origin, deck top y = 0, 30 m wide, 3 m thick, length 1 along +Z (scaled). */
export function leafGeo(lod: number): THREE.BufferGeometry {
  const a = new KAcc();
  const W = CW.roadHalf;
  a.set(COL.steel, MAT.steel);
  box(a, 0, -1.5, 0.5, W, 1.5, 0.5);
  // hazard tip and brass edge strips
  a.set(COL.hazard, MAT.hazard);
  box(a, 0, 0.02, 0.97, W - 0.2, 0.05, 0.03);
  a.set(COL.brass, MAT.brass, 0.2);
  box(a, W - 0.6, 0.05, 0.5, 0.6, 0.08, 0.5);
  box(a, -(W - 0.6), 0.05, 0.5, 0.6, 0.08, 0.5);
  if (lod === 0) {
    // railings + girders under the deck
    a.set(COL.iron, MAT.iron);
    box(a, W - 0.3, 0.6, 0.5, 0.25, 0.6, 0.5);
    box(a, -(W - 0.3), 0.6, 0.5, 0.25, 0.6, 0.5);
    for (const x of [-W * 0.6, 0, W * 0.6]) box(a, x, -4.5, 0.5, 0.8, 1.6, 0.48);
  }
  return a.geometry();
}

/** A gatehouse over the road at a hinge: two brass-capped pillars, a lintel with the signal housing. */
export function gateGeo(lod: number): THREE.BufferGeometry {
  const a = new KAcc();
  const v = CW.roadHalf + 6;
  for (const s of [-1, 1]) {
    a.set(COL.iron, MAT.iron);
    box(a, s * v, 14, 0, 4, 14, 4, true);
    withM(a, new THREE.Matrix4().makeTranslation(s * v, 0, 0), () => {
      a.set(COL.polished, MAT.polished);
      lathe(a, [4.6, 28, 4.6, 29.5, 2.5, 32, 0, 34], lod === 0 ? 8 : 4);
    });
    if (lod === 0) {
      a.set(COL.hazard, MAT.hazard);
      box(a, s * v, 2, 0, 4.2, 2, 4.2);
    }
  }
  a.set(COL.steel, MAT.steel);
  box(a, 0, 26, 0, v + 4, 2, 2.5);
  a.set(COL.copper, MAT.copper, 0.4);
  box(a, 0, 22.5, 0, 3, 1.6, 2);
  return a.geometry();
}

// ─────────────────────────────── clock towers ───────────────────────────────

/** Clock stage geometry constants (height 1): face centre y, face radius, face plane offset from the axis. */
export const CLOCK_FACE = { y: 0.81, r: 0.066, off: 0.0905 } as const;

/** Clock tower of height 1: stepped base, tapering shaft with brass bands and lit windows, the clock stage with four
 *  faces and hour marks, a belfry, a copper spire. */
export function clockTowerGeo(lod: number): THREE.BufferGeometry {
  const a = new KAcc();
  const seg = lod === 0 ? 40 : 16;
  a.set(COL.stone, MAT.stone);
  box(a, 0, 0.015, 0, 0.1, 0.015, 0.1, true);
  box(a, 0, 0.04, 0, 0.085, 0.012, 0.085);
  // shaft: stacked tapering blocks, alternating steel / brass bands
  const n = lod === 0 ? 10 : 3;
  for (let k = 0; k < n; k++) {
    const y0 = 0.052 + (k / n) * 0.68;
    const y1 = 0.052 + ((k + 1) / n) * 0.68;
    const w = 0.07 - 0.012 * (k / n);
    a.set(k % 2 ? COL.steel : COL.iron, k % 2 ? MAT.steel : MAT.iron);
    box(a, 0, (y0 + y1) / 2, 0, w, (y1 - y0) / 2, w);
    if (lod === 0) {
      a.set(COL.brass, MAT.brass, 0.5);
      box(a, 0, y1, 0, w + 0.004, 0.003, w + 0.004);
      // lit window slits on the four sides
      a.set(COL.lamp, MAT.glow, 0, 0.8);
      for (let s = 0; s < 4; s++) {
        withM(a, new THREE.Matrix4().makeRotationY((s * Math.PI) / 2), () => box(a, 0, (y0 + y1) / 2, w + 0.0005, 0.008, (y1 - y0) * 0.3, 0.001));
      }
    }
  }
  // clock stage
  const sw = 0.088;
  a.set(COL.brass, MAT.brass, 0.35);
  box(a, 0, 0.81, 0, sw, 0.075, sw);
  a.set(COL.polished, MAT.polished);
  box(a, 0, 0.887, 0, sw + 0.006, 0.004, sw + 0.006);
  box(a, 0, 0.733, 0, sw + 0.006, 0.004, sw + 0.006);
  for (let s = 0; s < 4; s++) {
    withM(a, new THREE.Matrix4().makeRotationY((s * Math.PI) / 2), () => {
      // the face: a cream disc proud of the wall, a polished bezel, iron hour marks
      withM(a, new THREE.Matrix4().makeTranslation(0, CLOCK_FACE.y, sw).multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2)), () => {
        a.set(COL.face, MAT.face, 0, 0.9);
        cyl(a, 0, 0, 0, CLOCK_FACE.r, CLOCK_FACE.r, 0.0025, seg, true, false);
        a.set(COL.polished, MAT.polished);
        annulus(a, 0.0028, CLOCK_FACE.r, CLOCK_FACE.r + 0.006, seg, true);
        cyl(a, 0, 0, 0, CLOCK_FACE.r + 0.006, CLOCK_FACE.r + 0.006, 0.0028, seg, false, false);
        if (lod === 0) {
          a.set(COL.dark, MAT.iron);
          for (let h = 0; h < 12; h++) {
            const t = (h / 12) * Math.PI * 2;
            const big = h % 3 === 0;
            const rr = CLOCK_FACE.r * 0.84;
            withM(a, new THREE.Matrix4().makeRotationY(-t), () => box(a, rr, 0.003, 0, big ? 0.009 : 0.005, 0.0008, big ? 0.0035 : 0.002));
          }
          a.set(COL.polished, MAT.polished);
          cyl(a, 0, 0, 0, 0.004, 0.004, 0.006, 8, true, false);
        }
      });
    });
  }
  // belfry: four corner posts, a bell, the copper spire with a finial
  a.set(COL.iron, MAT.iron);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) box(a, sx * 0.07, 0.918, sz * 0.07, 0.012, 0.03, 0.012);
  a.set(COL.polished, MAT.polished);
  lathe(a, [0.045, 0.892, 0.04, 0.905, 0.025, 0.935, 0, 0.94], lod === 0 ? 14 : 6);
  a.set(COL.verdigris, MAT.verdigris, 1);
  box(a, 0, 0.952, 0, 0.088, 0.006, 0.088);
  lathe(a, [0.084, 0.958, 0.004, 1.0, 0, 1.0], 4);
  a.set(COL.lamp, MAT.glow, 0, 1);
  sphere(a, 0, 1.004, 0, 0.005, 6);
  return a.geometry();
}

/** Clock hand: length 1 along +Y from the origin, a counterweight tail, 0.02 thick toward +Z. */
export function handGeo(): THREE.BufferGeometry {
  const a = new KAcc();
  a.set(COL.dark, MAT.iron);
  box(a, 0, 0.42, 0.01, 0.035, 0.6, 0.01);
  a.tri(-0.07, 0.95, 0.02, 0.07, 0.95, 0.02, 0, 1.08, 0.02);
  a.set(COL.polished, MAT.polished);
  box(a, 0, 0.0, 0.012, 0.06, 0.06, 0.012);
  return a.geometry();
}

// ─────────────────────────────── the Mainspring ───────────────────────────────

/** Static base (height 1): an iron drum with brass bands, four posts, the cap ring the coil hangs from. */
export function springBaseGeo(lod: number): THREE.BufferGeometry {
  const a = new KAcc();
  const seg = lod === 0 ? 40 : 16;
  a.set(COL.iron, MAT.iron);
  cyl(a, 0, 0, 0, 0.32, 0.3, 0.07, seg, true, false);
  a.set(COL.brass, MAT.brass, 0.4);
  cyl(a, 0, 0.02, 0, 0.325, 0.325, 0.035, seg, false, false);
  a.set(COL.steel, MAT.steel);
  for (let k = 0; k < 4; k++) {
    const t = (k / 4) * Math.PI * 2 + Math.PI / 4;
    box(a, Math.cos(t) * 0.29, 0.5, Math.sin(t) * 0.29, 0.016, 0.43, 0.016);
  }
  a.set(COL.copper, MAT.copper, 0.6);
  cyl(a, 0, 0.92, 0, 0.31, 0.31, 0.95, seg, true, true);
  return a.geometry();
}

/** The coil (height 1, radius 0.23): a flat steel band wound in 7 turns between y 0.08 and 0.9. */
export function springCoilGeo(lod: number): THREE.BufferGeometry {
  const a = new KAcc();
  const turns = 7;
  const per = lod === 0 ? 36 : 14;
  const n = turns * per;
  const R = 0.23;
  const hw = 0.028; // band half height
  const ht = 0.008; // half thickness
  const y0 = 0.1;
  const y1 = 0.88;
  const ring = (i: number, out: number[][]) => {
    const t = (i / per) * Math.PI * 2;
    const y = y0 + ((y1 - y0) * i) / n;
    const c = Math.cos(t);
    const s = Math.sin(t);
    // corners: outer top, inner top, inner bottom, outer bottom
    out[0] = [c * (R + ht), y + hw, s * (R + ht)];
    out[1] = [c * (R - ht), y + hw, s * (R - ht)];
    out[2] = [c * (R - ht), y - hw, s * (R - ht)];
    out[3] = [c * (R + ht), y - hw, s * (R + ht)];
  };
  const A: number[][] = [[], [], [], []];
  const B: number[][] = [[], [], [], []];
  for (let i = 0; i < n; i++) {
    ring(i, A);
    ring(i + 1, B);
    a.set(i % per < per / 2 ? COL.steel : COL.polished, i % per < per / 2 ? MAT.steel : MAT.polished);
    // outer face (normal outward), inner, top, bottom
    a.quad(A[3], A[0], B[0], B[3]);
    a.quad(A[1], A[2], B[2], B[1]);
    a.quad(A[0], A[1], B[1], B[0]);
    a.quad(A[2], A[3], B[3], B[2]);
  }
  // the inner arbor
  a.set(COL.polished, MAT.polished);
  cyl(a, 0, 0.07, 0, 0.06, 0.06, 0.92, lod === 0 ? 18 : 8, false, false);
  return a.geometry();
}

// ─────────────────────────────── the Orrery ───────────────────────────────

/** Orrery arm k (0..2): its height on the column, reach, planet radius and colour. */
export const ORRERY_ARMS = [
  { y: 52, reach: 90, r: 13, col: 0xc8743a, kind: MAT.copper, ring: false },
  { y: 86, reach: 145, r: 18, col: 0x5aa890, kind: MAT.verdigris, ring: false },
  { y: 118, reach: 200, r: 24, col: 0x8a9098, kind: MAT.steel, ring: true },
] as const;
export const ORRERY_SPEED = [1, 0.62, 0.38] as const;

/** Column with brass rings and the glowing brass sun on top (height ~160 m, real metres). */
export function orreryBaseGeo(lod: number): THREE.BufferGeometry {
  const a = new KAcc();
  const seg = lod === 0 ? 24 : 10;
  a.set(COL.iron, MAT.iron);
  lathe(a, [26, 0, 24, 8, 9, 14, 7, 150, 0, 150], seg);
  a.set(COL.polished, MAT.polished);
  for (const arm of ORRERY_ARMS) cyl(a, 0, arm.y - 3, 0, 10, 10, arm.y + 3, seg, true, true);
  a.set(COL.furnace, MAT.glow, 0, 1);
  sphere(a, 0, 162, 0, 14, lod === 0 ? 16 : 8);
  return a.geometry();
}

/** Arm k: a brass beam from the axis out to its planet (+X), the planet (ring on the last). Real metres. */
export function orreryArmGeo(k: number, lod: number): THREE.BufferGeometry {
  const a = new KAcc();
  const arm = ORRERY_ARMS[k];
  a.set(COL.brass, MAT.brass, 0.3);
  box(a, arm.reach / 2, arm.y, 0, arm.reach / 2, 1.6, 1.6);
  beam(a, 0, arm.y + 14, 0, arm.reach * 0.8, arm.y + 1.6, 0, 1.2);
  a.set(COL.polished, MAT.polished);
  cyl(a, arm.reach, arm.y - 2, 0, 2, 2, arm.y + arm.r * 0.3, 8, true, false);
  const c = C(arm.col);
  a.set(c, arm.kind, 0.5);
  sphere(a, arm.reach, arm.y + arm.r + 2, 0, arm.r, lod === 0 ? 18 : 8);
  if (arm.ring) {
    a.set(COL.polished, MAT.polished);
    withM(a, new THREE.Matrix4().makeTranslation(arm.reach, arm.y + arm.r + 2, 0).multiply(new THREE.Matrix4().makeRotationZ(0.35)), () => {
      annulus(a, 0, arm.r * 1.35, arm.r * 1.9, lod === 0 ? 28 : 12, true);
      annulus(a, 0, arm.r * 1.35, arm.r * 1.9, lod === 0 ? 28 : 12, false);
    });
  }
  return a.geometry();
}

// ─────────────────────────────── small things ───────────────────────────────

/** Lamp post 10 m: iron post, brass cap, a glowing lantern. */
export function lampGeo(lod: number): THREE.BufferGeometry {
  const a = new KAcc();
  a.set(COL.iron, MAT.iron);
  cyl(a, 0, 0, 0, 0.35, 0.25, 9, lod === 0 ? 6 : 4, false, false);
  a.set(COL.lamp, MAT.glow, 0, 1);
  box(a, 0, 9.6, 0, 0.6, 0.7, 0.6);
  a.set(COL.brass, MAT.brass, 0.4);
  lathe(a, [0.9, 10.3, 0, 11.0], lod === 0 ? 6 : 4);
  return a.geometry();
}

/** Signal lamp: a round lens 2.4 m (tinted per instance: green / red), facing ±Z. */
export function signalGeo(): THREE.BufferGeometry {
  const a = new KAcc();
  a.set(COL.dark, MAT.iron);
  box(a, 0, 0, 0, 1.8, 1.8, 0.7);
  a.set(COL.white, MAT.glow, 1, 1);
  box(a, 0, 0, 0.8, 1.3, 1.3, 0.1);
  box(a, 0, 0, -0.8, 1.3, 1.3, 0.1);
  return a.geometry();
}

/** Steam vent: a copper pipe stub with a brass cap and a grate. */
export function ventGeo(): THREE.BufferGeometry {
  const a = new KAcc();
  a.set(COL.copper, MAT.copper, 0.7);
  cyl(a, 0, 0, 0, 1.4, 1.2, 3.2, 8, false, false);
  a.set(COL.polished, MAT.polished);
  cyl(a, 0, 3.2, 0, 1.6, 1.6, 3.6, 8, false, true);
  a.set(COL.dark, MAT.iron);
  cyl(a, 0, 3.55, 0, 1.25, 1.25, 3.6, 8, true, false);
  return a.geometry();
}

// ─────────────────────────────── the kit ───────────────────────────────

export interface Kit {
  /** Moving parts (near, far) by key. */
  moving: Map<string, [THREE.BufferGeometry, THREE.BufferGeometry]>;
  /** Static parts (near, far) by key. */
  statics: Map<string, [THREE.BufferGeometry, THREE.BufferGeometry]>;
}

export function buildKit(): Kit {
  const moving = new Map<string, [THREE.BufferGeometry, THREE.BufferGeometry]>();
  const statics = new Map<string, [THREE.BufferGeometry, THREE.BufferGeometry]>();
  for (const t of TT_TEETH) {
    moving.set(`tt${t}`, [turntableGeo(t, 0), turntableGeo(t, 1)]);
    moving.set(`ttx${t}`, [turntableGeo(t, 0, true), turntableGeo(t, 1, true)]);
  }
  for (const t of COG_TEETH) {
    moving.set(`cog${t}`, [cogwheelGeo(t, 0), cogwheelGeo(t, 1)]);
    moving.set(`cogx${t}`, [cogwheelGeo(t, 0, true), cogwheelGeo(t, 1, true)]);
  }
  for (let vi = 0; vi < 9; vi++) {
    statics.set(`pframe${vi}`, [pistonFrameGeo(vi, 0), pistonFrameGeo(vi, 1)]);
    moving.set(`phead${vi}`, [pistonHeadGeo(vi, 0), pistonHeadGeo(vi, 1)]);
  }
  for (let li = 0; li < PEND_L.length; li++) {
    statics.set(`pendf${li}`, [pendFrameGeo(li, 0), pendFrameGeo(li, 1)]);
    moving.set(`penda${li}`, [pendArmGeo(li, 0), pendArmGeo(li, 1)]);
    const snap = pendArmGeo(li, 0, true);
    moving.set(`pendr${li}`, [snap, snap]);
  }
  moving.set('leaf', [leafGeo(0), leafGeo(1)]);
  statics.set('gate', [gateGeo(0), gateGeo(1)]);
  const clockG: [THREE.BufferGeometry, THREE.BufferGeometry] = [clockTowerGeo(0), clockTowerGeo(1)];
  statics.set('clock', clockG);
  // the same tower as a moving part (it falls)
  moving.set('clockm', clockG);
  const hand = handGeo();
  moving.set('hand', [hand, hand]);
  statics.set('sbase', [springBaseGeo(0), springBaseGeo(1)]);
  moving.set('scoil', [springCoilGeo(0), springCoilGeo(1)]);
  statics.set('obase', [orreryBaseGeo(0), orreryBaseGeo(1)]);
  for (let k = 0; k < ORRERY_ARMS.length; k++) moving.set(`oarm${k}`, [orreryArmGeo(k, 0), orreryArmGeo(k, 1)]);
  statics.set('lamp', [lampGeo(0), lampGeo(1)]);
  const sig = signalGeo();
  statics.set('signal', [sig, sig]);
  const vent = ventGeo();
  statics.set('vent', [vent, vent]);
  return { moving, statics };
}

/** Total vertices of a geometry set (BatchedMesh capacity). */
export function vertexCount(map: Map<string, [THREE.BufferGeometry, THREE.BufferGeometry]>): number {
  const uniq = new Set<THREE.BufferGeometry>();
  for (const [a, b] of map.values()) {
    uniq.add(a);
    uniq.add(b);
  }
  let n = 0;
  for (const g of uniq) n += g.getAttribute('position').count;
  return n;
}

export function disposeKit(kit: Kit): void {
  const uniq = new Set<THREE.BufferGeometry>();
  for (const [a, b] of kit.moving.values()) {
    uniq.add(a);
    uniq.add(b);
  }
  for (const [a, b] of kit.statics.values()) {
    uniq.add(a);
    uniq.add(b);
  }
  for (const g of uniq) g.dispose();
}
