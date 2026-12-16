import * as THREE from 'three';
import { box, cyl, cylX, cylZ, extrude, GeoBuilder, M } from '../../world/props/GeoBuilder';
import type { WagonKind } from './types';

/**
 * R03 · Generated rolling stock (original designs, pastel coastal art-deco). Model space: +Z = forward, +X = left,
 * y = 0 on the rail tops, origin at the car centre. GeoBuilder 'prop' mode: aMat = (tint mask, emissive, -, surface).
 * Tint 1 = livery colour (per instance, `aLive.rgb`), 0 = fixed colour. Emissive 1 = windows (night), 2 = headlights,
 * 3 = red lamps. Surface 0 matte, 1 gloss paint, 2 metal, 3 glass.
 */

export interface WagonSpec {
  len: number;
  w: number;
  /** Height of the roof above the rail tops. */
  h: number;
  /** Tonnes (the loaded car). */
  mass: number;
  hp: number;
  /** Distance from the car end to its bogie centre (m). */
  bogie: number;
  /** Livery colours (hex). */
  liveries: number[];
  explodes?: { radius: number; impulse: number };
}

export const WAGONS: Record<WagonKind, WagonSpec> = {
  loco: { len: 22, w: 3.1, h: 4.55, mass: 120, hp: 900, bogie: 3.6, liveries: [0xff7a6b, 0x5cc8d6, 0xffb38a, 0x2f6f8f, 0xffe39a] },
  boxcar: { len: 17, w: 3.05, h: 4.32, mass: 40, hp: 300, bogie: 2.6, liveries: [0xb8573f, 0x8f5a44, 0x5cc8d6, 0xffb38a, 0x9ee0c8, 0xb8a6e8, 0xd9894f] },
  tank: { len: 17, w: 3.0, h: 4.45, mass: 80, hp: 400, bogie: 2.5, liveries: [0xfff4e0, 0x2c2e33, 0xf3dcb2, 0x9ee0c8, 0x5cc8d6], explodes: { radius: 35, impulse: 24 } },
  flat: { len: 14.8, w: 2.9, h: 1.55, mass: 30, hp: 300, bogie: 2.2, liveries: [0x3c5f7a, 0x6a4c3a, 0x4f5a4f] },
  hopper: { len: 16, w: 3.1, h: 4.1, mass: 70, hp: 350, bogie: 2.4, liveries: [0x6a7d8c, 0xb8573f, 0x9ea36f, 0xd9b26b] },
  coach: { len: 24.5, w: 3.0, h: 4.25, mass: 45, hp: 300, bogie: 3.4, liveries: [0x5cc8d6, 0xff7a6b, 0xb8a6e8, 0x4f9a5a] },
  expressHead: { len: 26, w: 3.0, h: 4.05, mass: 50, hp: 400, bogie: 3.8, liveries: [0xfff4e0, 0xf6f7f8, 0xffe39a] },
  express: { len: 25, w: 3.0, h: 4.05, mass: 50, hp: 320, bogie: 3.4, liveries: [0xfff4e0, 0xf6f7f8, 0xffe39a] },
  container: { len: 6.06, w: 2.44, h: 2.59, mass: 8, hp: 120, bogie: 0, liveries: [0xff7a6b, 0x5cc8d6, 0xffe39a, 0x9ee0c8, 0xb8a6e8, 0x8fd0ec, 0xffb38a, 0x3c7d5a, 0xc7453a] },
};

export const WAGON_KINDS: readonly WagonKind[] = ['loco', 'boxcar', 'tank', 'flat', 'hopper', 'coach', 'expressHead', 'express', 'container'];

const DARK = 0x26282c;
const STEEL = 0x7c8188;
const GRAY = 0xa7abb0;
const ROOF = 0xb9bdc2;
const CREAM = 0xfff4e0;
const CORAL = 0xff7a6b;
const GLASS = 0x22303f;
const WIN = 0x2b3b4c;
const HEAD = 0xfff3d9;
const RED = 0xe2251f;

const P = { tint: 1, surf: 1 };
const MET = { surf: 2 };
const MATTE = { surf: 0 };
const GL = { surf: 3 };
const WINDOW = { surf: 3, emit: 1 };
const LAMP = { emit: 2, surf: 3 };
const TAIL = { emit: 3, surf: 3 };

/** Side profile [z, y][] extruded across the width (x), centred on x = 0. */
function sideX(pts: number[][], width: number, bevel = 0.04): THREE.BufferGeometry {
  return extrude(pts, width, bevel, 2).rotateY(-Math.PI / 2);
}

