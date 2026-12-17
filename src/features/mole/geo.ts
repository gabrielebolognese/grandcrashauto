import * as THREE from 'three';
import { Geo } from '../colossus/geo';

/**
 * T6-N08 · Mole geometry (original design, all procedural, vertex-coloured, flat).
 * Machine frame: origin = centre of the cutter face, +Z forward (the bore direction), +X left, Y up.
 *  - cutter: the rotating head (spins about Z): face plates, 6 spokes with disc cutters, muck slots, a centre cone.
 *  - shield: the 12 m skin behind the head, the bulkhead with thrust rams, the ring erector, beacons.
 *  - gantry: one back-up car (14 m, centred), floor on the tunnel invert (y = −5.1): decks, tanks, cabinets, belt.
 *  - ring: one lining ring (1.5 m, inner radius 6.6) seen from inside: 6 segments, bolt pockets, walkway, rails,
 *    the conveyor and its rollers, the vent duct, the cable tray and the work-light strip (vertex colour > 1 = glow).
 *  - chamber: the rock face in front of the cutter (inner faces only: the head cam sits inside it).
 *  - portal: a concrete collar + headwall (axis +Z).
 */

export const R_SHIELD = 7;
export const R_IN = 6.6;
export const R_OUT = 7.05;
export const SHIELD_LEN = 12;
export const INVERT_Y = -5.1;

export const MC = {
  yellow: 0xf4c21f,
  yellowD: 0xc9971a,
  orange: 0xff7a2e,
  dark: 0x2e3036,
  dark2: 0x1c1d21,
  steel: 0x9aa0a8,
  steelD: 0x6c7078,
  teal: 0x2fb3a8,
  white: 0xeeeeea,
  red: 0xd8393a,
  blue: 0x3a6fd8,
  concrete: 0xb9b4aa,
  concreteD: 0x8f8a82,
  rock: 0x6b5f52,
  rockD: 0x4b4239,
  belt: 0x232327,
  duct: 0xf1d35a,
  light: 0xfff2c8,
};

const _c = new THREE.Color();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _n = new THREE.Vector3();

/** One quad (a b c d counter-clockwise seen from the normal side), flat colour (r g b may exceed 1 = glow). */
function quad(g: Geo, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, r: number, gg: number, bb: number): void {
  // diagonal cross: robust when two corners coincide (discs reaching the centre)
  _a.subVectors(c, a);
  _b.subVectors(d, b);
  _n.crossVectors(_a, _b).normalize();
  const P = g.pos, N = g.nrm, C = g.col;
  const push = (v: THREE.Vector3) => {
    P.push(v.x, v.y, v.z);
    N.push(_n.x, _n.y, _n.z);
    C.push(r, gg, bb);
  };
  push(a);
  push(b);
  push(c);
  push(a);
  push(c);
  push(d);
}

const _p0 = new THREE.Vector3(), _p1 = new THREE.Vector3(), _p2 = new THREE.Vector3(), _p3 = new THREE.Vector3();

/**
 * A tube about the Z axis from z0 to z1 at radius r. inward = faces look at the axis. col(i, a) returns a colour hex
 * for segment i at angle a (0 = top, + toward +X), and `k` brightness multiplier per segment via shade(a).
 */
function tube(g: Geo, r: number, z0: number, z1: number, segs: number, inward: boolean, col: (i: number, a: number) => number, shade?: (a: number) => number): void {
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2, a1 = ((i + 1) / segs) * Math.PI * 2;
    const am = (a0 + a1) / 2;
    _c.setHex(col(i, am));
    const k = shade ? shade(am) : 1;
    _p0.set(Math.sin(a0) * r, Math.cos(a0) * r, z0);
    _p1.set(Math.sin(a1) * r, Math.cos(a1) * r, z0);
    _p2.set(Math.sin(a1) * r, Math.cos(a1) * r, z1);
    _p3.set(Math.sin(a0) * r, Math.cos(a0) * r, z1);
    // outward winding: p0 p3 p2 p1 (normal away from the axis) given +x = sin, +y = cos
    if (inward) quad(g, _p0, _p1, _p2, _p3, _c.r * k, _c.g * k, _c.b * k);
    else quad(g, _p0, _p3, _p2, _p1, _c.r * k, _c.g * k, _c.b * k);
  }
}

