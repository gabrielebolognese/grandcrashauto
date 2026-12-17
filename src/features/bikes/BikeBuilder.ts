import * as THREE from 'three';
import { box, cyl, cylX, cylZ, extrude, lathe } from '../../world/props/GeoBuilder';
import { M, seg, VehGeoBuilder } from '../fleet/gen/VehGeoBuilder';
import { PART } from '../fleet/types';
import type { BikeSpec } from './defs';
import { len3 } from '../../core/math';

/**
 * V06 · Bike geometry in the V01 fleet layout (VehGeoBuilder: paint mask, part bits, lamp lenses) → rendered through
 * the fleet batches (one shared material, +0 draw calls). L0 has no wheels (the fleet's wheel layer draws two half
 * tyres back to back per axle), L1 bakes them. Original shapes: a faired sport bike, a step-through scooter, a
 * long-travel scrambler, a long low cruiser and a utility quad.
 */

const PAINT = 0xffffff;
const DARK = 0x18191c;
const FRAME = 0x2a2c31;
const CHROME = 0xd3d7db;
const STEEL = 0x8d939a;
const SEAT = 0x1f1d1c;
const TYRE = 0x1b1d20;
const HEAD = 0xfff3d9;
const TAIL = 0xe2251f;
const AMBER = 0xff9a2a;
const GLASS = 0x2a3848;
const LAMP = 0.25;

/** Side profile [z, y][] extruded across x (width), centred on x = 0 (or at x). */
function side(b: VehGeoBuilder, pts: number[][], width: number, color: number, part: number, paint = 0, x = 0, bevel = 0.015): void {
  const g = extrude(pts, width, Math.min(bevel, width * 0.3), 3).rotateY(-Math.PI / 2);
  b.add(g, color, { paint, part }, M(x));
  g.dispose();
}

/** A round tube from a to b (radius r). */
function tube(b: VehGeoBuilder, a: number[], c: number[], r: number, color: number, part: number, n = 6): void {
  const g = cyl(1, 1, 1, n);
  b.add(g, color, { part }, seg(a[0], a[1], a[2], c[0], c[1], c[2], r, r));
  g.dispose();
}

/** Mudguard: an open arc shell over a wheel (axis along x), from angle a0 to a1 (0 = top, + = toward the front). */
function fender(b: VehGeoBuilder, z: number, y: number, r: number, w: number, a0: number, a1: number, color: number, part: number, paint = 0, x = 0): void {
  const g = new THREE.CylinderGeometry(r, r, w, 14, 1, true, Math.PI / 2 + a0, a1 - a0).rotateZ(Math.PI / 2);
  // close it (both sides drawn): a copy with flipped winding inside
  b.add(g, color, { paint, part }, M(x, y, z));
  const inner = g.clone();
  const idx = inner.index;
  if (idx) {
    const arr = idx.array as Uint16Array | Uint32Array;
    for (let i = 0; i < arr.length; i += 3) {
      const t = arr[i];
      arr[i] = arr[i + 2];
      arr[i + 2] = t;
    }
  }
  const nn = inner.getAttribute('normal') as THREE.BufferAttribute;
  for (let i = 0; i < nn.count; i++) nn.setXYZ(i, -nn.getX(i), -nn.getY(i), -nn.getZ(i));
  b.add(inner, DARK, { part }, M(x, y, z, 0, 0, 0, 0.98, 0.98, 0.98));
  inner.dispose();
  g.dispose();
}

function lamp(b: VehGeoBuilder, color: number, r: number, x: number, y: number, z: number, dir: 1 | -1, part: number): void {
  const g = cylZ(r, 0.05, 10);
  b.add(g, color, { paint: LAMP, part }, M(x, y, z + dir * 0.02));
  g.dispose();
  const h = cylZ(r * 1.12, 0.08, 10);
  b.add(h, DARK, { part }, M(x, y, z - dir * 0.03));
  h.dispose();
}

