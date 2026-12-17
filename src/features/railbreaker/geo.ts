import * as THREE from 'three';
import { bogieGeo } from '../rails/wagonGeo';
import { box, cyl, cylX, cylZ, extrude, GeoBuilder, M } from '../../world/props/GeoBuilder';

/**
 * T6-N04 · Railbreaker geometry (original design): the armoured track-laying locomotive (black + hazard yellow,
 * slit-windowed cab, plough, A-frame gantry with a 14 m boom carrying the rail rack and the sleeper hopper, orange
 * work-light bar) in R03's GeoBuilder 'prop' layout (one shared rails material: aMat = tint, emissive code, -, surface;
 * emissive 2 = lamps), the swinging laying arms (animated separately), sleepers, trestle bents and pontoons
 * (vertex colours for the shared lib materials).
 * Model space like R03 wagons: +Z forward, +X left, y = 0 on the rail tops, origin at the car centre.
 */

export const LOCO = { len: 24, w: 3.3, h: 4.9, mass: 180, hp: 2400, bogie: 4.2 };
/** Where the arms hang (model z) and the boom height. */
export const ARM_Z = 25.5;
export const BOOM_Y = 6.6;

const BLACK = 0x1d1f22;
const DARK = 0x2a2c30;
const STEEL = 0x7c8188;
const YELLOW = 0xffc21a;
const ORANGE = 0xff8a1f;
const GLASS = 0x1b2633;
const HEAD = 0xfff3d9;
const RED = 0xe2251f;
const P = { surf: 1 };
const MET = { surf: 2 };
const MATTE = { surf: 0 };
const GL = { surf: 3 };
const LAMP = { emit: 2, surf: 3 };
const TAIL = { emit: 3, surf: 3 };

/** A diagonal box from a to b (thickness t × t). */
function strut(b: GeoBuilder, ax: number, ay: number, az: number, bx: number, by: number, bz: number, t: number, color: number, o = MET): void {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const g = box(t, L, t);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(dx / L, dy / L, dz / L));
  const m = new THREE.Matrix4().compose(new THREE.Vector3((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), q, new THREE.Vector3(1, 1, 1));
  b.add(g, color, o, m);
}