/** An annulus disc at z between r0 and r1 facing +Z (front) or −Z. */
function disc(g: Geo, r0: number, r1: number, z: number, segs: number, front: boolean, color: (i: number) => number): void {
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2, a1 = ((i + 1) / segs) * Math.PI * 2;
    _c.setHex(color(i));
    _p0.set(Math.sin(a0) * r0, Math.cos(a0) * r0, z);
    _p1.set(Math.sin(a0) * r1, Math.cos(a0) * r1, z);
    _p2.set(Math.sin(a1) * r1, Math.cos(a1) * r1, z);
    _p3.set(Math.sin(a1) * r0, Math.cos(a1) * r0, z);
    if (front) quad(g, _p0, _p3, _p2, _p1, _c.r, _c.g, _c.b);
    else quad(g, _p0, _p1, _p2, _p3, _c.r, _c.g, _c.b);
  }
}

/** The rotating cutter head (spins about Z). */
export function buildCutter(lod = 0): THREE.BufferGeometry {
  const g = new Geo(31, 0);
  g.rust = 0.04;
  const segs = lod ? 16 : 36;
  // body: a shallow drum, the face at z = 0.4 (a little proud of the shield)
  tube(g, R_SHIELD + 0.05, -1.1, 0.35, segs, false, () => MC.yellowD);
  disc(g, 1.4, R_SHIELD + 0.05, 0.35, segs, true, (i) => (i % 6 === 3 ? MC.dark2 : MC.yellow));
  disc(g, 0, 1.4, 0.35, 12, true, () => MC.dark);
  // centre cone
  g.box(0, 0, 0.9, 1.1, 1.1, 0.6, MC.steel, 0, 0, Math.PI / 4);
  g.box(0, 0, 1.45, 0.55, 0.55, 0.35, MC.steelD, 0, 0, Math.PI / 4);
  // 6 spokes with disc cutters, muck slots between them
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    g.box(sa * 3.6, ca * 3.6, 0.62, 0.55, 3.2, 0.28, MC.orange, 0, 0, -a);
    if (lod === 0) {
      for (let j = 0; j < 6; j++) {
        const rr = 1.6 + j * 0.95 + (k & 1) * 0.45;
        if (rr > R_SHIELD - 0.4) break;
        const x = sa * rr, y = ca * rr;
        g.box(x, y, 0.98, 0.16, 0.36, 0.36, MC.steel, 0, 0, -a);
        g.box(x, y, 0.82, 0.3, 0.42, 0.14, MC.dark, 0, 0, -a);
      }
      // a muck slot (dark) and its scraper teeth, between spokes
      const b = a + Math.PI / 6;
      const cb = Math.cos(b), sb = Math.sin(b);
      g.box(sb * 5.2, cb * 5.2, 0.4, 0.42, 1.25, 0.04, MC.dark2, 0, 0, -b);
      for (let j = -1; j <= 1; j++) g.box(sb * (5.2 + j * 0.8) + cb * 0.55, cb * (5.2 + j * 0.8) - sb * 0.55, 0.62, 0.12, 0.3, 0.2, MC.steel, 0, 0, -b);
    }
  }
  // gauge cutters round the rim
  if (lod === 0) {
    for (let k = 0; k < 18; k++) {
      const a = (k / 18) * Math.PI * 2;
      g.box(Math.sin(a) * 6.75, Math.cos(a) * 6.75, 0.6, 0.18, 0.3, 0.28, MC.steel, 0, 0, -a);
    }
  }
  return g.toGeometry();
}