function underframe(b: GeoBuilder, s: WagonSpec, y = 1.08, hh = 0.3): void {
  b.add(box(s.w - 0.5, hh, s.len - 0.5), DARK, MATTE, M(0, y, 0));
  // coupler heads + draft gear at both ends
  for (const e of [-1, 1]) {
    b.add(box(0.36, 0.3, 0.7), DARK, MET, M(0, 0.95, e * (s.len / 2 + 0.1)));
    b.add(box(0.5, 0.36, 0.22), STEEL, MET, M(0, 0.95, e * (s.len / 2 + 0.42)));
  }
}

function loco(): THREE.BufferGeometry {
  const s = WAGONS.loco;
  const b = new GeoBuilder('prop', 0.6, 0.3);
  const hl = s.len / 2;
  underframe(b, s, 1.1, 0.42);
  b.add(box(s.w, 0.14, s.len - 0.3), DARK, MATTE, M(0, 1.38, 0));
  // fuel tank between the bogies
  b.add(box(s.w - 0.9, 0.95, 6), DARK, MATTE, M(0, 0.88, -0.6));
  b.add(box(s.w - 0.86, 0.12, 6.04), STEEL, MET, M(0, 1.2, -0.6));
  // cab + streamlined nose (one extruded side profile, cab-forward)
  const z0 = hl - 6.4;
  b.add(sideX([[z0, 1.45], [z0, 4.42], [hl - 2.7, 4.42], [hl - 1.35, 3.45], [hl - 0.25, 2.55], [hl, 1.45]], s.w - 0.08), 0xffffff, P);
  // long hood behind the cab
  b.add(box(s.w - 0.9, 2.3, s.len - 7.6), 0xffffff, P, M(0, 2.6, -3.6));
  b.add(box(s.w - 0.86, 0.36, s.len - 7.6), CREAM, { surf: 1 }, M(0, 2.0, -3.6)); // cream band
  b.add(box(s.w - 0.84, 0.08, s.len - 7.6), CORAL, { surf: 1 }, M(0, 2.24, -3.6));
  // art-deco whiskers on the nose (cream chevrons)
  for (const e of [-1, 1]) {
    for (let k = 0; k < 3; k++) {
      b.add(box(0.05, 0.12, 2.2 - k * 0.45), CREAM, { surf: 1 }, M(e * ((s.w - 0.08) / 2 + 0.01), 2.0 + k * 0.28, hl - 1.6 - k * 0.2, 0, 0, 0));
    }
  }
  // windshield on the slope + side windows
  const slope = Math.atan2(4.42 - 3.45, 1.35);
  b.add(box(s.w - 0.6, 0.86, 0.06), GLASS, GL, M(0, 3.94, hl - 2.02, -(Math.PI / 2 - slope)));
  for (const e of [-1, 1]) {
    b.add(box(0.05, 0.78, 1.5), GLASS, GL, M(e * ((s.w - 0.08) / 2 + 0.005), 3.75, hl - 4.2));
    b.add(box(0.05, 0.78, 0.9), GLASS, GL, M(e * ((s.w - 0.08) / 2 + 0.005), 3.75, hl - 5.6));
  }
  // headlights: twin nose lamps + one on the cab roof; red marker lamps at the back
  for (const e of [-1, 1]) {
    b.add(box(0.36, 0.26, 0.08), HEAD, LAMP, M(e * 0.95, 2.2, hl + 0.01));
    b.add(box(0.2, 0.2, 0.08), RED, TAIL, M(e * 1.05, 2.0, -hl + 0.15));
  }
  b.add(box(0.5, 0.22, 0.1), HEAD, LAMP, M(0, 4.25, hl - 2.5));
  // roof: radiator fans + exhaust stack + horn
  for (let k = 0; k < 3; k++) b.add(cyl(0.55, 0.55, 0.14, 12), DARK, MET, M(0, 3.82, -9 + k * 1.6));
  b.add(box(0.5, 0.45, 0.9), DARK, MET, M(0, 3.95, -3.4));
  b.add(cylZ(0.09, 0.6, 6), STEEL, MET, M(0.35, 4.55, hl - 4.6));
  b.add(cylZ(0.11, 0.5, 6), STEEL, MET, M(-0.35, 4.55, hl - 4.7));
  // hand rails along the walkway
  for (const e of [-1, 1]) b.add(box(0.05, 0.05, s.len - 7.4), GRAY, MET, M(e * (s.w / 2 - 0.08), 2.45, -3.6));
  return b.build();
}