export function locoGeo(): THREE.BufferGeometry {
  const s = LOCO;
  const b = new GeoBuilder('prop', 0.6, 0.3);
  const hl = s.len / 2;
  // underframe + skirts + couplers
  b.add(box(s.w - 0.4, 0.5, s.len - 0.4), DARK, MATTE, M(0, 1.15, 0));
  for (const e of [-1, 1]) b.add(box(0.12, 0.7, s.len - 6), BLACK, MET, M(e * (s.w / 2 - 0.05), 1.0, -1));
  b.add(box(0.5, 0.36, 0.5), STEEL, MET, M(0, 0.95, -hl - 0.3));
  // the long armoured hood: faceted plates (an extruded side profile), black
  b.add(
    extrude([[-hl + 0.4, 1.4], [-hl + 0.4, 3.6], [-hl + 1.4, 4.3], [hl - 8.6, 4.3], [hl - 8.6, 1.4]], s.w - 0.5, 0.05, 2).rotateY(-Math.PI / 2),
    BLACK, MET,
  );
  // armour plate bevels along the hood top
  for (const e of [-1, 1]) b.add(box(0.5, 0.12, s.len - 10), DARK, MET, M(e * (s.w / 2 - 0.4), 4.1, -2.6, 0, 0, e * 0.6));
  // hazard band along both sides: yellow with black chevrons
  for (const e of [-1, 1]) {
    b.add(box(0.06, 0.55, s.len - 2), YELLOW, P, M(e * (s.w / 2 - 0.22), 1.75, -0.2));
    for (let k = 0; k < 11; k++) b.add(box(0.07, 0.62, 0.32), BLACK, MATTE, M(e * (s.w / 2 - 0.22), 1.75, -hl + 1.8 + k * 1.95, (e * Math.PI) / 4.2, 0, 0));
  }
  // radiator grilles + exhaust stacks
  for (let k = 0; k < 4; k++) b.add(box(s.w - 1.2, 0.08, 1.3), STEEL, MET, M(0, 4.33, -hl + 2.4 + k * 1.7));
  for (const z of [-2.2, -0.8]) b.add(cyl(0.18, 0.22, 0.9, 8), DARK, MET, M(0.5, 4.7, z));
  // cab: armoured box, slit windows, yellow roof edge, roof lamps
  const cz0 = hl - 8.6, cz1 = hl - 2.6;
  b.add(box(s.w, 3.6, cz1 - cz0), BLACK, MET, M(0, 3.2, (cz0 + cz1) / 2));
  b.add(box(s.w + 0.06, 0.18, cz1 - cz0 + 0.06), YELLOW, P, M(0, 5.05, (cz0 + cz1) / 2));
  b.add(box(s.w - 0.4, 0.22, 0.06), GLASS, GL, M(0, 4.25, cz1 + 0.02));
  for (const e of [-1, 1]) {
    b.add(box(0.06, 0.24, 3.4), GLASS, GL, M(e * (s.w / 2 + 0.01), 4.25, (cz0 + cz1) / 2));
    b.add(box(0.06, 2.4, 0.7), DARK, MET, M(e * (s.w / 2 + 0.02), 2.8, cz0 + 1.1)); // cab door
  }
  // nose: yellow/black striped front plate + the plough
  b.add(box(s.w, 2.4, 2.6), DARK, MET, M(0, 2.6, hl - 1.3));
  for (let k = -3; k <= 3; k++) b.add(box(0.36, 2.9, 0.06), k % 2 ? YELLOW : BLACK, P, M(k * 0.46, 2.5, hl + 0.01, 0, 0, 0.6));
  b.add(extrude([[0, 0.25], [1.9, 0.25], [0, 1.8]], s.w + 0.4, 0.03, 1).rotateY(-Math.PI / 2), YELLOW, MET, M(0, 0, hl - 0.2));
  for (const e of [-1, 1]) {
    b.add(box(0.4, 0.3, 0.08), HEAD, LAMP, M(e * 1.05, 3.4, hl + 0.03));
    b.add(box(0.22, 0.22, 0.08), RED, TAIL, M(e * 1.1, 2.0, -hl + 0.38));
  }
  // bogies (rigid with the body: the loco is one draw)
  const bg = bogieGeo();
  const hb = hl - s.bogie;
  for (const z of [-hb, hb]) for (const dz of [-1.5, 1.5]) b.add(bg, 0xffffff, MATTE, M(0, 0, z + dz, 0, 0, 0, 1.05, 1, 0.7));
  bg.dispose();
  // ── the gantry: A-frame legs from the deck, the boom forward to the arms, hopper, rail rack, light bar
  const ax = 1.55, az = hl - 1.2;
  for (const e of [-1, 1]) {
    strut(b, e * ax, 1.6, az - 3.2, e * 0.9, BOOM_Y + 0.4, az + 0.6, 0.34, YELLOW);
    strut(b, e * ax, 1.6, az + 1.2, e * 0.9, BOOM_Y + 0.4, az + 0.6, 0.34, YELLOW);
  }
  b.add(box(2.2, 0.5, 0.6), YELLOW, MET, M(0, BOOM_Y + 0.4, az + 0.6));
  // boom: two chords + lacing
  const z0 = az + 0.6, z1 = ARM_Z + 0.6;
  for (const e of [-1, 1]) {
    b.add(box(0.26, 0.26, z1 - z0), YELLOW, MET, M(e * 0.85, BOOM_Y + 0.55, (z0 + z1) / 2));
    b.add(box(0.2, 0.2, z1 - z0), YELLOW, MET, M(e * 0.85, BOOM_Y - 0.35, (z0 + z1) / 2));
    for (let z = z0; z < z1 - 0.5; z += 1.4) strut(b, e * 0.85, BOOM_Y - 0.35, z, e * 0.85, BOOM_Y + 0.55, z + 1.4, 0.1, DARK);
  }
  // sleeper hopper on the boom (a stack of sleepers showing at the top) + the rail rack beside it
  b.add(cyl(1.5, 0.8, 1.6, 4).rotateY(Math.PI / 4), DARK, MET, M(0, BOOM_Y + 1.5, az + 6.5, 0, 0, 0, 1, 1, 1.4));
  for (let k = 0; k < 4; k++) b.add(box(2.3, 0.14, 0.26), 0x5b4332, MATTE, M(0, BOOM_Y + 2.35 + k * 0.15, az + 6.5 + (k % 2 ? 0.3 : -0.3)));
  for (const e of [-1, 1]) for (let k = 0; k < 3; k++) b.add(box(0.12, 0.16, 11), STEEL, MET, M(e * (1.25 + k * 0.16), BOOM_Y + 0.75 + k * 0.05, az + 8.5));
  // the orange work-light bar on the A-frame apex + two floodlights on the boom tip
  b.add(box(2.6, 0.22, 0.3), ORANGE, P, M(0, BOOM_Y + 0.85, az + 0.6));
  for (let k = -2; k <= 2; k++) b.add(box(0.36, 0.18, 0.06), HEAD, LAMP, M(k * 0.5, BOOM_Y + 0.85, az + 0.77));
  for (const e of [-1, 1]) b.add(box(0.4, 0.3, 0.2), HEAD, LAMP, M(e * 0.85, BOOM_Y - 0.65, z1 - 0.1, -0.5));
  // hydraulic rams from the deck to the boom
  for (const e of [-1, 1]) strut(b, e * 1.2, 1.8, az - 5.5, e * 0.85, BOOM_Y - 0.3, az + 4, 0.16, STEEL);
  return b.build();
}

