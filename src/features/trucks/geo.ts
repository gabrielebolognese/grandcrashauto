import * as THREE from 'three';
import { box, cyl, cylX, cylZ, extrude, lathe } from '../../world/props/GeoBuilder';
import { M, seg, VehGeoBuilder } from '../fleet/gen/VehGeoBuilder';
import { PART } from '../fleet/types';
import { len2 } from '../../core/math';

/**
 * V03 · Truck and trailer geometry in the V01 fleet layout (VehGeoBuilder: paint mask, part bits; `def.build(lod)`
 * returns it and the fleet renderer uses it as-is). Model space: +Z forward, +X = left, origin on the ground under
 * the vehicle centre. L0 has no wheels (the fleet's shared wheel layer draws them per axle), L1 bakes them.
 * All shapes are original: a cab-over "Ferro Hauler" with a roof fairing and twin stacks, a stainless tanker, a two-deck
 * car carrier, a stake log trailer, a container flatbed, a road-train dolly, a mixer and a tipper.
 */

const PAINT = 0xffffff;
const GLASS = 0x223040;
const CHROME = 0xc9ced3;
const DARK = 0x15171a;
const TRIM = 0x2c3036;
const UNDER = 0x121417;
const TYRE = 0x1b1d20;
const HEAD = 0xfff3d9;
const TAIL = 0xe2251f;
const AMBER = 0xff9a2a;
const CREAM = 0xf2eee4;
const STEEL = 0x8d939a;
const WOOD = 0x8a5a33;
const BARK = 0x5e4027;
const LAMP = 0.25;

/** Side profile [z, y][] extruded across the width (x), centred. */
function sideX(pts: number[][], width: number, bevel = 0.02): THREE.BufferGeometry {
  return extrude(pts, width, bevel, 2).rotateY(-Math.PI / 2);
}

/** Elliptic cylinder along Z (rx across, ry up). */
function ellipseZ(b: VehGeoBuilder, rx: number, ry: number, len: number, x: number, y: number, z: number, color: number, part: number, paint = 0, seg = 18): void {
  b.add(cylZ(1, len, seg), color, { paint, part }, M(x, y, z, 0, 0, 0, rx, ry, 1));
}

/** Dished end cap (half ellipsoid) facing +Z (dir 1) or −Z (dir −1). */
function dish(b: VehGeoBuilder, rx: number, ry: number, depth: number, y: number, z: number, dir: 1 | -1, color: number, part: number, paint = 0): void {
  const g = new THREE.SphereGeometry(1, 18, 6, 0, Math.PI * 2, 0, Math.PI / 2).rotateX(dir > 0 ? Math.PI / 2 : -Math.PI / 2);
  b.add(g, color, { paint, part }, M(0, y, z, 0, 0, 0, rx, ry, depth));
  g.dispose();
}

/** Baked tyres for L1 (one per axle side, duals as one wide tyre). */
function l1Wheels(b: VehGeoBuilder, axles: { z: number; halfTrack: number; radius: number; width: number; dual?: boolean }[], part: number = PART.misc): void {
  for (const a of axles) {
    for (const s of [-1, 1]) {
      const w = a.dual ? a.width * 2 + 0.04 : a.width;
      b.add(cylX(a.radius, w, 7), TYRE, { part, ao: false }, M(s * (a.halfTrack - (a.dual ? a.width / 2 + 0.02 : 0)), a.radius, a.z));
    }
  }
}

function lamp(b: VehGeoBuilder, color: number, w: number, h: number, x: number, y: number, z: number, part: number): void {
  b.add(box(w, h, 0.05), color, { paint: LAMP, part }, M(x, y, z));
}

/**
 * V05-b · a container / flatbed / log trailer folds at model z = BUCKLE.z: every piece behind it is drawn with a part
 * bit those defs leave unused in front of the fold (the chassis with `chassisBit`, the load's rear half with `boxBit`),
 * so the rear half can be a show-only instance of the same batch (src/features/trucks/Buckle.ts) while the trailer's
 * own slot hides it. In front of the fold the flatbed / log trailer draw their deck and bolsters as PART.front.
 */
export const BUCKLE = { z: 0, chassisBit: PART.mid, boxBit: PART.roof } as const;

/** An axis-aligned box spanning z0..z1 at (x, y), cut at `cut`: the front piece with part `front`, the rear with `rear`. */
function boxCut(b: VehGeoBuilder, w: number, h: number, z0: number, z1: number, x: number, y: number, color: number, paint: number, front: number, rear: number, cut: number): void {
  if (z1 <= cut || z0 >= cut) {
    b.add(box(w, h, z1 - z0), color, { paint, part: z1 <= cut ? rear : front }, M(x, y, (z0 + z1) / 2));
    return;
  }
  b.add(box(w, h, z1 - cut), color, { paint, part: front }, M(x, y, (cut + z1) / 2));
  b.add(box(w, h, cut - z0), color, { paint, part: rear }, M(x, y, (z0 + cut) / 2));
}

// ─────────────────────────────── Ferro Hauler (semi tractor) ───────────────────────────────
/** Semi tractor layout (model m): shared by the def (axles, colliders, hitch) and the geometry. */
export const SEMI = {
  L: 6.4, W: 2.5, cabBack: 0.65, cabFront: 3.2, floor: 1.15, roof: 3.1, fairing: 3.72,
  frontZ: 2.3, rearZ: [-1.15, -2.45] as const, wheelR: 0.52,
  hitch: { y: 1.3, z: -1.4 },
  stacks: [{ x: 1.12, z: 0.5, top: 4.05 }, { x: -1.12, z: 0.5, top: 4.05 }],
};

