import * as THREE from 'three';
import { box, cyl, cylX, cylZ, extrude } from '../../world/props/GeoBuilder';
import { M, seg, VehGeoBuilder } from '../fleet/gen/VehGeoBuilder';
import { PART } from '../fleet/types';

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
function l1Wheels(b: VehGeoBuilder, axles: { z: number; halfTrack: number; radius: number; width: number; dual?: boolean }[]): void {
  for (const a of axles) {
    for (const s of [-1, 1]) {
      const w = a.dual ? a.width * 2 + 0.04 : a.width;
      b.add(cylX(a.radius, w, 7), TYRE, { part: PART.misc, ao: false }, M(s * (a.halfTrack - (a.dual ? a.width / 2 + 0.02 : 0)), a.radius, a.z));
    }
  }
}

function lamp(b: VehGeoBuilder, color: number, w: number, h: number, x: number, y: number, z: number, part: number): void {
  b.add(box(w, h, 0.05), color, { paint: LAMP, part }, M(x, y, z));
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
function trailerBase(b: VehGeoBuilder, L: number, kingZ: number, legsZ: number, axlesZ: readonly number[], floorY: number, rails = true): void {
  const zr = -L / 2;
  // upper coupler plate (its underside = the hitch height) + kingpin
  b.add(box(1.5, 0.08, 1.5), DARK, { part: PART.misc }, M(0, floorY + 0.02, kingZ));
  b.add(cyl(0.05, 0.05, 0.12, 8), STEEL, { part: PART.misc }, M(0, floorY - 0.06, kingZ));
  // main beams: from behind the fifth wheel to the tail, above the tractor's rails and fenders
  if (rails) {
    const z0 = kingZ - 0.9, z1 = zr + 0.1;
    for (const s of [-1, 1]) b.add(box(0.14, 0.2, z0 - z1), UNDER, { part: PART.misc }, M(s * 0.5, floorY - 0.1, (z0 + z1) / 2));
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
  b.add(box(0.9, 0.3, a0 - a1 + 1.6), UNDER, { part: PART.misc }, M(0, floorY - 0.2, (a0 + a1) / 2));
  for (const s of [-1, 1]) {
    b.add(box(0.72, 0.05, a0 - a1 + 1.4), DARK, { part: PART.misc }, M(s * 1.0, 1.12, (a0 + a1) / 2));
    b.add(box(0.6, 0.55, 0.03), DARK, { part: PART.misc }, M(s * 1.0, 0.75, a1 - 0.7));
    for (const y of [0.55, 0.85]) b.add(box(0.05, 0.08, Math.max(0.5, legsZ - a0 - 1.0)), STEEL, { part: PART.misc }, M(s * 1.2, y, (legsZ + a0) / 2 - 0.1));
    lamp(b, TAIL, 0.26, 0.15, s * 0.9, 0.95, zr + 0.02, PART.rear);
    b.add(box(0.1, 0.1, 0.05), AMBER, { part: PART.rear }, M(s * 1.12, 0.95, zr + 0.02));
    for (let i = 0; i < 4; i++) b.add(box(0.03, 0.06, 0.1), AMBER, { part: PART.misc }, M(s * 1.24, floorY + 0.05, kingZ - 1 - i * ((kingZ - zr - 1.5) / 3.5)));
  }
  b.add(box(2.3, 0.14, 0.12), DARK, { part: PART.bumperR }, M(0, 0.55, zr + 0.12));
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