/** Shield skin + bulkhead + rams + erector (static with the machine). */
export function buildShield(lod = 0): THREE.BufferGeometry {
  const g = new Geo(37, 0);
  g.rust = 0.05;
  const segs = lod ? 16 : 36;
  const z0 = -SHIELD_LEN, z1 = -1.1;
  tube(g, R_SHIELD, z0, z1, segs, false, (i) => (i % 9 === 0 ? MC.yellowD : MC.yellow));
  tube(g, R_SHIELD - 0.25, z0, z1, segs, true, () => MC.dark);
  // tail rim (the ring-build end) and the bulkhead behind the head
  disc(g, R_SHIELD - 0.25, R_SHIELD, z0, segs, false, () => MC.steelD);
  disc(g, 0, R_SHIELD - 0.25, -4.2, segs, false, (i) => (i % 2 ? MC.yellowD : MC.yellow));
  if (lod === 0) {
    // hazard stripes on the bulkhead rim
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      g.box(Math.sin(a) * 6.25, Math.cos(a) * 6.25, -4.25, 0.7, 0.28, 0.06, k & 1 ? MC.dark2 : MC.yellow, 0, 0, -a);
    }
    // 14 thrust rams from the bulkhead to the last ring
    for (let k = 0; k < 14; k++) {
      const a = (k / 14) * Math.PI * 2 + 0.1;
      const x = Math.sin(a) * 6.2, y = Math.cos(a) * 6.2;
      g.beam(x, y, -4.4, x, y, -11.4, 0.42, 0.42, MC.steel);
      g.beam(x, y, -4.4, x, y, -7.5, 0.6, 0.6, MC.yellowD);
      g.box(x, y, -11.6, 0.5, 0.5, 0.15, MC.dark);
    }
    // the ring erector (a rotating arm) and the screw conveyor rising out of the invert
    g.ringX(-9, 4.8, 0.3, 0.35, 16, MC.teal);
    g.beam(0, 0, -8.6, 0, 4.4, -9.2, 0.9, 0.9, MC.teal);
    g.box(0, 4.6, -9.4, 1.2, 0.5, 0.9, MC.dark);
    g.beam(0.5, -4.6, -4.4, 1.2, 1.8, -11.8, 1.3, 1.3, MC.steelD);
    // operator cabin on the left
    g.box(3.4, -2.2, -8, 1.3, 1.1, 1.7, MC.white);
    g.box(3.4, -2.0, -6.28, 1.05, 0.6, 0.03, MC.blue);
    // beacons (glow)
    for (const s of [-1, 1]) g.box(s * 4.6, 3.9, -4.5, 0.25, 0.25, 0.2, MC.orange);
  }
  return g.toGeometry();
}