export function buildSemi(lod: 0 | 1): THREE.BufferGeometry {
  const S = SEMI;
  const b = new VehGeoBuilder(0.25, 0.2);
  const W = S.W;
  const cw = 2.44;
  const zb = S.cabBack, zf = S.cabFront;
  // ── cab: raked windscreen, flat roof, painted shell
  b.add(sideX([[zb, S.floor], [zf, S.floor], [zf, 2.0], [zf - 0.12, 2.95], [zf - 0.3, S.roof], [zb, S.roof]], cw, 0.06), PAINT, { paint: 1, part: PART.mid });
  // roof fairing (the wind deflector) + side extenders
  b.add(sideX([[zf - 0.55, S.roof - 0.02], [zb + 1.05, S.fairing], [zb, S.fairing], [zb, S.roof - 0.02]], cw - 0.08, 0.05), PAINT, { paint: 1, part: PART.roof });
  // windscreen + side glass
  b.add(box(1, 1, 1), GLASS, { paint: 0.5, part: PART.glass }, seg(0, 2.03, zf + 0.012, 0, 2.93, zf - 0.11, cw - 0.22, 0.03));
  for (const s of [-1, 1]) {
    b.add(box(0.03, 0.78, 0.95), GLASS, { paint: 0.5, part: PART.glass }, M(s * (cw / 2 + 0.006), 2.47, zf - 0.72));
    b.add(box(0.03, 0.62, 0.55), GLASS, { paint: 0.5, part: PART.glass }, M(s * (cw / 2 + 0.006), 2.55, zb + 0.55));
  }
  // doors (proud panels, they fly off when it blows) + handles + cream livery stripe
  for (const s of [1, -1]) {
    const part = s > 0 ? PART.doorL : PART.doorR;
    b.add(box(0.04, 0.82, 1.05), PAINT, { paint: 1, part }, M(s * (cw / 2 + 0.01), 1.62, zf - 0.72));
    b.add(box(0.03, 0.04, 0.16), CHROME, { part }, M(s * (cw / 2 + 0.035), 1.95, zf - 1.1));
    b.add(box(0.015, 0.16, zf - zb - 0.1), CREAM, { part: PART.mid }, M(s * (cw / 2 + 0.008), 1.3, (zf + zb) / 2));
    b.add(box(0.015, 0.05, zf - zb - 0.1), TAIL, { part: PART.mid }, M(s * (cw / 2 + 0.009), 1.42, (zf + zb) / 2));
    // mirror arm + head
    b.add(box(0.32, 0.04, 0.04), DARK, { part: PART.extras }, M(s * (cw / 2 + 0.16), 2.55, zf - 0.25));
    b.add(box(0.06, 0.42, 0.2), DARK, { part: PART.extras }, M(s * (cw / 2 + 0.33), 2.45, zf - 0.25));
    // steps
    for (const y of [0.62, 0.92]) b.add(box(0.3, 0.05, 0.5), STEEL, { part: PART.misc }, M(s * (cw / 2 - 0.1), y, S.frontZ - 0.85));
    // front fender over the steer wheel
    b.add(box(0.36, 0.06, 1.2), DARK, { part: PART.misc }, M(s * 1.05, S.floor - 0.06, S.frontZ));
  }
  // grille, bumper, lamps
  b.add(box(1.35, 0.72, 0.05), CHROME, { part: PART.front }, M(0, 1.6, zf + 0.02));
  for (let i = 0; i < 5; i++) b.add(box(1.25, 0.05, 0.03), DARK, { part: PART.front }, M(0, 1.33 + i * 0.13, zf + 0.05));
  b.add(box(cw - 0.02, 0.48, 0.24), TRIM, { part: PART.bumperF }, M(0, 0.82, zf + 0.04));
  b.add(box(cw - 0.3, 0.06, 0.04), CHROME, { part: PART.bumperF }, M(0, 0.99, zf + 0.17));
  for (const s of [-1, 1]) {
    lamp(b, HEAD, 0.34, 0.2, s * 0.95, 1.42, zf + 0.03, PART.front);
    b.add(box(0.14, 0.1, 0.05), AMBER, { part: PART.front }, M(s * 0.95, 1.24, zf + 0.03));
    lamp(b, HEAD, 0.16, 0.1, s * 0.85, 0.72, zf + 0.17, PART.bumperF); // fog lamps
  }
  // sun visor + 5 roof marker lights
  b.add(box(cw - 0.1, 0.06, 0.32), DARK, { part: PART.roof }, M(0, S.roof + 0.03, zf - 0.22));
  for (let i = -2; i <= 2; i++) b.add(box(0.1, 0.06, 0.05), AMBER, { part: PART.roof }, M(i * 0.32, S.roof + 0.05, zf - 0.06));
  // ── chassis: rails, fifth wheel, fuel tanks, stacks, fenders, flaps, tail lamps
  for (const s of [-1, 1]) b.add(box(0.16, 0.28, S.L - 0.3), UNDER, { part: PART.misc }, M(s * 0.42, 0.94, -0.15));
  b.add(box(1.0, 0.08, S.L - 0.6), UNDER, { part: PART.misc }, M(0, 0.86, -0.15));
  b.add(box(0.9, 0.12, 0.9), DARK, { part: PART.misc }, M(0, 1.14, S.hitch.z));
  b.add(cyl(0.72, 0.72, 0.1, 14), STEEL, { part: PART.misc }, M(0, S.hitch.y - 0.05, S.hitch.z));
  b.add(box(0.22, 0.11, 0.62), DARK, { part: PART.misc }, M(0, S.hitch.y - 0.02, S.hitch.z - 0.42));
  for (const s of [-1, 1]) {
    b.add(cylZ(0.33, 1.55, 14), CHROME, { part: PART.extras }, M(s * 0.94, 0.82, 0.55));
    for (const z of [0.0, 1.1]) b.add(cylZ(0.345, 0.07, 14), DARK, { part: PART.extras }, M(s * 0.94, 0.82, z));
    const st = S.stacks[s > 0 ? 0 : 1];
    b.add(cyl(0.1, 0.1, st.top - 1.2, 10), CHROME, { part: PART.extras }, M(s * st.x, (st.top + 1.2) / 2, st.z));
    b.add(box(0.24, 1.0, 0.07), STEEL, { part: PART.extras }, M(s * st.x, 2.0, st.z + 0.1));
    b.add(cyl(0.12, 0.11, 0.12, 10), DARK, { part: PART.extras }, M(s * st.x, st.top + 0.02, st.z));
    b.add(box(0.7, 0.05, 2.6), DARK, { part: PART.misc }, M(s * 1.0, 1.1, (S.rearZ[0] + S.rearZ[1]) / 2));
    b.add(box(0.62, 0.6, 0.03), DARK, { part: PART.misc }, M(s * 1.0, 0.72, S.rearZ[1] - 0.68));
    lamp(b, TAIL, 0.22, 0.14, s * 0.85, 0.96, -S.L / 2 + 0.02, PART.rear);
    b.add(box(0.09, 0.09, 0.05), AMBER, { part: PART.rear }, M(s * 1.08, 0.96, -S.L / 2 + 0.02));
  }
  b.add(box(2.2, 0.1, 0.12), DARK, { part: PART.rear }, M(0, 0.8, -S.L / 2 + 0.06));
  // air lines from the cab to the fifth wheel (coiled: red + blue)
  b.add(box(1, 1, 1), TAIL, { part: PART.misc }, seg(0.25, 1.6, zb - 0.05, 0.12, 1.3, S.hitch.z + 0.6, 0.04, 0.04));
  b.add(box(1, 1, 1), 0x2a5cff, { part: PART.misc }, seg(-0.25, 1.6, zb - 0.05, -0.12, 1.3, S.hitch.z + 0.6, 0.04, 0.04));
  if (lod === 1) l1Wheels(b, [{ z: S.frontZ, halfTrack: 1.04, radius: S.wheelR, width: 0.32 }, ...S.rearZ.map((z) => ({ z, halfTrack: 1.0, radius: S.wheelR, width: 0.3, dual: true }))]);
  return b.build();
}