function boxcar(): THREE.BufferGeometry {
  const s = WAGONS.boxcar;
  const b = new GeoBuilder('prop', 0.6, 0.3);
  underframe(b, s);
  b.add(box(s.w, 2.95, s.len), 0xffffff, P, M(0, 2.74, 0));
  // vertical ribs + the sliding doors (a shade darker) + door rails
  const n = 14;
  for (let i = 0; i < n; i++) {
    const z = -s.len / 2 + 0.5 + (i * (s.len - 1)) / (n - 1);
    if (Math.abs(z) < 1.9) continue;
    for (const e of [-1, 1]) b.add(box(0.05, 2.85, 0.12), 0xd8d8d8, P, M(e * (s.w / 2 + 0.02), 2.74, z));
  }
  for (const e of [-1, 1]) {
    b.add(box(0.08, 2.55, 3.4), 0xc8c8c8, P, M(e * (s.w / 2 + 0.03), 2.6, 0.3));
    b.add(box(0.1, 0.1, 7), DARK, MET, M(e * (s.w / 2 + 0.06), 3.95, 1.2));
    b.add(box(0.1, 0.08, 7), DARK, MET, M(e * (s.w / 2 + 0.06), 1.35, 1.2));
    b.add(box(0.06, 1.4, 0.08), GRAY, MET, M(e * (s.w / 2 + 0.08), 2.6, 1.7)); // latch bar
  }
  // roof walk + end ladders
  b.add(box(s.w + 0.08, 0.12, s.len + 0.04), ROOF, MET, M(0, 4.26, 0));
  b.add(box(0.55, 0.06, s.len - 0.6), DARK, MATTE, M(0, 4.35, 0));
  for (const e of [-1, 1]) for (let k = 0; k < 5; k++) b.add(box(0.5, 0.04, 0.04), GRAY, MET, M(0.9, 1.6 + k * 0.55, e * (s.len / 2 + 0.05)));
  return b.build();
}

function tank(): THREE.BufferGeometry {
  const s = WAGONS.tank;
  const b = new GeoBuilder('prop', 0.6, 0.3);
  underframe(b, s, 1.05, 0.34);
  // saddles
  for (const z of [-5.2, 5.2]) b.add(box(2.2, 0.6, 0.6), DARK, MATTE, M(0, 1.45, z));
  const r = 1.45, cy = 2.85, cl = s.len - 2.6;
  b.add(cylZ(r, cl, 18), 0xffffff, P, M(0, cy, 0));
  for (const e of [-1, 1]) b.add(new THREE.SphereGeometry(r, 18, 8, 0, Math.PI * 2, 0, Math.PI / 2).rotateX((e * Math.PI) / 2), 0xffffff, P, M(0, cy, (e * cl) / 2, 0, 0, 0, 1, 1, 0.42));
  // hazard band, dome, walkway, ladders
  b.add(cylZ(r + 0.02, 0.55, 18), CORAL, { surf: 1 }, M(0, cy, 0));
  b.add(cyl(0.5, 0.55, 0.45, 12), 0xffffff, P, M(0, cy + r + 0.15, 0));
  b.add(cyl(0.3, 0.3, 0.12, 10), DARK, MET, M(0, cy + r + 0.42, 0));
  b.add(box(1.2, 0.06, 2.4), DARK, MET, M(0, cy + r + 0.04, 0));
  for (const e of [-1, 1]) for (let k = 0; k < 6; k++) b.add(box(0.04, 0.04, 0.5), GRAY, MET, M(e * (r + 0.08), 1.6 + k * 0.48, 0.9));
  return b.build();
}

function flat(): THREE.BufferGeometry {
  const s = WAGONS.flat;
  const b = new GeoBuilder('prop', 0.6, 0.3);
  underframe(b, s, 0.98, 0.3);
  b.add(box(s.w, 0.32, s.len), 0xffffff, P, M(0, 1.36, 0));
  for (const e of [-1, 1]) b.add(box(0.1, 0.42, s.len), DARK, MET, M(e * (s.w / 2 - 0.05), 1.34, 0));
  // container twist-lock posts
  for (const z of [-6.1, -0.2, 0.2, 6.1]) for (const e of [-1, 1]) b.add(box(0.16, 0.14, 0.16), 0xffe39a, MET, M(e * 1.1, 1.56, z));
  return b.build();
}