/** Baked tyres for L1 (two-wheelers one tyre on the centre line, quads one per side). */
function l1Wheels(b: VehGeoBuilder, s: BikeSpec): void {
  for (const [z, r, w] of [[s.zF, s.rF, s.wF], [s.zR, s.rR, s.wR]]) {
    const xs = s.track > 0 ? [s.track, -s.track] : [0];
    for (const x of xs) {
      const g = cylX(r, w, 9);
      b.add(g, TYRE, { part: PART.misc, ao: false }, M(x, r, z));
      g.dispose();
    }
  }
}

/** Steering head, fork legs, triple clamp, bars + grips, mirrors. */
function frontEnd(b: VehGeoBuilder, s: BikeSpec, lod: 0 | 1, forkCol = CHROME): { headY: number; headZ: number } {
  const t = Math.tan((s.rake * Math.PI) / 180);
  const headY = s.barY - 0.12;
  const headZ = s.zF - (headY - s.rF) * t;
  const fx = Math.max(0.065, s.wF / 2 + 0.03);
  for (const x of lod ? [0] : [fx, -fx]) {
    tube(b, [x, s.rF, s.zF], [x, headY, headZ], lod ? 0.05 : 0.026, forkCol, PART.front);
    if (!lod) tube(b, [x, s.rF + (headY - s.rF) * 0.55, s.zF - (headY - s.rF) * 0.55 * t], [x, headY, headZ], 0.034, DARK, PART.front);
  }
  b.add(box(fx * 2 + 0.06, 0.05, 0.1), FRAME, { part: PART.front }, M(0, headY, headZ));
  // bars: a bend up to the grips
  const gy = s.barY, gz = s.barZ;
  tube(b, [0, headY + 0.02, headZ], [0, gy - 0.02, gz + 0.02], 0.02, DARK, PART.front);
  tube(b, [s.barW, gy, gz], [-s.barW, gy, gz], 0.016, lod ? DARK : CHROME, PART.front);
  if (!lod) {
    for (const x of [s.barW, -s.barW]) {
      b.add(cylX(0.022, 0.11, 6), DARK, { part: PART.front }, M(x * 0.96, gy, gz));
      tube(b, [x * 0.8, gy, gz], [x * 0.95, gy + 0.16, gz - 0.02], 0.007, DARK, PART.front, 4);
      b.add(box(0.08, 0.05, 0.02), DARK, { part: PART.front }, M(x * 0.95, gy + 0.18, gz - 0.02));
    }
  }
  return { headY, headZ };
}

function wheelHubs(b: VehGeoBuilder, s: BikeSpec): void {
  if (s.track > 0) return;
  // brake discs on the front wheel, a sprocket at the rear (beside the half tyres)
  for (const x of [s.wF / 2 + 0.012, -(s.wF / 2 + 0.012)]) b.add(cylX(s.rF * 0.62, 0.006, 14), STEEL, { part: PART.front }, M(x, s.rF, s.zF));
  b.add(cylX(s.rR * 0.5, 0.01, 12), DARK, { part: PART.rear }, M(s.wR / 2 + 0.015, s.rR, s.zR));
}

function swingarm(b: VehGeoBuilder, s: BikeSpec, pivotY: number, pivotZ: number, col = FRAME): void {
  const x = s.wR / 2 + 0.035;
  for (const sx of [x, -x]) tube(b, [sx, pivotY, pivotZ], [sx, s.rR, s.zR], 0.03, col, PART.rear);
  // shock
  tube(b, [0, pivotY + 0.05, pivotZ - 0.15], [0, s.seatY - 0.12, s.seatZ + 0.15], 0.03, AMBER, PART.rear);
}

function engine(b: VehGeoBuilder, s: BikeSpec, y: number, z: number, w: number, h: number, l: number, finCol = CHROME): void {
  b.add(box(w, h, l), DARK, { part: PART.mid }, M(0, y, z));
  // cylinder bank with fins
  const n = 4;
  for (let i = 0; i < n; i++) b.add(box(w * 1.12, 0.018, l * 0.55), finCol, { part: PART.mid }, M(0, y + h / 2 + 0.03 + i * 0.035, z + l * 0.12));
  b.add(cylX(h * 0.32, w * 1.05, 10), STEEL, { part: PART.mid }, M(0, y - h * 0.12, z - l * 0.18));
}