// ─────────────────────────────── trailers ───────────────────────────────
/** Common semi-trailer frame bits: kingpin plate, landing legs, rear sub-frame, fenders, ICC bumper, lamps. */
function trailerBase(b: VehGeoBuilder, L: number, kingZ: number, legsZ: number, axlesZ: readonly number[], floorY: number, rails = true, cut: number | null = null): void {
  const zr = -L / 2;
  // V05-b: a trailer that can buckle draws its chassis behind the fold with BUCKLE.chassisBit (its rear half)
  const misc = (z: number): number => (cut !== null && z < cut ? BUCKLE.chassisBit : PART.misc);
  // upper coupler plate (its underside = the hitch height) + kingpin
  b.add(box(1.5, 0.08, 1.5), DARK, { part: PART.misc }, M(0, floorY + 0.02, kingZ));
  b.add(cyl(0.05, 0.05, 0.12, 8), STEEL, { part: PART.misc }, M(0, floorY - 0.06, kingZ));
  // main beams: from behind the fifth wheel to the tail, above the tractor's rails and fenders
  if (rails) {
    const z0 = kingZ - 0.9, z1 = zr + 0.1;
    for (const s of [-1, 1]) boxCut(b, 0.14, 0.2, z1, z0, s * 0.5, floorY - 0.1, UNDER, 0, PART.misc, misc(-1e9), cut ?? -1e9);
  }
  // landing legs (feet 0.3 m above the road while hitched)
  for (const s of [-1, 1]) {
    b.add(box(0.13, floorY - 0.32, 0.13), DARK, { part: PART.misc }, M(s * 0.85, (floorY + 0.32) / 2, legsZ));
    b.add(box(0.3, 0.05, 0.3), DARK, { part: PART.misc }, M(s * 0.85, 0.31, legsZ));
    b.add(box(0.05, 0.05, 0.2), STEEL, { part: PART.misc }, M(s * 0.95, floorY - 0.45, legsZ + 0.05));
  }
  b.add(box(1.7, 0.06, 0.06), DARK, { part: PART.misc }, M(0, 0.75, legsZ));
  // rear sub-frame, fenders, mud flaps, side guards, bumper, lamps
  const a0 = axlesZ[0], a1 = axlesZ[axlesZ.length - 1];
  b.add(box(0.9, 0.3, a0 - a1 + 1.6), UNDER, { part: misc((a0 + a1) / 2) }, M(0, floorY - 0.2, (a0 + a1) / 2));
  for (const s of [-1, 1]) {
    b.add(box(0.72, 0.05, a0 - a1 + 1.4), DARK, { part: misc((a0 + a1) / 2) }, M(s * 1.0, 1.12, (a0 + a1) / 2));
    b.add(box(0.6, 0.55, 0.03), DARK, { part: misc(a1 - 0.7) }, M(s * 1.0, 0.75, a1 - 0.7));
    const gl = Math.max(0.5, legsZ - a0 - 1.0), gz = (legsZ + a0) / 2 - 0.1;
    for (const y of [0.55, 0.85]) boxCut(b, 0.05, 0.08, gz - gl / 2, gz + gl / 2, s * 1.2, y, STEEL, 0, PART.misc, misc(-1e9), cut ?? -1e9);
    lamp(b, TAIL, 0.26, 0.15, s * 0.9, 0.95, zr + 0.02, PART.rear);
    b.add(box(0.1, 0.1, 0.05), AMBER, { part: PART.rear }, M(s * 1.12, 0.95, zr + 0.02));
    for (let i = 0; i < 4; i++) {
      const z = kingZ - 1 - i * ((kingZ - zr - 1.5) / 3.5);
      b.add(box(0.03, 0.06, 0.1), AMBER, { part: misc(z) }, M(s * 1.24, floorY + 0.05, z));
    }
  }
  b.add(box(2.3, 0.14, 0.12), DARK, { part: PART.bumperR }, M(0, 0.55, zr + 0.12));
  b.add(box(0.3, 0.25, 0.4), DARK, { part: PART.rear }, M(0, 0.95, zr - 0.15)); // pintle hook (road-train dollies)
  for (const s of [-1, 1]) b.add(box(0.1, floorY - 0.6, 0.1), DARK, { part: PART.bumperR }, M(s * 0.7, (floorY + 0.6) / 2 - 0.05, zr + 0.18));
}

/** Tanker trailer layout. */
export const TANKER = { L: 12.5, W: 2.5, kingZ: 5.05, legsZ: 3.0, axles: [-3.6, -4.9] as const, floor: 1.32, tankY: 2.45, rx: 1.22, ry: 1.05 };

export function buildTanker(lod: 0 | 1): THREE.BufferGeometry {
  const T = TANKER;
  const b = new VehGeoBuilder(0.2, 0.18);
  const half = T.L / 2 - 0.42;
  ellipseZ(b, T.rx, T.ry, half * 2, 0, T.tankY, 0, PAINT, PART.box, 1, lod ? 12 : 22);
  dish(b, T.rx, T.ry, 0.36, T.tankY, half, 1, PAINT, PART.front, 1);
  dish(b, T.rx, T.ry, 0.36, T.tankY, -half, -1, PAINT, PART.rear, 1);
  if (lod === 0) {
    // reinforcement rings, catwalk + hatches + hand rail, ladder, hose cabinet, hazard placards
    for (const z of [-4.1, -1.4, 1.4, 4.1]) ellipseZ(b, T.rx + 0.02, T.ry + 0.02, 0.1, 0, T.tankY, z, CHROME, PART.box, 0, 22);
    b.add(box(0.55, 0.05, half * 2 - 0.6), DARK, { part: PART.roof }, M(0, T.tankY + T.ry + 0.03, 0));
    for (const z of [-3.6, -1.2, 1.2, 3.6]) b.add(cyl(0.3, 0.32, 0.14, 12), CHROME, { part: PART.roof }, M(0, T.tankY + T.ry + 0.08, z));
    for (const s of [-1, 1]) {
      b.add(box(0.035, 0.035, half * 2 - 1.2), CHROME, { part: PART.roof }, M(s * 0.36, T.tankY + T.ry + 0.32, 0));
      for (let i = 0; i < 6; i++) b.add(box(0.03, 0.3, 0.03), CHROME, { part: PART.roof }, M(s * 0.36, T.tankY + T.ry + 0.17, -half + 0.8 + i * ((half * 2 - 1.6) / 5)));
      b.add(box(0.02, 0.42, 0.42), AMBER, { part: PART.box }, M(s * (T.rx + 0.015), T.tankY - 0.2, 4.6, Math.PI / 4, 0, 0));
      b.add(box(0.022, 0.08, 0.3), DARK, { part: PART.box }, M(s * (T.rx + 0.02), T.tankY - 0.2, 4.6));
    }
    for (const s of [-1, 1]) b.add(box(0.04, 2.1, 0.04), CHROME, { part: PART.rear }, M(s * 0.25, T.tankY + 0.1, -half - 0.42));
    for (let i = 0; i < 6; i++) b.add(box(0.5, 0.03, 0.04), CHROME, { part: PART.rear }, M(0, T.tankY - 0.85 + i * 0.36, -half - 0.42));
    b.add(box(0.42, 0.42, 0.02), AMBER, { part: PART.rear }, M(0, T.tankY + 0.5, -half - 0.38, 0, 0, Math.PI / 4));
    b.add(box(2.1, 0.42, 1.3), STEEL, { part: PART.misc }, M(0, T.floor - 0.12, 0.4));
    for (let i = 0; i < 4; i++) b.add(cylX(0.05, 2.2, 6), DARK, { part: PART.misc }, M(0, T.floor - 0.22, -0.05 + i * 0.3));
  }
  trailerBase(b, T.L, T.kingZ, T.legsZ, T.axles, T.floor, false);
  if (lod === 1) l1Wheels(b, T.axles.map((z) => ({ z, halfTrack: 1.0, radius: 0.52, width: 0.3, dual: true })));
  return b.build();
}