function hopper(): THREE.BufferGeometry {
  const s = WAGONS.hopper;
  const b = new GeoBuilder('prop', 0.6, 0.3);
  underframe(b, s, 1.02, 0.26);
  b.add(box(s.w, 2.1, s.len - 0.6), 0xffffff, P, M(0, 3.0, 0));
  // three discharge chutes (square frustums)
  for (const z of [-4.6, 0, 4.6]) b.add(cyl(1.45, 0.42, 1.2, 4).rotateY(Math.PI / 4), 0xffffff, P, M(0, 1.45, z));
  // ribs + top chord + the load (coal, heaped)
  for (let i = 0; i < 9; i++) {
    const z = -s.len / 2 + 0.6 + (i * (s.len - 1.2)) / 8;
    for (const e of [-1, 1]) b.add(box(0.06, 2.1, 0.12), 0xd0d0d0, P, M(e * (s.w / 2 + 0.03), 3.0, z));
  }
  for (const e of [-1, 1]) b.add(box(0.12, 0.12, s.len - 0.5), DARK, MET, M(e * (s.w / 2), 4.08, 0));
  b.add(box(s.w - 0.25, 0.3, s.len - 1.1), 0x2b2a28, MATTE, M(0, 3.98, 0));
  for (const z of [-4.6, 0, 4.6]) b.add(cyl(0.1, 1.2, 0.35, 8), 0x2b2a28, MATTE, M(0, 4.25, z, 0, 0, 0, 1.15, 1, 1.6));
  return b.build();
}

/** Window band along both sides (lit at night). */
function windows(b: GeoBuilder, w: number, y: number, z0: number, z1: number, n: number, wl: number, hgt = 0.9): void {
  for (let i = 0; i < n; i++) {
    const z = z0 + ((i + 0.5) * (z1 - z0)) / n;
    for (const e of [-1, 1]) b.add(box(0.04, hgt, wl), WIN, WINDOW, M(e * (w / 2 + 0.006), y, z));
  }
}

function coach(): THREE.BufferGeometry {
  const s = WAGONS.coach;
  const b = new GeoBuilder('prop', 0.6, 0.3);
  underframe(b, s, 1.02, 0.3);
  b.add(box(s.w, 2.65, s.len), 0xffffff, P, M(0, 2.55, 0));
  b.add(cylZ(1.5, s.len - 0.04, 16), ROOF, MET, M(0, 3.86, 0, 0, 0, 0, 1, 0.26, 1));
  b.add(box(s.w + 0.01, 0.14, s.len - 0.1), CREAM, { surf: 1 }, M(0, 2.28, 0));
  b.add(box(s.w + 0.01, 0.06, s.len - 0.1), CREAM, { surf: 1 }, M(0, 3.48, 0));
  windows(b, s.w, 2.92, -s.len / 2 + 2.3, s.len / 2 - 2.3, 9, 1.55);
  for (const e of [-1, 1]) {
    for (const z of [-s.len / 2 + 1.2, s.len / 2 - 1.2]) b.add(box(0.05, 2.1, 0.85), 0xc4c4c4, P, M(e * (s.w / 2 + 0.01), 2.3, z));
    b.add(box(2.1, 2.5, 0.5), DARK, MATTE, M(0, 2.5, e * (s.len / 2 + 0.1))); // gangway bellows
  }
  return b.build();
}

function expressHead(): THREE.BufferGeometry {
  const s = WAGONS.expressHead;
  const b = new GeoBuilder('prop', 0.6, 0.3);
  const hl = s.len / 2;
  underframe(b, s, 1.0, 0.3);
  // one long streamlined profile: a 9 m nose
  b.add(sideX([[-hl, 1.0], [-hl, 3.85], [hl - 9.5, 3.98], [hl - 6, 3.62], [hl - 3, 2.75], [hl - 1, 1.95], [hl, 1.4], [hl - 0.4, 1.0]], s.w, 0.1), 0xffffff, P);
  // skirt + coral speed stripe along the window line, sweeping down the nose
  b.add(box(s.w + 0.02, 0.5, s.len - 6), DARK, MATTE, M(0, 1.22, -2.6));
  for (const e of [-1, 1]) {
    b.add(box(0.03, 0.22, s.len - 10.5), CORAL, { surf: 1 }, M(e * (s.w / 2 + 0.06), 2.32, -5));
    b.add(box(0.03, 0.22, 5.2), CORAL, { surf: 1 }, M(e * (s.w / 2 - 0.05), 2.05, hl - 6.2, -0.22, 0, 0));
  }
  windows(b, s.w + 0.1, 2.95, -hl + 1.2, hl - 10.5, 8, 1.3, 0.7);
  // cockpit glass on the nose slope
  b.add(box(s.w - 0.7, 0.9, 0.06), GLASS, GL, M(0, 3.35, hl - 5.0, -1.24));
  for (const e of [-1, 1]) b.add(box(0.3, 0.16, 0.08), HEAD, LAMP, M(e * 0.7, 1.75, hl - 0.6, -0.5));
  b.add(box(1.6, 0.06, 0.08), RED, TAIL, M(0, 1.55, hl - 0.2, -0.5));
  return b.build();
}