function exhaust(b: VehGeoBuilder, from: number[], to: number[], r: number, col = CHROME): void {
  tube(b, from, to, r, col, PART.rear, 10);
  const d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  const L = len3(d[0], d[1], d[2]) || 1;
  const tip = [to[0] + (d[0] / L) * 0.02, to[1] + (d[1] / L) * 0.02, to[2] + (d[2] / L) * 0.02];
  tube(b, to, tip, r * 0.7, DARK, PART.rear, 10);
}

// ─────────────────────────────── the five models ───────────────────────────────
function sport(b: VehGeoBuilder, s: BikeSpec, lod: 0 | 1): void {
  const { headY, headZ } = frontEnd(b, s, lod, 0xc9a646);
  engine(b, s, 0.45, 0.02, 0.3, 0.3, 0.48);
  // tank + tail in one painted sweep, seat on top
  side(b, [[headZ - 0.02, headY + 0.02], [0.18, 0.99], [-0.06, 0.93], [-0.14, 0.8], [-0.2, 0.62], [0.2, 0.6], [headZ - 0.04, headY - 0.22]], 0.34, PAINT, PART.mid, 1);
  side(b, [[-0.12, 0.8], [-0.4, 0.84], [-0.76, 0.96], [-0.86, 0.95], [-0.62, 0.74], [-0.2, 0.66]], 0.24, PAINT, PART.trunk, 1);
  side(b, [[-0.08, 0.83], [-0.42, 0.87], [-0.52, 0.86], [-0.48, 0.81], [-0.1, 0.78]], 0.26, SEAT, PART.mid);
  // full fairing: nose with twin lamps, side panels down to the belly pan, a smoked screen
  side(b, [[headZ + 0.3, 0.86], [headZ + 0.22, 1.0], [headZ + 0.05, 1.04], [headZ - 0.08, 0.96], [headZ - 0.12, 0.7], [0.0, 0.42], [-0.08, 0.28], [0.3, 0.26], [headZ + 0.18, 0.6]], 0.46, PAINT, PART.bumperF, 1);
  side(b, [[headZ + 0.22, 1.0], [headZ + 0.02, 1.16], [headZ - 0.06, 1.15], [headZ + 0.02, 1.02]], 0.3, GLASS, PART.glass, 0.5);
  if (!lod) {
    for (const x of [0.09, -0.09]) b.add(box(0.12, 0.05, 0.04), HEAD, { paint: LAMP, part: PART.front }, M(x, 0.9, headZ + 0.3, 0.25, x > 0 ? 0.35 : -0.35, 0));
    b.add(box(0.12, 0.035, 0.03), TAIL, { paint: LAMP, part: PART.trunk }, M(0, 0.93, -0.86));
    for (const x of [0.1, -0.1]) b.add(box(0.05, 0.025, 0.03), AMBER, { paint: LAMP, part: PART.trunk }, M(x, 0.88, -0.84));
    // race number roundel, rear sets
    b.add(cylX(0.11, 0.47, 14), 0xf4f2ee, { part: PART.bumperF }, M(0, 0.62, 0.2));
    for (const x of [0.18, -0.18]) b.add(cylX(0.012, 0.08, 4), STEEL, { part: PART.mid }, M(x, 0.42, -0.32));
    wheelHubs(b, s);
  }
  swingarm(b, s, 0.42, -0.18, STEEL);
  // under-tail exhaust stub
  exhaust(b, [-0.1, 0.34, -0.1], [-0.13, 0.56, -0.62], 0.05);
  fender(b, s.zF, s.rF, s.rF + 0.035, s.wF + 0.04, -0.2, 0.95, PAINT, PART.front, 1);
  if (lod) l1Wheels(b, s);
}