// ─────────────────────────────── car carrier (two open decks, 4 + 4 cars) ───────────────────────────────
/** Car carrier layout: decks are wheel tracks on an open frame; the cars are fleet instances (cargo/Carrier.ts). */
export const CARRIER = {
  L: 16, W: 2.55, kingZ: 6.8, legsZ: 3.4, axles: [-4.6, -5.9, -7.2] as const, floor: 1.32,
  lowerY: 1.15, lowerFront: 4.4, upperY: 2.85, upperFront: 7.7,
};

export function buildCarrier(lod: 0 | 1): THREE.BufferGeometry {
  const C = CARRIER;
  const b = new VehGeoBuilder(0.2, 0.18);
  const zr = -C.L / 2;
  const lowLen = C.lowerFront - zr;
  const upLen = C.upperFront - zr;
  // gooseneck: the raised front over the fifth wheel, painted, with a headboard
  b.add(sideX([[C.lowerFront - 0.2, C.floor], [C.L / 2 - 0.1, C.floor], [C.L / 2, C.floor + 0.2], [C.L / 2, 1.85], [C.lowerFront - 0.2, 1.85]], C.W - 0.1, 0.03), PAINT, { paint: 1, part: PART.front });
  b.add(box(C.W - 0.2, 0.06, 0.6), DARK, { part: PART.front }, M(0, C.floor + 0.01, C.kingZ));
  // lower deck: side beams + two wheel tracks (open between)
  for (const s of [-1, 1]) {
    b.add(box(0.12, 0.24, lowLen), PAINT, { paint: 1, part: PART.mid }, M(s * (C.W / 2 - 0.06), C.lowerY - 0.12, (C.lowerFront + zr) / 2));
    b.add(box(0.5, 0.03, lowLen), STEEL, { part: PART.mid }, M(s * 0.78, C.lowerY - 0.015, (C.lowerFront + zr) / 2));
    // upper deck beams + tracks
    b.add(box(0.12, 0.16, upLen), PAINT, { paint: 1, part: PART.roof }, M(s * (C.W / 2 - 0.06), C.upperY - 0.08, (C.upperFront + zr) / 2));
    b.add(box(0.5, 0.03, upLen), STEEL, { part: PART.roof }, M(s * 0.78, C.upperY - 0.015, (C.upperFront + zr) / 2));
    // posts: lower deck → upper deck, every ~2.6 m, plus the front posts on the gooseneck
    const n = 7;
    for (let i = 0; i < n; i++) {
      const z = zr + 0.15 + (i * (lowLen - 0.3)) / (n - 1);
      b.add(box(0.1, C.upperY - C.lowerY, 0.12), PAINT, { paint: 1, part: PART.mid }, M(s * (C.W / 2 - 0.06), (C.upperY + C.lowerY) / 2 - 0.08, z));
    }
    b.add(box(0.1, C.upperY - 1.85, 0.12), PAINT, { paint: 1, part: PART.front }, M(s * (C.W / 2 - 0.06), (C.upperY + 1.85) / 2, C.upperFront - 0.3));
    // diagonal braces on the lower bay
    for (let i = 0; i < 3; i++) {
      const z0 = zr + 1.0 + i * 4.0;
      b.add(box(1, 1, 1), DARK, { part: PART.mid }, seg(s * (C.W / 2 - 0.05), C.lowerY + 0.05, z0, s * (C.W / 2 - 0.05), C.upperY - 0.2, z0 + 2.2, 0.05, 0.05));
    }
    // yellow hydraulic rams at the tail (folded ramps)
    b.add(box(1, 1, 1), 0xf2c21a, { part: PART.rear }, seg(s * 0.75, C.lowerY + 0.1, zr + 0.25, s * 0.75, C.upperY - 0.1, zr + 0.9, 0.09, 0.09));
  }
  // cross members of the decks (ladder look)
  for (let i = 0; i < 9; i++) {
    b.add(box(C.W - 0.2, 0.05, 0.08), DARK, { part: PART.mid }, M(0, C.lowerY - 0.18, zr + 0.4 + (i * (lowLen - 0.8)) / 8));
    b.add(box(C.W - 0.2, 0.05, 0.08), DARK, { part: PART.roof }, M(0, C.upperY - 0.12, zr + 0.4 + (i * (upLen - 0.8)) / 8));
  }
  // folded tail ramps (upper + lower)
  for (const s of [-1, 1]) {
    b.add(box(0.5, 0.9, 0.05), STEEL, { part: PART.bumperR }, M(s * 0.78, C.lowerY + 0.45, zr - 0.05));
    b.add(box(0.5, 0.9, 0.05), STEEL, { part: PART.rear }, M(s * 0.78, C.upperY + 0.45, zr - 0.05));
  }
  // amber clearance lamps on the top corners
  for (const s of [-1, 1]) for (const z of [C.upperFront - 0.1, zr + 0.1]) b.add(box(0.08, 0.08, 0.08), AMBER, { part: PART.roof }, M(s * (C.W / 2 - 0.05), C.upperY + 0.04, z));
  trailerBase(b, C.L, C.kingZ, C.legsZ, C.axles, C.floor, false);
  if (lod === 1) l1Wheels(b, C.axles.map((z) => ({ z, halfTrack: 1.0, radius: 0.48, width: 0.3, dual: true })));
  return b.build();
}

// ─────────────────────────────── log trailer (bolsters + stakes) ───────────────────────────────
export const LOGS = {
  L: 13, W: 2.5, kingZ: 5.3, legsZ: 2.8, axles: [-3.7, -5.0] as const, floor: 1.32, bedY: 1.5,
  stakesZ: [4.6, 1.6, -1.4, -4.4] as const, stakeTop: 3.7, logR: 0.35, logLen: 12,
};