/** One back-up gantry car (14 m long, centred on the tunnel axis; floor on the invert). */
export function buildGantry(): THREE.BufferGeometry {
  const g = new Geo(41, 0);
  g.rust = 0.03;
  const L = 7;
  const y0 = INVERT_Y + 0.9;
  // wheels on the rails
  for (const z of [-L + 1, L - 1]) for (const x of [-2.4, 2.4]) g.box(x, INVERT_Y + 0.45, z, 0.18, 0.4, 0.4, MC.dark);
  // portal frames + longitudinal beams
  for (const z of [-L + 0.4, 0, L - 0.4]) {
    for (const x of [-3.3, 3.3]) g.box(x, y0 + 3.6, z, 0.22, 3.7, 0.22, MC.yellow);
    g.box(0, y0 + 7.3, z, 3.5, 0.22, 0.22, MC.yellow);
  }
  for (const x of [-3.3, 3.3]) {
    g.box(x, y0, 0, 0.24, 0.24, L, MC.yellowD);
    g.box(x, y0 + 3.4, 0, 0.2, 0.2, L, MC.yellowD);
    g.box(x, y0 + 7.3, 0, 0.2, 0.2, L, MC.yellowD);
  }
  // decks
  g.box(0, y0 + 0.2, 0, 3.2, 0.08, L, MC.steelD);
  g.box(0, y0 + 3.55, 0, 3.2, 0.08, L, MC.steelD);
  // lower deck: tanks / cabinets / a transformer
  g.box(1.6, y0 + 1.3, -3.5, 1.2, 1.0, 2.2, MC.blue);
  g.box(-1.5, y0 + 1.2, -3.2, 1.0, 0.9, 1.4, MC.white);
  g.box(-1.5, y0 + 1.1, 2.8, 1.2, 0.8, 2.6, MC.teal);
  g.box(1.6, y0 + 1.2, 3.2, 1.1, 0.9, 1.6, MC.red);
  // upper deck: grout tanks (round-ish: two crossed boxes), a control room with a lit window
  for (const z of [-4, -1.5]) {
    g.box(1.8, y0 + 4.6, z, 0.9, 0.9, 1.1, MC.white);
    g.box(1.8, y0 + 4.6, z, 1.15, 0.65, 1.1, MC.white);
  }
  g.box(-1.6, y0 + 4.9, 2.5, 1.4, 1.25, 2.4, MC.white);
  g.box(-1.6, y0 + 5.1, 0.08, 1.1, 0.5, 0.02, MC.light);
  // handrails
  for (const x of [-3.15, 3.15]) g.box(x, y0 + 4.45, 0, 0.04, 0.04, L, MC.yellow);
  // the belt along the right on top (muck going out), rollers
  g.box(-2.3, y0 + 7.65, 0, 0.75, 0.08, L, MC.belt);
  g.box(-2.3, y0 + 7.75, 0, 0.62, 0.08, L, MC.rockD);
  for (let k = -3; k <= 3; k++) g.box(-2.3, y0 + 7.5, k * 2, 0.8, 0.07, 0.07, MC.steel);
  // every car carries a lining segment on its bogie (the next rings going forward)
  g.box(0, y0 + 0.75, 5.4, 2.1, 0.32, 0.7, MC.concrete);
  // a work lamp under the top beam (glow colour > 1 in the shader's range: the vc material shows it bright)
  g.box(0, y0 + 7.05, 0, 0.5, 0.06, 0.25, MC.light);
  return g.toGeometry();
}

/**
 * One lining ring seen from inside (axis Z, centred, 1.5 m + overlap). lod 0 = full kit (≈ 300 tris), lod 1 = the
 * inner wall + floor only (≈ 40 tris). Colours > 1 (the light strip) bloom.
 */