function scooter(b: VehGeoBuilder, s: BikeSpec, lod: 0 | 1): void {
  const { headY, headZ } = frontEnd(b, s, lod, DARK);
  // leg shield + floorboard + the round rear body
  side(b, [[headZ + 0.12, 0.3], [headZ + 0.18, 0.62], [headZ + 0.08, headY + 0.02], [headZ - 0.06, headY], [headZ - 0.02, 0.6], [headZ - 0.12, 0.3]], 0.44, PAINT, PART.bumperF, 1);
  b.add(box(0.36, 0.08, 0.62), DARK, { part: PART.mid }, M(0, 0.3, 0.02));
  side(b, [[-0.04, 0.32], [-0.08, 0.64], [-0.3, 0.74], [-0.62, 0.72], [-0.82, 0.56], [-0.78, 0.36], [-0.5, 0.26]], 0.46, PAINT, PART.trunk, 1, 0, 0.04);
  side(b, [[-0.1, 0.77], [-0.5, 0.8], [-0.62, 0.79], [-0.6, 0.72], [-0.12, 0.72]], 0.3, SEAT, PART.mid);
  // headset cowl with the lamp, front mudguard
  b.add(box(0.26, 0.12, 0.18), PAINT, { paint: 1, part: PART.front }, M(0, s.barY + 0.04, s.barZ + 0.02));
  if (!lod) {
    lamp(b, HEAD, 0.06, 0, s.barY + 0.04, s.barZ + 0.12, 1, PART.front);
    b.add(box(0.14, 0.04, 0.03), TAIL, { paint: LAMP, part: PART.trunk }, M(0, 0.6, -0.84));
    b.add(cylX(0.06, 0.18, 10), STEEL, { part: PART.mid }, M(0, 0.3, -0.42)); // engine case
    exhaust(b, [-0.12, 0.26, -0.3], [-0.16, 0.34, -0.72], 0.04);
    // a little rear rack
    tube(b, [0.12, 0.8, -0.62], [0.12, 0.8, -0.86], 0.01, CHROME, PART.trunk, 4);
    tube(b, [-0.12, 0.8, -0.62], [-0.12, 0.8, -0.86], 0.01, CHROME, PART.trunk, 4);
    tube(b, [0.12, 0.8, -0.86], [-0.12, 0.8, -0.86], 0.01, CHROME, PART.trunk, 4);
  }
  fender(b, s.zF, s.rF, s.rF + 0.04, s.wF + 0.05, -0.4, 1.1, PAINT, PART.front, 1);
  if (lod) l1Wheels(b, s);
}

function dirt(b: VehGeoBuilder, s: BikeSpec, lod: 0 | 1): void {
  const { headY, headZ } = frontEnd(b, s, lod, 0xc9a646);
  engine(b, s, 0.5, 0.02, 0.24, 0.28, 0.36, STEEL);
  // slim tank, long flat seat, tall plastics
  side(b, [[headZ - 0.04, headY - 0.02], [0.1, 1.04], [-0.12, 0.98], [-0.1, 0.78], [0.22, 0.74], [headZ - 0.06, headY - 0.2]], 0.3, PAINT, PART.mid, 1);
  side(b, [[0.02, 0.99], [-0.62, 0.99], [-0.66, 0.95], [-0.08, 0.93]], 0.22, SEAT, PART.mid);
  side(b, [[-0.1, 0.94], [-0.62, 0.95], [-0.95, 1.02], [-0.98, 0.98], [-0.6, 0.82], [-0.16, 0.76]], 0.2, PAINT, PART.trunk, 1);
  // number plate up front, the beak mudguard high over the wheel
  side(b, [[headZ + 0.06, headY - 0.04], [headZ + 0.02, headY + 0.14], [headZ - 0.04, headY + 0.12], [headZ - 0.01, headY - 0.08]], 0.26, 0xf4f2ee, PART.bumperF);
  side(b, [[s.zF + 0.42, s.rF + 0.34], [s.zF, s.rF + 0.46], [s.zF - 0.32, s.rF + 0.42], [s.zF - 0.3, s.rF + 0.36], [s.zF, s.rF + 0.4]], 0.16, PAINT, PART.bumperF, 1);
  if (!lod) {
    lamp(b, HEAD, 0.05, 0, headY + 0.03, headZ + 0.08, 1, PART.front);
    b.add(box(0.08, 0.03, 0.03), TAIL, { paint: LAMP, part: PART.trunk }, M(0, 0.97, -0.97));
    wheelHubs(b, s);
    // radiator shrouds
    for (const x of [0.15, -0.15]) b.add(box(0.03, 0.2, 0.22), PAINT, { paint: 1, part: PART.mid }, M(x, 0.8, 0.26, 0, 0, x > 0 ? 0.15 : -0.15));
  }
  swingarm(b, s, 0.46, -0.16, STEEL);
  // high pipe tucked under the side panel
  exhaust(b, [-0.12, 0.5, 0.1], [-0.17, 0.78, -0.5], 0.04);
  tube(b, [-0.17, 0.78, -0.5], [-0.17, 0.84, -0.86], 0.055, STEEL, PART.rear, 10);
  if (lod) l1Wheels(b, s);
}