export function buildLogTrailer(lod: 0 | 1): THREE.BufferGeometry {
  const T = LOGS;
  const b = new VehGeoBuilder(0.2, 0.18);
  // V05-c: cut at the fold (BUCKLE.z): everything behind it is the rear half (CB), the bolsters in front PART.front
  const C = BUCKLE.z, CB = BUCKLE.chassisBit;
  const at = (z: number, front: number): number => (z < C ? CB : front);
  // spine (one central beam, a "pole" trailer) + bolsters with stakes
  boxCut(b, 0.5, 0.32, -0.1 - (T.L - 0.6) / 2, -0.1 + (T.L - 0.6) / 2, 0, T.floor + 0.02, UNDER, 0, PART.misc, CB, C);
  b.add(box(1.6, 0.12, 1.2), DARK, { part: PART.front }, M(0, T.floor + 0.05, T.kingZ));
  for (const z of T.stakesZ) {
    b.add(box(T.W - 0.1, 0.22, 0.28), PAINT, { paint: 1, part: at(z, PART.front) }, M(0, T.bedY - 0.11, z));
    for (const s of [-1, 1]) {
      b.add(box(0.14, T.stakeTop - T.bedY + 0.1, 0.16), PAINT, { paint: 1, part: at(z, PART.box) }, M(s * (T.W / 2 - 0.12), (T.stakeTop + T.bedY) / 2 - 0.05, z));
      b.add(box(0.18, 0.08, 0.2), AMBER, { part: at(z, PART.box) }, M(s * (T.W / 2 - 0.12), T.stakeTop - 0.02, z));
    }
    // the chain over the load (drawn slack across the top)
    b.add(box(T.W - 0.3, 0.03, 0.03), STEEL, { part: at(z, PART.extras) }, M(0, T.stakeTop - 0.25, z + 0.18));
  }
  // the spine's torn ends (inside the other half while whole)
  b.add(box(0.46, 0.28, 0.02), DARK, { part: PART.misc }, M(0, T.floor + 0.02, C - 0.012));
  b.add(box(0.46, 0.28, 0.02), DARK, { part: CB }, M(0, T.floor + 0.02, C + 0.012));
  // headboard against the cab
  b.add(box(T.W - 0.1, 1.6, 0.12), PAINT, { paint: 1, part: PART.front }, M(0, T.bedY + 0.8, T.L / 2 - 0.35));
  for (let i = 0; i < 4; i++) b.add(box(T.W - 0.2, 0.05, 0.14), DARK, { part: PART.front }, M(0, T.bedY + 0.3 + i * 0.4, T.L / 2 - 0.35));
  trailerBase(b, T.L, T.kingZ, T.legsZ, T.axles, T.floor, false, C);
  if (lod === 1) l1Wheels(b, T.axles.map((z) => ({ z, halfTrack: 1.0, radius: 0.52, width: 0.3, dual: true })), CB);
  return b.build();
}

/** Unit log (radius 0.5, length 1 along +Y): bark sides with dark furrows, pale cut ends with rings (vertex colours). */
export function buildLogUnit(): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(0.5, 0.5, 1, 10, 1, false).toNonIndexed();
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const nrm = g.getAttribute('normal') as THREE.BufferAttribute;
  const col = new Float32Array(pos.count * 3);
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const ny = nrm.getY(i);
    if (Math.abs(ny) > 0.5) {
      const r = len2(pos.getX(i), pos.getZ(i));
      c.setHex(r < 0.05 ? 0x9a6b3e : 0xd9b47c);
    } else {
      const a = Math.atan2(pos.getZ(i), pos.getX(i));
      c.setHex(Math.sin(a * 5) > 0.3 ? BARK : WOOD);
    }
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

// ─────────────────────────────── container trailer (skeleton chassis + one 40 ft box) ───────────────────────────────
export const CONTAINER = {
  L: 12.5, W: 2.5, kingZ: 5.05, legsZ: 3.0, axles: [-3.6, -4.9] as const, floor: 1.32,
  boxY: 1.48, boxH: 2.6, boxL: 12.1, boxW: 2.44,
};

export function buildContainerTrailer(lod: 0 | 1): THREE.BufferGeometry {
  const T = CONTAINER;
  const b = new VehGeoBuilder(0.2, 0.18);
  const y0 = T.boxY, y1 = T.boxY + T.boxH;
  // V05-b: everything is cut at the fold (BUCKLE.z): rear chassis = CB, rear container half = BB
  const C = BUCKLE.z, CB = BUCKLE.chassisBit, BB = BUCKLE.boxBit;
  // skeleton chassis: two beams, cross members, twist-lock corners
  for (const s of [-1, 1]) boxCut(b, 0.16, 0.26, -(T.L - 0.3) / 2, (T.L - 0.3) / 2, s * 0.5, T.floor + 0.02, UNDER, 0, PART.misc, CB, C);
  for (let i = 0; i < 6; i++) {
    const z = -T.L / 2 + 0.4 + (i * (T.L - 0.8)) / 5;
    b.add(box(T.W - 0.1, 0.1, 0.14), DARK, { part: z < C ? CB : PART.misc }, M(0, T.floor + 0.06, z));
  }
  b.add(box(1.6, 0.1, 1.4), DARK, { part: PART.front }, M(0, T.floor + 0.04, T.kingZ));
  // the container (PART.box front half + BB rear half: freed / hidden together; a buckle tears it in two): painted
  // ribbed walls, a darker roof, cream doors at the rear
  boxCut(b, T.boxW, T.boxH, -T.boxL / 2, T.boxL / 2, 0, (y0 + y1) / 2, PAINT, 1, PART.box, BB, C);
  // the torn ends: dark caps just past each half's end face (inside the other half while whole, the open end once torn)
  b.add(box(T.boxW - 0.08, T.boxH - 0.08, 0.02), DARK, { part: PART.box }, M(0, (y0 + y1) / 2, C - 0.012));
  b.add(box(T.boxW - 0.08, T.boxH - 0.08, 0.02), DARK, { part: BB }, M(0, (y0 + y1) / 2, C + 0.012));
  const ribs = 22;
  for (let i = 0; i < ribs; i++) {
    const z = -T.boxL / 2 + 0.3 + (i * (T.boxL - 0.6)) / (ribs - 1);
    for (const s of [-1, 1]) b.add(box(0.04, T.boxH - 0.2, 0.12), PAINT, { paint: 1, part: z < C ? BB : PART.box }, M(s * (T.boxW / 2 + 0.015), (y0 + y1) / 2, z));
  }
  for (const s of [-1, 1]) {
    boxCut(b, 0.06, 0.12, -T.boxL / 2, T.boxL / 2, s * (T.boxW / 2), y1 - 0.06, TRIM, 0, PART.box, BB, C);
    boxCut(b, 0.06, 0.12, -T.boxL / 2, T.boxL / 2, s * (T.boxW / 2), y0 + 0.06, TRIM, 0, PART.box, BB, C);
  }
  boxCut(b, T.boxW - 0.1, 0.03, -(T.boxL - 0.1) / 2, (T.boxL - 0.1) / 2, 0, y1 + 0.005, 0xbdb6aa, 0, PART.box, BB, C);
  // rear doors (PART.trunk: they fly on a hard hit) with locking bars
  for (const s of [-1, 1]) {
    b.add(box(T.boxW / 2 - 0.04, T.boxH - 0.12, 0.04), PAINT, { paint: 1, part: PART.trunk }, M(s * (T.boxW / 4), (y0 + y1) / 2, -T.boxL / 2 - 0.02));
    for (const x of [0.25, 0.7]) b.add(box(0.04, T.boxH - 0.3, 0.04), CHROME, { part: PART.trunk }, M(s * x, (y0 + y1) / 2, -T.boxL / 2 - 0.05));
  }
  // corner castings
  for (const s of [-1, 1]) for (const z of [-T.boxL / 2, T.boxL / 2]) for (const y of [y0 + 0.08, y1 - 0.08]) b.add(box(0.18, 0.16, 0.18), TRIM, { part: z < C ? BB : PART.box }, M(s * (T.boxW / 2 - 0.05), y, z - Math.sign(z) * 0.05));
  trailerBase(b, T.L, T.kingZ, T.legsZ, T.axles, T.floor, false, C);
  if (lod === 1) l1Wheels(b, T.axles.map((z) => ({ z, halfTrack: 1.0, radius: 0.52, width: 0.3, dual: true })), CB);
  return b.build();
}