export function buildRing(step: number, lod = 0): THREE.BufferGeometry {
  const g = new Geo(53, 0);
  g.rust = 0;
  const h = step * 0.5 + 0.03;
  const segs = lod ? 12 : 30;
  // the 6 segments: a dark joint every 5th facet (lod 0); light falls off toward the invert
  const shade = (a: number) => 0.5 + 0.5 * Math.max(0, Math.cos(a - 0.55));
  tube(g, R_IN, -h, h, segs, true, (i) => (lod === 0 && i % 5 === 0 ? MC.concreteD : MC.concrete), shade);
  if (lod === 0) {
    // the ring joint (a dark band at one end) + the outer skin (x-ray / portal views from outside)
    tube(g, R_IN - 0.01, h - 0.1, h, segs, true, () => MC.dark);
    tube(g, R_OUT, -h, h, 12, false, () => MC.concreteD);
    // bolt pockets
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2 + 0.3;
      g.box(Math.sin(a) * (R_IN - 0.02), Math.cos(a) * (R_IN - 0.02), h - 0.3, 0.12, 0.12, 0.05, MC.dark, 0, 0, -a);
    }
    // walkway + rails on the invert fill
    g.box(0, INVERT_Y - 0.05, 0, 3.8, 0.12, h, MC.concreteD);
    for (const x of [-2.4, 2.4]) g.box(x, INVERT_Y + 0.08, 0, 0.07, 0.08, h, MC.steel);
    g.box(-1.0, INVERT_Y + 0.02, 0, 0.6, 0.04, h - 0.1, MC.steelD);
    // the conveyor on the right wall: frame, belt with muck, a roller per ring
    g.box(-4.75, 0.9, 0, 0.55, 0.06, h, MC.belt);
    g.box(-4.75, 0.98, 0, 0.42, 0.06, h, MC.rock);
    g.box(-4.75, 0.78, 0, 0.62, 0.05, 0.06, MC.steel);
    g.box(-5.3, 0.6, 0, 0.06, 0.4, 0.06, MC.steelD);
    // the vent duct (top right) and the cable tray (left)
    g.box(-2.6, 5.4, 0, 0.75, 0.75, h, MC.duct);
    g.box(5.25, 1.6, 0, 0.12, 0.35, h, MC.steelD);
    g.box(5.15, 1.75, 0, 0.06, 0.12, h, MC.red);
    // the work-light strip (left, high): bright vertex colour → bloom
    const lx = 4.1, ly = 4.9;
    g.box(lx, ly, 0, 0.12, 0.1, h * 0.6, 0xffffff);
    const n = g.col.length;
    for (let i = n - 36 * 3; i < n; i++) g.col[i] = g.col[i] * 3.2;
  } else {
    g.box(0, INVERT_Y - 0.05, 0, 3.8, 0.12, h, MC.concreteD);
  }
  return g.toGeometry();
}

/** The rock face in front of the cutter (inside faces; the head cam looks back at the face from in here). */
export function buildChamber(): THREE.BufferGeometry {
  const g = new Geo(61, 0);
  g.rust = 0;
  let s = 7;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  tube(g, R_SHIELD + 0.3, -SHIELD_LEN - 2, 9, 24, true, () => (rnd() < 0.5 ? MC.rock : MC.rockD), (a) => 0.55 + 0.25 * Math.cos(a));
  disc(g, 0, R_SHIELD + 0.3, 9, 24, false, () => (rnd() < 0.5 ? MC.rockD : MC.rock));
  // boulders and seams on the face
  for (let k = 0; k < 18; k++) {
    const a = rnd() * Math.PI * 2, r = rnd() * 6.4;
    g.box(Math.sin(a) * r, Math.cos(a) * r, 8.7, 0.3 + rnd() * 0.7, 0.3 + rnd() * 0.6, 0.4, rnd() < 0.5 ? 0x7d6e5c : 0x5a5047, rnd(), rnd(), rnd());
  }
  return g.toGeometry();
}

/** A concrete portal collar + headwall, tunnel axis +Z (into the ground), the mouth at z = 0, the outside at −Z. */
export function buildPortal(): THREE.BufferGeometry {
  const g = new Geo(67, 0);
  g.rust = 0;
  tube(g, R_OUT + 0.9, -1.2, 3, 24, false, () => MC.concrete);
  tube(g, R_IN, -1.2, 3, 24, true, () => MC.concreteD);
  disc(g, R_IN, R_OUT + 0.9, -1.2, 24, false, (i) => (i % 2 ? MC.yellow : MC.dark2));
  // the headwall (the face the mouth sits in) and two low wing walls flaring outward
  g.box(0, 2.5, 0.8, R_OUT + 4, 8.5, 0.6, MC.concreteD);
  for (const s of [-1, 1]) g.box(s * (R_OUT + 3.6), -2.2, -2.2, 0.6, 2.6, 3.2, MC.concreteD, 0, -s * 0.35, 0);
  // a lamp over the mouth
  g.box(0, R_OUT + 1.4, -1.3, 0.7, 0.15, 0.15, MC.light);
  return g.toGeometry();
}