function cruiser(b: VehGeoBuilder, s: BikeSpec, lod: 0 | 1): void {
  const { headY, headZ } = frontEnd(b, s, lod, CHROME);
  // V-twin: two chrome barrels in a V over the crankcase
  b.add(box(0.28, 0.24, 0.42), STEEL, { part: PART.mid }, M(0, 0.36, 0.05));
  for (const [dz, rx] of [[0.14, 0.55], [-0.06, -0.55]] as const) {
    const g = cyl(0.085, 0.095, 0.32, 12);
    b.add(g, CHROME, { part: PART.mid }, M(0, 0.6, 0.05 + dz, rx, 0, 0));
    g.dispose();
  }
  // frame downtube + backbone
  tube(b, [0, headY - 0.06, headZ], [0, 0.3, 0.32], 0.03, DARK, PART.mid);
  tube(b, [0, headY + 0.02, headZ], [0, 0.72, -0.4], 0.03, DARK, PART.mid);
  // teardrop tank on the backbone, low seat with a backrest, deep fenders
  const tank = lathe([[0, 0], [0.09, 0.04], [0.13, 0.18], [0.12, 0.34], [0.07, 0.46], [0, 0.5]], lod ? 8 : 14);
  b.add(tank, PAINT, { paint: 1, part: PART.mid }, M(0, 0.86, 0.18, -Math.PI / 2 + 0.12, 0, 0, 1.15, 1, 0.85));
  tank.dispose();
  side(b, [[-0.04, 0.72], [-0.3, 0.66], [-0.5, 0.7], [-0.56, 0.78], [-0.48, 0.8], [-0.3, 0.72], [-0.06, 0.78]], 0.34, SEAT, PART.mid);
  tube(b, [0, 0.74, -0.58], [0, 1.08, -0.68], 0.02, CHROME, PART.trunk);
  b.add(box(0.2, 0.18, 0.06), SEAT, { part: PART.trunk }, M(0, 1.02, -0.66));
  fender(b, s.zR, s.rR, s.rR + 0.06, s.wR + 0.08, -1.1, 0.5, PAINT, PART.trunk, 1);
  fender(b, s.zF, s.rF, s.rF + 0.05, s.wF + 0.06, -0.5, 1.0, PAINT, PART.front, 1);
  if (!lod) {
    lamp(b, HEAD, 0.1, 0, headY - 0.04, headZ + 0.14, 1, PART.front);
    b.add(box(0.1, 0.05, 0.04), TAIL, { paint: LAMP, part: PART.trunk }, M(0, s.rR + 0.38, s.zR - 0.36));
    for (const x of [0.16, -0.16]) {
      lamp(b, AMBER, 0.03, x, headY - 0.06, headZ + 0.06, 1, PART.front);
      b.add(cylX(0.012, 0.22, 4), CHROME, { part: PART.mid }, M(x * 1.3, 0.3, 0.46)); // forward pegs
    }
    wheelHubs(b, s);
  }
  // twin shotgun pipes on the right, long and low
  exhaust(b, [-0.14, 0.52, 0.2], [-0.2, 0.3, -1.05], 0.045);
  exhaust(b, [-0.14, 0.42, 0.0], [-0.2, 0.2, -1.0], 0.045);
  swingarm(b, s, 0.36, -0.25, CHROME);
  if (lod) l1Wheels(b, s);
}