/** The laying arms (hang from the boom tip, y 0..BOOM_Y, origin at the pivot): animated swing about X. */
export function armsGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  const L = BOOM_Y - 0.25;
  for (const e of [-1, 1]) {
    b.add(box(0.22, L, 0.22), YELLOW, MET, M(e * 0.8, -L / 2, 0));
    b.add(box(0.5, 0.35, 0.6), DARK, MET, M(e * 0.8, -L + 0.1, 0));
    b.add(cylX(0.12, 1.4, 6), STEEL, MET, M(0, -L + 0.2, 0));
  }
  b.add(box(1.8, 0.2, 0.2), YELLOW, MET, M(0, -1.2, 0));
  return b.build();
}

/** Two sleepers 1 m apart (one instance per 2 m node), top at y = 0, vertex coloured. */
export function sleeperGeo(lowLod = false): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  if (lowLod) {
    b.add(new THREE.PlaneGeometry(2.5, 0.28).rotateX(-Math.PI / 2), 0x4a3a2e, MATTE, M(0, 0, 0.5));
    b.add(new THREE.PlaneGeometry(2.5, 0.28).rotateX(-Math.PI / 2), 0x4a3a2e, MATTE, M(0, 0, -0.5));
  } else {
    b.add(box(2.6, 0.16, 0.28), 0x5a4636, MATTE, M(0, -0.08, 0.5));
    b.add(box(2.6, 0.16, 0.28), 0x54402f, MATTE, M(0, -0.08, -0.5));
    // rail clips (tiny dark steel pads)
    for (const z of [0.5, -0.5]) for (const x of [0.75, -0.75]) b.add(box(0.26, 0.05, 0.3), 0x3a3c40, MATTE, M(x, 0.02, z));
  }
  return b.build();
}

/**
 * A trestle bent of unit height: top at y = 0, feet at y = −1 (instances scale y by the height). Two battered legs,
 * three X-brace levels, a mud sill. Light grey vertex colours (instance colour = timber brown or lattice steel).
 */
export function trestleGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  const top = 1.05, bot = 1.7;
  for (const e of [-1, 1]) strut(b, e * top, 0, 0, e * bot, -1, 0, 0.32, 0xe8e8e8, MATTE);
  const lv = [0, -0.33, -0.66, -1];
  for (let i = 0; i < 3; i++) {
    const y0 = lv[i], y1 = lv[i + 1];
    const x0 = top + (bot - top) * -y0, x1 = top + (bot - top) * -y1;
    strut(b, x0, y0, 0.12, -x1, y1, 0.12, 0.12, 0xd8d8d8, MATTE);
    strut(b, -x0, y0, -0.12, x1, y1, -0.12, 0.12, 0xd8d8d8, MATTE);
    b.add(box(2 * x1, 0.1, 0.14), 0xd0d0d0, MATTE, M(0, y1 + 0.02, 0));
  }
  return b.build();
}

/** A steel pontoon float (top at y = 0.4 above the water line at 0). */
export function pontoonGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  for (const e of [-1, 1]) b.add(cylZ(0.75, 6.5, 10), 0xd8742c, MET, M(e * 1.5, -0.2, 0));
  b.add(box(4.4, 0.25, 6.6), 0x55595f, MET, M(0, 0.45, 0));
  return b.build();
}