function express(): THREE.BufferGeometry {
  const s = WAGONS.express;
  const b = new GeoBuilder('prop', 0.6, 0.3);
  underframe(b, s, 1.0, 0.3);
  b.add(box(s.w, 2.75, s.len), 0xffffff, P, M(0, 2.55, 0));
  b.add(cylZ(1.5, s.len - 0.04, 16), 0xffffff, P, M(0, 3.9, 0, 0, 0, 0, 1, 0.12, 1));
  b.add(box(s.w + 0.02, 0.5, s.len - 0.4), DARK, MATTE, M(0, 1.22, 0));
  for (const e of [-1, 1]) b.add(box(0.03, 0.22, s.len - 0.3), CORAL, { surf: 1 }, M(e * (s.w / 2 + 0.02), 2.32, 0));
  windows(b, s.w, 2.95, -s.len / 2 + 1.5, s.len / 2 - 1.5, 10, 1.4, 0.7);
  for (const e of [-1, 1]) b.add(box(2.4, 2.7, 0.4), DARK, MATTE, M(0, 2.5, e * (s.len / 2 + 0.08)));
  return b.build();
}

function container(): THREE.BufferGeometry {
  const s = WAGONS.container;
  const b = new GeoBuilder('prop', 0.4, 0.25);
  const hw = s.w / 2, hl = s.len / 2;
  b.add(box(s.w, s.h, s.len), 0xffffff, P, M(0, s.h / 2, 0));
  // corrugation (side ribs), corner posts, the doors at the back with their lock bars
  for (let i = 0; i < 16; i++) {
    const z = -hl + 0.45 + (i * (s.len - 0.9)) / 15;
    for (const e of [-1, 1]) b.add(box(0.05, s.h - 0.3, 0.14), 0xd6d6d6, P, M(e * (hw + 0.02), s.h / 2, z));
  }
  for (const x of [-hw, hw]) for (const z of [-hl, hl]) b.add(box(0.16, s.h, 0.16), 0xcfcfcf, P, M(x * 0.97, s.h / 2, z * 0.985));
  for (const x of [-0.55, -0.2, 0.2, 0.55]) b.add(box(0.05, s.h - 0.3, 0.06), GRAY, MET, M(x, s.h / 2, -hl - 0.03));
  b.add(box(0.03, s.h - 0.2, 0.04), DARK, MATTE, M(0, s.h / 2, -hl - 0.02));
  return b.build();
}

/** Bogie: frame, side frames, 4 wheels on 2 axles, springs. Origin on the rail tops at the bogie centre. */
export function bogieGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  b.add(box(2.3, 0.3, 1.0), DARK, MATTE, M(0, 0.78, 0));
  for (const e of [-1, 1]) {
    b.add(box(0.2, 0.42, 3.0), DARK, MATTE, M(e * 0.98, 0.56, 0));
    b.add(box(0.26, 0.3, 0.7), 0x3a3d42, MET, M(e * 0.98, 0.84, 0)); // spring nest
    for (const z of [-1.05, 1.05]) {
      b.add(cylX(0.46, 0.12, 14), STEEL, MET, M(e * 0.72, 0.46, z));
      b.add(cylX(0.5, 0.04, 14), 0x45484d, MET, M(e * 0.64, 0.46, z)); // flange
    }
  }
  for (const z of [-1.05, 1.05]) b.add(cylX(0.08, 1.7, 6), DARK, MET, M(0, 0.46, z));
  return b.build();
}

const BUILDERS: Record<WagonKind, () => THREE.BufferGeometry> = { loco, boxcar, tank, flat, hopper, coach, expressHead, express, container };

export function wagonGeo(kind: WagonKind): THREE.BufferGeometry {
  return BUILDERS[kind]();
}