// ─────────────────────────────── rigid trucks: Rook Tipper (dump) + Ferro Churn (mixer) ───────────────────────────────
/** Rigid 3-axle chassis shared by the dump truck and the mixer. */
export const RIGID = {
  L: 8.4, W: 2.5, cabBack: 2.2, cabFront: 4.2, floor: 1.15, roof: 3.05, frontZ: 2.9, rearZ: [-1.3, -2.65] as const, wheelR: 0.52,
};

/** Cab-over cab + rails + tanks + lamps of a rigid truck (no load body). */
function rigidBase(b: VehGeoBuilder, lod: 0 | 1, stack = true): void {
  const R = RIGID;
  const cw = 2.44;
  const zb = R.cabBack, zf = R.cabFront;
  b.add(sideX([[zb, R.floor], [zf, R.floor], [zf, 1.95], [zf - 0.14, 2.88], [zf - 0.3, R.roof], [zb, R.roof]], cw, 0.06), PAINT, { paint: 1, part: PART.mid });
  b.add(box(1, 1, 1), GLASS, { paint: 0.5, part: PART.glass }, seg(0, 1.98, zf + 0.012, 0, 2.86, zf - 0.13, cw - 0.22, 0.03));
  for (const s of [1, -1]) {
    const part = s > 0 ? PART.doorL : PART.doorR;
    b.add(box(0.03, 0.74, 0.9), GLASS, { paint: 0.5, part: PART.glass }, M(s * (cw / 2 + 0.006), 2.42, zf - 0.7));
    b.add(box(0.04, 0.8, 1.0), PAINT, { paint: 1, part }, M(s * (cw / 2 + 0.01), 1.6, zf - 0.7));
    b.add(box(0.015, 0.14, zf - zb - 0.1), CREAM, { part: PART.mid }, M(s * (cw / 2 + 0.008), 1.28, (zf + zb) / 2));
    b.add(box(0.3, 0.04, 0.04), DARK, { part: PART.extras }, M(s * (cw / 2 + 0.15), 2.5, zf - 0.25));
    b.add(box(0.06, 0.4, 0.2), DARK, { part: PART.extras }, M(s * (cw / 2 + 0.31), 2.4, zf - 0.25));
    for (const y of [0.62, 0.92]) b.add(box(0.3, 0.05, 0.5), STEEL, { part: PART.misc }, M(s * (cw / 2 - 0.1), y, R.frontZ - 0.85));
    b.add(box(0.36, 0.06, 1.2), DARK, { part: PART.misc }, M(s * 1.05, R.floor - 0.06, R.frontZ));
    lamp(b, HEAD, 0.32, 0.18, s * 0.95, 1.4, zf + 0.03, PART.front);
    b.add(box(0.13, 0.1, 0.05), AMBER, { part: PART.front }, M(s * 0.95, 1.24, zf + 0.03));
    lamp(b, TAIL, 0.22, 0.14, s * 0.9, 0.95, -R.L / 2 + 0.02, PART.rear);
    b.add(box(0.7, 0.05, 2.6), DARK, { part: PART.misc }, M(s * 1.0, 1.1, (R.rearZ[0] + R.rearZ[1]) / 2));
    b.add(box(0.62, 0.6, 0.03), DARK, { part: PART.misc }, M(s * 1.0, 0.72, R.rearZ[1] - 0.68));
    b.add(cylZ(0.3, 1.1, 12), CHROME, { part: PART.extras }, M(s * 0.95, 0.8, 0.9));
  }
  b.add(box(1.3, 0.66, 0.05), CHROME, { part: PART.front }, M(0, 1.58, zf + 0.02));
  for (let i = 0; i < 5; i++) b.add(box(1.2, 0.05, 0.03), DARK, { part: PART.front }, M(0, 1.33 + i * 0.12, zf + 0.05));
  b.add(box(cw - 0.02, 0.46, 0.26), TRIM, { part: PART.bumperF }, M(0, 0.82, zf + 0.04));
  b.add(box(cw - 0.1, 0.06, 0.3), DARK, { part: PART.roof }, M(0, R.roof + 0.03, zf - 0.2));
  for (let i = -2; i <= 2; i++) b.add(box(0.1, 0.06, 0.05), AMBER, { part: PART.roof }, M(i * 0.32, R.roof + 0.05, zf - 0.06));
  for (const s of [-1, 1]) b.add(box(0.16, 0.28, R.L - 0.3), UNDER, { part: PART.misc }, M(s * 0.42, 0.94, -0.15));
  if (stack) {
    b.add(cyl(0.09, 0.09, 2.6, 10), CHROME, { part: PART.extras }, M(-1.12, 2.45, zb - 0.12));
    b.add(cyl(0.11, 0.1, 0.12, 10), DARK, { part: PART.extras }, M(-1.12, 3.78, zb - 0.12));
  }
  b.add(box(2.2, 0.12, 0.12), DARK, { part: PART.rear }, M(0, 0.8, -R.L / 2 + 0.06));
  if (lod === 1) l1Wheels(b, [{ z: R.frontZ, halfTrack: 1.04, radius: R.wheelR, width: 0.32 }, ...R.rearZ.map((z) => ({ z, halfTrack: 1.0, radius: R.wheelR, width: 0.3, dual: true }))]);
}