function quad(b: VehGeoBuilder, s: BikeSpec, lod: 0 | 1): void {
  frontEnd(b, s, lod, DARK);
  const T = s.track;
  // chassis + engine, big plastics over both axles, a saddle on top
  b.add(box(0.42, 0.26, 1.2), DARK, { part: PART.mid }, M(0, 0.4, 0));
  engine(b, s, 0.5, -0.02, 0.36, 0.24, 0.4, STEEL);
  side(b, [[0.98, 0.66], [0.9, 0.82], [0.4, 0.86], [0.26, 0.74], [0.3, 0.6], [0.9, 0.56]], 1.08, PAINT, PART.bumperF, 1, 0, 0.04);
  side(b, [[-0.26, 0.74], [-0.4, 0.88], [-0.9, 0.88], [-1.0, 0.72], [-0.92, 0.6], [-0.3, 0.62]], 1.12, PAINT, PART.trunk, 1, 0, 0.04);
  side(b, [[0.28, 0.82], [0.12, 0.95], [-0.42, 0.95], [-0.48, 0.88], [0.2, 0.82]], 0.3, SEAT, PART.mid);
  side(b, [[0.36, 0.86], [0.24, 0.96], [0.14, 0.96], [0.12, 0.86]], 0.36, PAINT, PART.mid, 1);
  if (!lod) {
    // racks front + rear (steel tubes), twin lamps, bumper, tail lamp
    for (const [z0, z1, y] of [[0.42, 0.92, 0.9], [-0.42, -0.96, 0.92]] as const) {
      for (const x of [0.36, -0.36]) tube(b, [x, y, z0], [x, y, z1], 0.014, STEEL, z0 > 0 ? PART.bumperF : PART.trunk, 4);
      for (let i = 0; i < 4; i++) {
        const z = z0 + ((z1 - z0) * i) / 3;
        tube(b, [0.36, y, z], [-0.36, y, z], 0.012, STEEL, z0 > 0 ? PART.bumperF : PART.trunk, 4);
      }
    }
    for (const x of [0.2, -0.2]) lamp(b, HEAD, 0.055, x, 0.72, 0.99, 1, PART.bumperF);
    tube(b, [0.3, 0.42, 1.0], [-0.3, 0.42, 1.0], 0.03, DARK, PART.bumperF);
    tube(b, [0.3, 0.42, 1.0], [0.3, 0.6, 0.9], 0.025, DARK, PART.bumperF);
    tube(b, [-0.3, 0.42, 1.0], [-0.3, 0.6, 0.9], 0.025, DARK, PART.bumperF);
    b.add(box(0.14, 0.05, 0.03), TAIL, { paint: LAMP, part: PART.trunk }, M(0, 0.74, -1.0));
    // A-arms to the front hubs, the rear axle tube
    for (const x of [1, -1]) {
      tube(b, [x * 0.16, 0.42, s.zF + 0.08], [x * (T - 0.06), s.rF, s.zF], 0.025, DARK, PART.front);
      tube(b, [x * 0.16, 0.5, s.zF - 0.1], [x * (T - 0.06), s.rF + 0.05, s.zF], 0.025, DARK, PART.front);
    }
    tube(b, [T - 0.08, s.rR, s.zR], [-(T - 0.08), s.rR, s.zR], 0.04, STEEL, PART.rear);
    exhaust(b, [-0.15, 0.46, -0.2], [-0.24, 0.62, -0.94], 0.045);
  }
  if (lod) l1Wheels(b, s);
}

const BUILDERS = { sport, scooter, dirt, cruiser, quad } as const;

/** L0 (no wheels) / L1 (baked wheels, fewer bits) for this spec, in the fleet's attribute layout. */
export function buildBike(s: BikeSpec, lod: 0 | 1): THREE.BufferGeometry {
  const b = new VehGeoBuilder(0.12, 0.15);
  BUILDERS[s.kind](b, s, lod);
  return b.build();
}