/** Tipper bed (model m): hinge at the rear bottom; the load heap is its own part (hidden once it slid out). */
export const TIPBED = { z0: -4.25, z1: 1.95, y0: 1.25, h: 1.55, w: 2.45, hingeZ: -4.0, hingeY: 1.2 };

/** The bed + its load; `hinge` = origin at the hinge (the separate tipping instance), else truck model space. */
function tipBed(b: VehGeoBuilder, hinge: boolean, withLoad: boolean): void {
  const T = TIPBED;
  const ox = 0, oy = hinge ? -T.hingeY : 0, oz = hinge ? -T.hingeZ : 0;
  const len = T.z1 - T.z0;
  const zc = (T.z0 + T.z1) / 2 + oz;
  const yb = T.y0 + oy;
  // floor, side walls (slightly flared), front wall with the cab guard canopy, tailgate
  b.add(box(T.w, 0.14, len), PAINT, { paint: 1, part: PART.mid }, M(ox, yb + 0.07, zc));
  for (const s of [-1, 1]) {
    b.add(box(0.08, T.h, len), PAINT, { paint: 1, part: PART.mid }, M(s * (T.w / 2 - 0.04), yb + T.h / 2, zc, 0, 0, s * 0.05));
    for (let i = 0; i < 5; i++) b.add(box(0.06, T.h - 0.1, 0.1), DARK, { part: PART.mid }, M(s * (T.w / 2 + 0.02), yb + T.h / 2, T.z0 + oz + 0.5 + i * ((len - 1) / 4), 0, 0, s * 0.05));
    b.add(box(0.1, 0.12, len + 0.05), DARK, { part: PART.mid }, M(s * (T.w / 2 + 0.03), yb + T.h - 0.04, zc));
  }
  b.add(box(T.w, T.h + 0.5, 0.1), PAINT, { paint: 1, part: PART.mid }, M(ox, yb + (T.h + 0.5) / 2, T.z1 + oz));
  b.add(box(T.w - 0.1, 0.08, 0.75), PAINT, { paint: 1, part: PART.mid }, M(ox, yb + T.h + 0.5, T.z1 + oz + 0.36));
  b.add(box(T.w - 0.06, T.h - 0.1, 0.08), PAINT, { paint: 1, part: PART.mid }, M(ox, yb + T.h / 2, T.z0 + oz));
  b.add(box(1, 1, 1), 0xf2c21a, { part: PART.misc }, seg(0, yb - 0.25, T.z1 + oz - 1.2, 0, yb, T.z1 + oz - 0.3, 0.16, 0.16)); // the ram
  if (withLoad) {
    // the load: a heap of grey stone (lathe dome, squashed), PART.box
    const g = new THREE.SphereGeometry(1, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2);
    b.add(g, 0x8e8a82, { part: PART.box, flat: true }, M(ox, yb + T.h - 0.35, zc - 0.2, 0, 0, 0, T.w / 2 - 0.12, 0.75, len / 2 - 0.25));
    g.dispose();
    for (let i = 0; i < 9; i++) b.add(box(0.4, 0.3, 0.45), i % 2 ? 0x7d786f : 0x9c978c, { part: PART.box }, M(((i * 37) % 7) / 7 - 0.5, yb + T.h + 0.15 + (i % 3) * 0.08, zc - 2.4 + i * 0.6, i * 0.7, i, 0));
  }
}

export function buildTipper(lod: 0 | 1): THREE.BufferGeometry {
  const b = new VehGeoBuilder(0.25, 0.2);
  rigidBase(b, lod);
  // the bed sits as PART.box in the truck (parked / AI); the driven tipper hides it and draws its own tipping bed
  const sub = new VehGeoBuilder(0, 0);
  tipBed(sub, false, true);
  const g = sub.build();
  // re-tag the bed as PART.box so one hide bit removes bed + load together
  const veh = g.getAttribute('aVeh') as THREE.BufferAttribute;
  for (let i = 0; i < veh.count; i++) veh.setY(i, PART.box);
  appendRaw(b, g);
  g.dispose();
  return b.build();
}

export function buildTipBed(_lod: 0 | 1): THREE.BufferGeometry {
  const b = new VehGeoBuilder(0, 0);
  tipBed(b, true, true);
  return b.build();
}

/** Mixer drum (model m): centre, half length, max radius, pitch (rear up). */
export const DRUM = { y: 2.35, z: -0.9, halfLen: 2.55, r: 1.18, pitch: 0.24 };

/** The striped mixer drum, centred, axis along +Z (front = +Z). */
function drum(b: VehGeoBuilder, m: THREE.Matrix4 | null): void {
  const D = DRUM;
  // barrel profile around Y (bottom = rear cone, top = front dome), then laid along +Z
  const prof: number[][] = [[0.32, -D.halfLen], [0.62, -D.halfLen + 0.5], [D.r, -0.4], [D.r * 0.98, 0.6], [0.8, D.halfLen - 0.4], [0.35, D.halfLen], [0, D.halfLen + 0.02]];
  const g = lathe(prof, 18, 35).rotateX(Math.PI / 2);
  // painted spiral stripes (they read as the drum turns)
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const col: number[] = [];
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const a = Math.atan2(pos.getY(i), pos.getX(i));
    const stripe = Math.sin(a * 2 + pos.getZ(i) * 1.6) > 0.55;
    c.setHex(stripe ? 0xff7a6b : 0xf4f1ea);
    col.push(c.r, c.g, c.b);
  }
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  b.addColored(g, { part: PART.box }, m ?? undefined);
  g.dispose();
  b.add(cylZ(0.36, 0.3, 12), DARK, { part: PART.box }, m ? m.clone().multiply(M(0, 0, -D.halfLen - 0.1)) : M(0, 0, -D.halfLen - 0.1));
}

export function buildMixer(lod: 0 | 1): THREE.BufferGeometry {
  const b = new VehGeoBuilder(0.25, 0.2);
  rigidBase(b, lod);
  const D = DRUM;
  drum(b, M(0, D.y, D.z, D.pitch, 0, 0));
  // pedestals, chute, hopper, water tank, ladder
  b.add(box(1.6, 0.9, 0.3), DARK, { part: PART.misc }, M(0, 1.55, D.z + 2.2));
  b.add(box(1.4, 1.5, 0.3), DARK, { part: PART.misc }, M(0, 1.9, D.z - 2.1));
  b.add(box(1, 1, 1), 0x9ea3a8, { part: PART.rear }, seg(0, 2.75, D.z - 2.9, 0, 1.7, D.z - 3.9, 0.45, 0.1));
  b.add(cyl(0.45, 0.25, 0.5, 10, true), 0x9ea3a8, { part: PART.rear }, M(0, 3.1, D.z - 2.75));
  b.add(cylZ(0.28, 0.9, 10), 0xf4f1ea, { part: PART.extras }, M(0.9, 1.45, 0.9));
  for (let i = 0; i < 5; i++) b.add(box(0.45, 0.04, 0.04), STEEL, { part: PART.rear }, M(-0.95, 1.3 + i * 0.32, D.z - 2.55));
  return b.build();
}

/** The drum alone for the spinning instance (origin = drum centre, axis +Z). */
export function buildMixerDrum(_lod: 0 | 1): THREE.BufferGeometry {
  const b = new VehGeoBuilder(0, 0);
  drum(b, null);
  return b.build();
}

/** Copy an already-baked VehGeoBuilder geometry into another builder (keeps its colours and aVeh). */
function appendRaw(b: VehGeoBuilder, g: THREE.BufferGeometry): void {
  b.addRaw(g);
}

// ─────────────────────────────── road train: dolly + flatbed ───────────────────────────────
/** Converter dolly: one axle, a drawbar with an eye, a fifth wheel over the axle. */
export const DOLLY = { L: 4.2, eyeZ: 2.6, eyeY: 0.95, fifthY: 1.3, axleZ: -0.2, wheelR: 0.52 };

export function buildDolly(lod: 0 | 1): THREE.BufferGeometry {
  const D = DOLLY;
  const b = new VehGeoBuilder(0.2, 0.18);
  b.add(box(2.2, 0.22, 1.4), UNDER, { part: PART.misc }, M(0, 1.02, D.axleZ));
  b.add(box(0.9, 0.12, 0.9), DARK, { part: PART.misc }, M(0, 1.16, D.axleZ));
  b.add(cyl(0.72, 0.72, 0.1, 14), STEEL, { part: PART.misc }, M(0, D.fifthY - 0.05, D.axleZ));
  // A-frame drawbar to the eye
  for (const s of [-1, 1]) b.add(box(1, 1, 1), PAINT, { paint: 1, part: PART.front }, seg(s * 0.7, 0.98, D.axleZ + 0.6, s * 0.08, D.eyeY, D.eyeZ - 0.15, 0.12, 0.12));
  b.add(cylX(0.1, 0.25, 10), DARK, { part: PART.front }, M(0, D.eyeY, D.eyeZ));
  for (const s of [-1, 1]) {
    b.add(box(0.72, 0.05, 1.3), DARK, { part: PART.misc }, M(s * 1.0, 1.12, D.axleZ));
    b.add(box(0.6, 0.55, 0.03), DARK, { part: PART.misc }, M(s * 1.0, 0.75, D.axleZ - 0.7));
    lamp(b, TAIL, 0.2, 0.12, s * 0.9, 0.95, D.axleZ - 0.72, PART.rear);
  }
  if (lod === 1) l1Wheels(b, [{ z: D.axleZ, halfTrack: 1.0, radius: D.wheelR, width: 0.3, dual: true }]);
  return b.build();
}

/**
 * Flatbed trailer layout + four steel coils (≈ 3.5 t each) chained down on wooden chocks across the deck, two in front
 * of the fold and two behind it (cargo/Coils.ts: they break loose and ROLL).
 */
export const FLATBED = {
  L: 12.5, W: 2.5, kingZ: 5.05, legsZ: 3.0, axles: [-3.6, -4.9] as const, floor: 1.32, deckY: 1.5,
  coilsZ: [4.2, 1.45, -1.45, -4.2] as const, coilR: 0.85, coilW: 1.5, coilCore: 0.32, coilMass: 3500,
};
const COIL_STEEL = 0xb7bdc4;
const STRAP = 0xf2c21a;

export function buildFlatbed(lod: 0 | 1): THREE.BufferGeometry {
  const T = FLATBED;
  const b = new VehGeoBuilder(0.2, 0.18);
  // V05-c: cut at the fold (BUCKLE.z): the deck in front = PART.front, behind = CB; coils in front PART.box, behind BB
  const C = BUCKLE.z, CB = BUCKLE.chassisBit, BB = BUCKLE.boxBit;
  boxCut(b, T.W, 0.16, -T.L / 2, T.L / 2, 0, T.deckY - 0.08, PAINT, 1, PART.front, CB, C);
  boxCut(b, T.W - 0.1, 0.03, -(T.L - 0.1) / 2, (T.L - 0.1) / 2, 0, T.deckY + 0.005, WOOD, 0, PART.front, CB, C);
  for (const s of [-1, 1]) boxCut(b, 0.06, 0.22, -T.L / 2, T.L / 2, s * (T.W / 2), T.deckY - 0.11, DARK, 0, PART.front, CB, C);
  for (const z of T.coilsZ) {
    const deck = z < C ? CB : PART.front;
    const load = z < C ? BB : PART.box;
    // chocks (stay on the deck), the coil, its dark core, a strap over the top
    for (const dz of [-1, 1]) b.add(box(T.coilW + 0.1, 0.14, 0.2), WOOD, { part: deck }, M(0, T.deckY + 0.07, z + dz * (T.coilR * 0.62)));
    b.add(cylX(T.coilR, T.coilW, 16), COIL_STEEL, { part: load }, M(0, T.deckY + T.coilR, z));
    b.add(cylX(T.coilCore, T.coilW + 0.02, 12), DARK, { part: load }, M(0, T.deckY + T.coilR, z));
    b.add(box(T.W, 0.04, 0.05), STRAP, { part: load }, M(0, T.deckY + T.coilR * 2 - 0.04, z + 0.3));
  }
  trailerBase(b, T.L, T.kingZ, T.legsZ, T.axles, T.floor, false, C);
  if (lod === 1) l1Wheels(b, T.axles.map((z) => ({ z, halfTrack: 1.0, radius: 0.52, width: 0.3, dual: true })), CB);
  return b.build();
}

/** V05-c · one loose steel coil (origin = its centre, axis along +Y like a Rapier cylinder): drawn per rolling coil. */
export function buildSteelCoil(_lod: 0 | 1): THREE.BufferGeometry {
  const T = FLATBED;
  const b = new VehGeoBuilder(0.15, 0.1);
  b.add(cyl(T.coilR, T.coilR, T.coilW, 18), COIL_STEEL, { part: PART.mid });
  b.add(cyl(T.coilCore, T.coilCore, T.coilW + 0.02, 12), DARK, { part: PART.mid });
  // wound bands on the faces + the torn strap
  for (const y of [-1, 1]) b.add(cyl(T.coilR * 0.66, T.coilR * 0.66, 0.012, 18), 0x9aa1a8, { part: PART.mid }, M(0, y * (T.coilW / 2 + 0.004), 0));
  b.add(cyl(T.coilR + 0.012, T.coilR + 0.012, 0.06, 18, true), STRAP, { part: PART.mid }, M(0, T.coilW * 0.18, 0));
  return b.build();
}
