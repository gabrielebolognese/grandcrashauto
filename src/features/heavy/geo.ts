import * as THREE from 'three';
import { box, cyl, cylX, cylZ, extrude } from '../../world/props/GeoBuilder';
import { M, VehGeoBuilder } from '../fleet/gen/VehGeoBuilder';
import { PART } from '../fleet/types';

/**
 * V04 · Heavy machine geometry in the V01 fleet layout (VehGeoBuilder: paint mask, part bits; the defs' `build(lod)`
 * returns it, the fleet renderer draws it as-is). Model space: +Z forward, +X = left, origin on the ground under the
 * machine centre. Moving parts carry their own part bit so the driven machine can hide them on the hull slot and draw
 * them as show-only slots of the SAME def (one draw call): tank turret = PART.roof, gun = PART.box.
 * L0 has no road wheels (the fleet's shared wheel layer draws them per axle), L1 bakes them.
 * All designs are original ("Ferro Bastion" tank: chiselled turret, slab skirts, stadium tracks).
 */

const PAINT = 0xffffff;
const CAMO = 0xa4a4a0; // paint × 0.64: darker patches of the machine's own colour
const DARK = 0x1a1c1f;
const TRACK = 0x2b2c2e;
const STEEL = 0x7d838a;
const GUNMETAL = 0x3c4046;
const GLASS = 0x1d2b38;
const HEAD = 0xfff3d9;
const TAIL = 0xe2251f;
const LAMP = 0.25;
const CHROME_L = 0xc9ced3;

/** Side profile [z, y][] extruded across the width (x), centred. */
function sideX(pts: number[][], width: number, bevel = 0.02): THREE.BufferGeometry {
  return extrude(pts, width, bevel, 2).rotateY(-Math.PI / 2);
}

/** Plan outline [x, z][] extruded up from y0 to y1. */
function planY(pts: number[][], y0: number, y1: number, bevel = 0.03): THREE.BufferGeometry {
  // shape (x, −z) extruded along shape-z, then rotateX(−90°): shape-z → +Y, shape-y → −Z
  const g = extrude(pts.map(([x, z]) => [x, -z]), y1 - y0, bevel, 2).rotateX(-Math.PI / 2);
  g.translate(0, (y0 + y1) / 2, 0);
  return g;
}

/** Track belt (stadium loop) + cleats + sprocket / idler hubs, both sides. */
function tracks(b: VehGeoBuilder, x: number, w: number, z0: number, z1: number, r: number, yc: number, lod: 0 | 1): void {
  const len = z1 - z0;
  for (const s of [-1, 1]) {
    const cx = s * x;
    b.add(box(w, 0.09, len), TRACK, { part: PART.misc }, M(cx, 0.045, (z0 + z1) / 2));
    b.add(box(w, 0.09, len), TRACK, { part: PART.misc }, M(cx, yc * 2 - 0.045, (z0 + z1) / 2));
    for (const z of [z0, z1]) {
      b.add(cylX(r, w, lod ? 8 : 16), TRACK, { part: PART.misc }, M(cx, yc, z));
      b.add(cylX(r * 0.62, w + 0.06, lod ? 6 : 10), z === z0 ? STEEL : GUNMETAL, { part: PART.misc }, M(cx, yc, z));
      b.add(cylX(r * 0.22, w + 0.1, 6), DARK, { part: PART.misc }, M(cx, yc, z));
    }
    if (lod) continue;
    // grousers on the ground run and the return run
    const n = Math.floor(len / 0.24);
    for (let i = 0; i < n; i++) {
      const z = z0 + 0.12 + i * 0.24;
      b.add(box(w + 0.02, 0.035, 0.07), DARK, { part: PART.misc, ao: false }, M(cx, 0.005, z));
      b.add(box(w + 0.02, 0.035, 0.07), DARK, { part: PART.misc, ao: false }, M(cx, yc * 2 + 0.005, z));
    }
  }
}

// ─────────────────────────────── Ferro Bastion (battle tank) ───────────────────────────────
/** Tank layout (model m): shared by the def (axles, colliders), the turret and the cannon. */
export const TANK = {
  L: 7.7, W: 3.6, hullTop: 1.74, belly: 0.48,
  trackX: 1.47, trackW: 0.62, wheelR: 0.38, wheelW: 0.5,
  wheelZ: [2.62, 1.57, 0.52, -0.52, -1.57, -2.62],
  /** Turret ring centre (yaw axis) and the gun trunnion (pitch axis). */
  ring: { y: 1.74, z: -0.3 },
  trunnion: { y: 2.18, z: 1.55 },
  /** Muzzle tip (model, gun level). */
  muzzleZ: 5.68,
  /** Gunner sight (camera in ALT sight mode), commander cupola (third-person pivot). */
  sight: { x: -0.7, y: 3.02, z: 0.75 },
  height: 2.95,
};

export function buildTank(lod: 0 | 1): THREE.BufferGeometry {
  const T = TANK;
  const b = new VehGeoBuilder(0.25, 0.22);
  const hw = 1.13; // lower hull half width (between the tracks)
  // ── running gear
  tracks(b, T.trackX, T.trackW, -3.3, 3.25, 0.48, 0.5, lod);
  if (lod) for (const z of T.wheelZ) for (const s of [-1, 1]) b.add(cylX(T.wheelR, T.wheelW, 8), TRACK, { part: PART.misc, ao: false }, M(s * T.trackX, T.wheelR + 0.04, z));
  // ── lower hull (between the tracks) and the upper hull over the tracks (sponsons + glacis)
  b.add(sideX([[-3.55, 0.48], [3.3, 0.48], [3.86, 1.12], [3.86, 1.2], [-3.8, 1.2], [-3.8, 0.78]], hw * 2, 0.04), PAINT, { paint: 1, part: PART.mid });
  b.add(sideX([[-3.8, 1.12], [3.88, 1.12], [3.88, 1.2], [2.25, T.hullTop], [-3.62, T.hullTop], [-3.8, 1.6]], 3.5, 0.05), PAINT, { paint: 1, part: PART.mid });
  // glacis plate seam + camo slashes along the sponsons
  b.add(box(3.3, 0.03, 0.08), DARK, { part: PART.front }, M(0, 1.47, 3.08, 0.342));
  for (const s of [-1, 1]) {
    b.add(box(0.02, 0.22, 1.6), CAMO, { paint: 1, part: PART.mid }, M(s * 1.756, 1.45, 0.9, 0.35));
    b.add(box(0.02, 0.2, 1.2), CAMO, { paint: 1, part: PART.mid }, M(s * 1.756, 1.42, -2.0, -0.4));
  }
  // headlights + guards (front), tail lamps + exhaust louvres (rear)
  for (const s of [-1, 1]) {
    b.add(box(0.26, 0.2, 0.06), HEAD, { paint: LAMP, part: PART.front }, M(s * 1.38, 1.28, 3.74, 0.342));
    b.add(box(0.34, 0.06, 0.24), DARK, { part: PART.front }, M(s * 1.38, 1.42, 3.62, 0.342));
    b.add(box(0.2, 0.12, 0.05), TAIL, { paint: LAMP, part: PART.rear }, M(s * 1.45, 1.45, -3.82));
  }
  b.add(box(2.0, 0.34, 0.06), DARK, { part: PART.rear }, M(0, 1.36, -3.81));
  for (let i = 0; i < 5; i++) b.add(box(1.9, 0.03, 0.04), GUNMETAL, { part: PART.rear }, M(0, 1.24 + i * 0.065, -3.85));
  // tow hooks
  for (const s of [-1, 1]) b.add(box(0.12, 0.16, 0.22), STEEL, { part: PART.front }, M(s * 0.8, 0.7, 3.55));
  // driver's hatch on the glacis (flies off) + periscopes
  b.add(box(0.7, 0.07, 0.55), PAINT, { paint: 1, part: PART.hood }, M(0.45, 1.6, 2.62, 0.342));
  for (const x of [0.2, 0.45, 0.7]) b.add(box(0.14, 0.07, 0.05), GLASS, { paint: 0.5, part: PART.glass }, M(x, 1.69, 2.38, 0.342));
  // engine deck access panel (flies off) + grille slats
  b.add(box(2.3, 0.05, 1.7), GUNMETAL, { part: PART.trunk }, M(0, T.hullTop + 0.03, -2.65));
  for (let i = 0; i < 9; i++) b.add(box(2.1, 0.03, 0.06), DARK, { part: PART.trunk }, M(0, T.hullTop + 0.065, -3.35 + i * 0.17));
  // side skirts: five slab plates per side (left = doorL, right = doorR: they fly off under fire)
  for (const s of [-1, 1]) {
    const part = s > 0 ? PART.doorL : PART.doorR;
    for (let i = 0; i < 5; i++) {
      const z = -2.86 + i * 1.43;
      b.add(box(0.06, 0.52, 1.4), i % 2 ? CAMO : PAINT, { paint: 1, part }, M(s * 1.81, 0.92, z));
      b.add(box(0.07, 0.04, 1.38), DARK, { part }, M(s * 1.815, 0.68, z));
    }
  }
  // front mudguards (bumperF) + rear stowage bins (bumperR)
  for (const s of [-1, 1]) {
    b.add(box(0.66, 0.05, 0.62), PAINT, { paint: 1, part: PART.bumperF }, M(s * T.trackX, 1.13, 3.55, 0.25));
    b.add(box(0.6, 0.38, 0.72), PAINT, { paint: 1, part: PART.bumperR }, M(s * 1.43, 1.36, -3.42));
    b.add(box(0.62, 0.04, 0.05), DARK, { part: PART.bumperR }, M(s * 1.43, 1.42, -3.79));
  }

  // ── turret (PART.roof): chiselled wedge on a ring, cupola, sight, smoke dischargers, bustle bins, antenna
  const R = PART.roof;
  const outline = [[0.45, 1.95], [1.35, 1.25], [1.38, -1.55], [1.12, -2.3], [-1.12, -2.3], [-1.38, -1.55], [-1.35, 1.25], [-0.45, 1.95]];
  b.add(cyl(1.15, 1.22, 0.1, lod ? 10 : 24), DARK, { part: R }, M(0, T.hullTop + 0.05, T.ring.z));
  b.add(planY(outline, T.hullTop + 0.06, 2.5), PAINT, { paint: 1, part: R });
  b.add(planY(outline.map(([x, z]) => [x * 0.93, (z - T.ring.z) * 0.95 + T.ring.z]), 2.5, 2.62, 0.02), PAINT, { paint: 1, part: R });
  // camo slash over the turret cheeks
  for (const s of [-1, 1]) b.add(box(0.02, 0.3, 1.3), CAMO, { paint: 1, part: R }, M(s * 1.375, 2.15, -0.2, 0.5));
  if (!lod) {
    // commander cupola + hatch + vision blocks (left), gunner sight (right)
    b.add(cyl(0.4, 0.45, 0.28, 16), PAINT, { paint: 1, part: R }, M(0.55, 2.76, -0.75));
    b.add(cyl(0.35, 0.35, 0.07, 16), GUNMETAL, { part: R }, M(0.55, 2.93, -0.75));
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2;
      b.add(box(0.13, 0.08, 0.04), GLASS, { paint: 0.5, part: R }, M(0.55 + Math.sin(a) * 0.43, 2.8, -0.75 + Math.cos(a) * 0.43, 0, a));
    }
    b.add(box(0.44, 0.4, 0.52), PAINT, { paint: 1, part: R }, M(T.sight.x, 2.82, T.sight.z));
    b.add(box(0.32, 0.2, 0.03), GLASS, { paint: 0.5, part: R }, M(T.sight.x, 2.86, T.sight.z + 0.27));
    // roof machine gun on a pintle
    b.add(cyl(0.05, 0.05, 0.3, 6), GUNMETAL, { part: R }, M(0.55, 3.1, -0.3));
    b.add(box(0.12, 0.14, 0.55), GUNMETAL, { part: R }, M(0.55, 3.28, -0.25));
    b.add(cylZ(0.025, 0.7, 6), GUNMETAL, { part: R }, M(0.55, 3.3, 0.35));
    // smoke dischargers: four tubes on each cheek
    for (const s of [-1, 1]) {
      for (let k = 0; k < 4; k++) b.add(cylZ(0.055, 0.34, 8), GUNMETAL, { part: R }, M(s * (1.1 + k * 0.03), 2.32 + (k % 2) * 0.1, 1.0 + k * 0.05 - (k > 1 ? 0.12 : 0), -0.45, s * 0.35));
      // bustle stowage bins
      b.add(box(0.36, 0.48, 0.75), PAINT, { paint: 1, part: R }, M(s * 1.2, 2.16, -2.0));
    }
    // antenna whip
    b.add(cyl(0.012, 0.022, 2.4, 4), DARK, { part: R }, M(-0.85, 3.8, -1.9));
  }

  // ── gun (PART.box): mantlet, sleeve, fume extractor, barrel, muzzle reference
  const G = PART.box;
  const ty = T.trunnion.y;
  b.add(box(0.98, 0.64, 0.58), PAINT, { paint: 1, part: G }, M(0, ty, 2.0));
  b.add(box(0.2, 0.18, 0.3), GLASS, { paint: 0.5, part: G }, M(0.36, ty + 0.12, 2.25)); // coax / sight port
  b.add(cylZ(0.16, 1.22, lod ? 8 : 14), PAINT, { paint: 1, part: G }, M(0, ty, 2.89));
  b.add(cylZ(0.2, 0.6, lod ? 8 : 14), GUNMETAL, { part: G }, M(0, ty, 3.8));
  b.add(cylZ(0.12, 1.48, lod ? 8 : 12), PAINT, { paint: 1, part: G }, M(0, ty, 4.84));
  b.add(cylZ(0.148, 0.2, lod ? 8 : 12), DARK, { part: G }, M(0, ty, T.muzzleZ - 0.1));
  return b.build();
}

// ─────────────────────────────── Ferro Colossus (220 t mining truck) ───────────────────────────────
/** Haul truck layout (model m, true size: 15 × 9 × 7.5 m). Cab on the left upper deck, the bed's canopy over it. */
export const MINER = {
  L: 15, W: 9, H: 7.5,
  frontZ: 4.3, rearZ: -2.9, wheelR: 1.75, frontTrack: 3.35, rearTrack: 3.55, frontW: 1.25, rearW: 1.12,
  deckY: 4.3, bedY: 3.1, bedTop: 6.9, bedZ0: -7.45, bedZ1: 4.45,
};

export function buildMiner(lod: 0 | 1): THREE.BufferGeometry {
  const S = MINER;
  const b = new VehGeoBuilder(0.35, 0.2);
  const YEL = PAINT;
  // ── frame + front: radiator housing, the wide upper deck, bumper, stairs
  for (const s of [-1, 1]) b.add(box(0.5, 0.9, 12.6), DARK, { part: PART.misc }, M(s * 0.95, 2.1, -0.4));
  b.add(box(3.0, 2.9, 2.3), YEL, { paint: 1, part: PART.front }, M(0, 2.85, 6.1));
  b.add(box(2.6, 2.2, 0.08), DARK, { part: PART.front }, M(0, 3.0, 7.27));
  for (let i = 0; i < 9; i++) b.add(box(2.5, 0.06, 0.05), GUNMETAL, { part: PART.front }, M(0, 2.05 + i * 0.24, 7.32));
  b.add(box(8.8, 0.22, 3.2), YEL, { paint: 1, part: PART.mid }, M(0, S.deckY, 5.85));
  b.add(box(8.9, 0.9, 0.45), DARK, { part: PART.bumperF }, M(0, 1.9, 7.25));
  for (const s of [-1, 1]) {
    // deck railing
    b.add(box(0.06, 1.0, 3.1), DARK, { part: PART.extras }, M(s * 4.38, S.deckY + 0.6, 5.85));
    b.add(box(0.06, 0.06, 3.1), DARK, { part: PART.extras }, M(s * 4.38, S.deckY + 1.1, 5.85));
    // headlight pods on the deck front
    b.add(box(0.9, 0.36, 0.12), HEAD, { paint: LAMP, part: PART.front }, M(s * 2.6, S.deckY + 0.42, 7.38));
    b.add(box(1.0, 0.46, 0.2), DARK, { part: PART.front }, M(s * 2.6, S.deckY + 0.42, 7.28));
    // front fenders over the steered wheels
    b.add(box(1.6, 0.2, 3.9), YEL, { paint: 1, part: PART.bumperF }, M(s * S.frontTrack, 3.85, S.frontZ));
    // rear tail lamps under the bed lip
    b.add(box(0.5, 0.3, 0.1), TAIL, { paint: LAMP, part: PART.rear }, M(s * 1.6, 2.4, -6.9));
  }
  // diagonal access stairs (front left), handrail
  for (let k = 0; k < 7; k++) b.add(box(1.0, 0.06, 0.4), STEEL, { part: PART.extras }, M(3.1, 1.25 + k * 0.45, 7.55 - k * 0.32));
  b.add(box(0.06, 0.06, 3.2), DARK, { part: PART.extras }, M(3.6, 3.1, 6.6, 0.95));
  // ── cab on the left of the upper deck (glass bands), the engine air cleaners on the right
  b.add(box(2.4, 2.4, 2.3), YEL, { paint: 1, part: PART.mid }, M(2.75, S.deckY + 1.32, 5.75));
  b.add(box(2.42, 0.95, 1.6), GLASS, { paint: 0.5, part: PART.glass }, M(2.75, S.deckY + 1.9, 5.85));
  b.add(box(2.0, 0.95, 0.05), GLASS, { paint: 0.5, part: PART.glass }, M(2.75, S.deckY + 1.9, 6.92));
  for (const z of [4.9, 6.3]) b.add(cyl(0.38, 0.38, 1.6, 12), GUNMETAL, { part: PART.mid }, M(-2.4, S.deckY + 0.9, z));
  // ── the bed (PART.box): floor, sloped sides, front wall, canopy over the cab, ribs, dump lip
  const B = PART.box;
  const z0 = S.bedZ0, z1 = S.bedZ1;
  b.add(box(8.6, 0.32, z1 - z0), YEL, { paint: 1, part: B }, M(0, S.bedY + 0.16, (z0 + z1) / 2));
  for (const s of [-1, 1]) {
    b.add(sideX([[z0, S.bedY], [z1, S.bedY], [z1, S.bedTop + 0.3], [z0 + 2.2, S.bedTop], [z0, S.bedY + 1.1]], 0.26, 0.03).translate(s * 4.4, 0, 0), YEL, { paint: 1, part: B });
    if (!lod) for (let k = 0; k < 7; k++) {
      const z = z0 + 1.2 + k * 1.6;
      b.add(box(0.2, S.bedTop - S.bedY - 0.4, 0.22), YEL, { paint: 1, part: B }, M(s * 4.6, (S.bedTop + S.bedY) / 2 - 0.1, z));
    }
    b.add(box(0.3, 0.3, z1 - z0), CAMO, { paint: 1, part: B }, M(s * 4.62, S.bedTop - 0.15, (z0 + z1) / 2));
  }
  b.add(box(9.0, S.bedTop + 0.6 - S.bedY, 0.32), YEL, { paint: 1, part: B }, M(0, (S.bedTop + 0.6 + S.bedY) / 2, z1 + 0.05));
  b.add(box(9.2, 0.26, 3.3), YEL, { paint: 1, part: B }, M(0, S.bedTop + 0.6, z1 + 1.55));
  b.add(box(0.5, 0.3, 0.5), 0xff9a2a, { paint: LAMP, part: B }, M(-3.6, S.bedTop + 0.88, z1 + 2.8)); // beacon
  // a load of rock heaped in the bed
  if (!lod) {
    for (let k = 0; k < 9; k++) {
      const x = ((k % 3) - 1) * 2.6, z = z0 + 2.2 + Math.floor(k / 3) * 3.2;
      // the rock load is its own part (PART.trunk): the DUMP hides it once the boulders are out
      b.add(new THREE.DodecahedronGeometry(1.5 + (k % 2) * 0.4, 0), 0x8e8576, { part: PART.trunk, flat: true }, M(x, S.bedY + 1.0 + (k % 3 === 1 ? 0.5 : 0), z, k, k * 2, 0, 1.3, 0.8, 1.2));
    }
  }
  // hoist cylinders (frame → bed)
  for (const s of [-1, 1]) b.add(cyl(0.22, 0.22, 2.0, 10), CHROME_L, { part: PART.misc }, M(s * 1.4, 2.6, 0.8, 0.5));
  if (lod) {
    b.add(cylX(S.wheelR, S.frontW, 8), TRACK, { part: PART.misc, ao: false }, M(S.frontTrack, S.wheelR, S.frontZ));
    b.add(cylX(S.wheelR, S.frontW, 8), TRACK, { part: PART.misc, ao: false }, M(-S.frontTrack, S.wheelR, S.frontZ));
    for (const s of [-1, 1]) b.add(cylX(S.wheelR, S.rearW * 2 + 0.06, 8), TRACK, { part: PART.misc, ao: false }, M(s * (S.rearTrack - S.rearW / 2), S.wheelR, S.rearZ));
  }
  return b.build();
}

/** Cab glass box (four panes) on a painted frame: ROPS cab for the dozer / tractor / excavator. */
function cab(b: VehGeoBuilder, x: number, y0: number, y1: number, z: number, w: number, d: number, part: number, glassPart: number = PART.glass): void {
  const h = y1 - y0;
  b.add(box(w, 0.12, d), PAINT, { paint: 1, part }, M(x, y1 - 0.06, z));
  b.add(box(w + 0.08, 0.06, d + 0.08), DARK, { part }, M(x, y1 + 0.02, z));
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) b.add(box(0.09, h, 0.09), PAINT, { paint: 1, part }, M(x + sx * (w / 2 - 0.05), y0 + h / 2, z + sz * (d / 2 - 0.05)));
  b.add(box(w - 0.12, h - 0.16, d - 0.12), GLASS, { paint: 0.5, part: glassPart }, M(x, y0 + h / 2 - 0.02, z));
  b.add(box(w - 0.02, 0.3, d - 0.02), PAINT, { paint: 1, part }, M(x, y0 + 0.15, z));
}

// ─────────────────────────────── Rook Grader (bulldozer) ───────────────────────────────
/** Dozer layout (model m): the blade group (blade + push arms + lift rams, PART.bumperF) turns about `pivot`. */
export const DOZER = {
  L: 7, W: 4.4, trackX: 1.38, trackW: 0.62, wheelR: 0.32, wheelW: 0.5,
  wheelZ: [1.45, 0.72, 0, -0.72, -1.45],
  pivot: { y: 0.78, z: 0.25 },
  /** Blade centre (rest = down), half extents of its collider, max lift angle (rad: 1.2 m at the edge). */
  blade: { y: 0.82, z: 3.3, hx: 2.2, hy: 0.78, hz: 0.24 },
  liftRad: 0.4,
  height: 3.4,
};

export function buildDozer(lod: 0 | 1): THREE.BufferGeometry {
  const D = DOZER;
  const b = new VehGeoBuilder(0.25, 0.22);
  tracks(b, D.trackX, D.trackW, -2.25, 1.9, 0.5, 0.5, lod);
  if (lod) for (const z of D.wheelZ) for (const s of [-1, 1]) b.add(cylX(D.wheelR, D.wheelW, 8), TRACK, { part: PART.misc, ao: false }, M(s * D.trackX, D.wheelR + 0.04, z));
  // track frames + fenders
  b.add(box(1.9, 0.62, 3.9), DARK, { part: PART.misc }, M(0, 0.78, -0.15));
  for (const s of [-1, 1]) b.add(box(0.72, 0.08, 4.3), PAINT, { paint: 1, part: PART.mid }, M(s * D.trackX, 1.06, -0.15));
  // engine hood + radiator grille + side panels with louvres
  b.add(sideX([[-0.1, 1.05], [2.35, 1.05], [2.35, 2.0], [2.2, 2.15], [-0.1, 2.15]], 1.7, 0.05), PAINT, { paint: 1, part: PART.hood });
  b.add(box(1.5, 0.8, 0.06), DARK, { part: PART.front }, M(0, 1.55, 2.37));
  for (let i = 0; i < 6; i++) b.add(box(1.4, 0.04, 0.04), GUNMETAL, { part: PART.front }, M(0, 1.22 + i * 0.13, 2.41));
  for (const s of [-1, 1]) for (let i = 0; i < 4; i++) b.add(box(0.02, 0.45, 0.08), DARK, { part: PART.hood }, M(s * 0.86, 1.6, 0.5 + i * 0.32));
  for (const s of [-1, 1]) b.add(box(0.2, 0.14, 0.05), HEAD, { paint: LAMP, part: PART.front }, M(s * 0.6, 2.0, 2.37));
  // exhaust stack + air intake
  b.add(cyl(0.09, 0.1, 1.2, 8), GUNMETAL, { part: PART.extras }, M(-0.45, 2.7, 1.6));
  b.add(cyl(0.16, 0.16, 0.5, 10), DARK, { part: PART.extras }, M(0.45, 2.4, 1.4));
  // cab (ROPS) + seat block, fuel tank / counterweight, rear lamps
  b.add(box(1.9, 0.55, 1.8), PAINT, { paint: 1, part: PART.mid }, M(0, 1.32, -0.95));
  if (!lod) cab(b, 0, 1.6, 3.3, -0.95, 1.8, 1.7, PART.roof);
  else b.add(box(1.8, 1.7, 1.7), GLASS, { paint: 0.5, part: PART.glass }, M(0, 2.45, -0.95));
  b.add(box(1.9, 0.9, 0.6), PAINT, { paint: 1, part: PART.rear }, M(0, 1.5, -2.15));
  for (const s of [-1, 1]) b.add(box(0.18, 0.14, 0.05), TAIL, { paint: LAMP, part: PART.rear }, M(s * 0.7, 1.75, -2.47));
  // rear ripper: frame + a single shank
  b.add(box(1.4, 0.24, 0.5), GUNMETAL, { part: PART.bumperR }, M(0, 0.95, -2.6));
  b.add(box(0.22, 1.1, 0.24), GUNMETAL, { part: PART.bumperR }, M(0, 0.45, -2.85, -0.35));
  b.add(box(0.2, 0.2, 0.3), DARK, { part: PART.bumperR }, M(0, -0.02, -3.02, -0.35));
  // ── the blade group (PART.bumperF): curved moldboard, cutting edge, end bits, push arms, lift rams
  const BL = PART.bumperF;
  b.add(sideX([[3.08, 0.08], [3.5, 0.0], [3.3, 0.34], [3.22, 0.74], [3.26, 1.14], [3.42, 1.5], [3.3, 1.62], [3.04, 1.56]], 4.4, 0.03), PAINT, { paint: 1, part: BL });
  b.add(box(4.42, 0.1, 0.16), STEEL, { part: BL }, M(0, 0.05, 3.46, 0.6));
  for (const s of [-1, 1]) {
    b.add(box(0.08, 1.5, 0.55), PAINT, { paint: 1, part: BL }, M(s * 2.24, 0.8, 3.25));
    b.add(box(0.26, 0.3, 1.0), DARK, { part: BL }, M(s * 2.0, 0.6, 2.75)); // brace
    // push arm: from the track frame trunnion to the back of the blade
    b.add(box(1, 1, 1), PAINT, { paint: 1, part: BL }, segM(s * D.trackX, D.pivot.y, D.pivot.z, s * 1.55, 0.6, 3.0, 0.24, 0.3));
    // lift ram: from the hood front to the blade top
    b.add(cyl(0.08, 0.08, 1, 8), CHROME_L, { part: BL }, segM(s * 0.72, 1.95, 2.05, s * 0.9, 1.35, 3.0, 1, 1));
  }
  return b.build();
}

/** seg() for any unit-height part: the part's +Y axis spans a → b, tx / tz scale X / Z. */
function segM(ax: number, ay: number, az: number, bx: number, by: number, bz: number, tx: number, tz: number): THREE.Matrix4 {
  const d = new THREE.Vector3(bx - ax, by - ay, bz - az);
  const len = d.length() || 1e-4;
  d.multiplyScalar(1 / len);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d);
  return new THREE.Matrix4().compose(new THREE.Vector3((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), q, new THREE.Vector3(tx, len, tz));
}

// ─────────────────────────────── Rook Reach (excavator) ───────────────────────────────
/**
 * Excavator layout (model m). The upper house (PART.roof) slews about the ring; the boom (PART.box) pitches about its
 * foot, the stick (PART.trunk) about the boom tip, the bucket (PART.hood) about the stick tip. Rest angles (geometry
 * pose): boom 40° up, stick −95° from the boom (hanging forward-down), bucket hanging along the stick, open forward.
 */
export const EXCAV = {
  L: 9.5, W: 3.0, trackX: 1.3, trackW: 0.6, wheelR: 0.32, wheelW: 0.5,
  wheelZ: [1.6, 0.8, 0, -0.8, -1.6],
  ring: { y: 1.3, z: 0 },
  foot: { x: -0.35, y: 2.05, z: 1.15 },
  boomLen: 5.7, stickLen: 2.9, bucketLen: 1.35,
  boom0: (40 * Math.PI) / 180,
  stick0: (-95 * Math.PI) / 180,
  height: 3.7,
};

/** Model-space tips of the rest pose: boom tip and stick tip (the bucket pivot). */
export function excavTips(): { boomTip: THREE.Vector3; stickTip: THREE.Vector3 } {
  const E = EXCAV;
  const a = E.boom0, s = E.boom0 + E.stick0;
  const boomTip = new THREE.Vector3(E.foot.x, E.foot.y + Math.sin(a) * E.boomLen, E.foot.z + Math.cos(a) * E.boomLen);
  const stickTip = boomTip.clone().add(new THREE.Vector3(0, Math.sin(s) * E.stickLen, Math.cos(s) * E.stickLen));
  return { boomTip, stickTip };
}

export function buildExcavator(lod: 0 | 1): THREE.BufferGeometry {
  const E = EXCAV;
  const b = new VehGeoBuilder(0.25, 0.22);
  tracks(b, E.trackX, E.trackW, -2.3, 2.3, 0.46, 0.46, lod);
  if (lod) for (const z of E.wheelZ) for (const s of [-1, 1]) b.add(cylX(E.wheelR, E.wheelW, 8), TRACK, { part: PART.misc, ao: false }, M(s * E.trackX, E.wheelR + 0.04, z));
  // undercarriage: car body + slew ring
  b.add(box(1.8, 0.55, 2.2), DARK, { part: PART.mid }, M(0, 0.85, 0));
  for (const s of [-1, 1]) b.add(box(0.66, 0.12, 4.6), GUNMETAL, { part: PART.misc }, M(s * E.trackX, 0.98, 0));
  b.add(cyl(0.95, 1.0, 0.18, lod ? 10 : 20), GUNMETAL, { part: PART.mid }, M(0, 1.2, E.ring.z));
  // ── upper house (PART.roof): deck, engine hood (right), counterweight, cab (front left)
  const R = PART.roof;
  b.add(box(2.9, 0.3, 3.9), PAINT, { paint: 1, part: R }, M(0, 1.45, -0.35));
  b.add(sideX([[-2.15, 1.6], [0.2, 1.6], [0.2, 2.35], [-2.15, 2.35]], 1.5, 0.04).translate(-0.7, 0, 0), PAINT, { paint: 1, part: R });
  b.add(sideX([[-2.75, 1.3], [-2.05, 1.3], [-2.05, 2.45], [-2.45, 2.45], [-2.75, 2.15]], 2.9, 0.06), PAINT, { paint: 1, part: R });
  b.add(box(2.6, 0.1, 0.12), CAMO, { paint: 1, part: R }, M(0, 2.0, -2.78));
  for (let i = 0; i < 5; i++) b.add(box(0.02, 0.4, 0.1), DARK, { part: R }, M(-1.46, 2.0, -1.6 + i * 0.3));
  b.add(cyl(0.08, 0.09, 0.9, 8), GUNMETAL, { part: R }, M(-1.0, 2.75, -1.2));
  if (!lod) cab(b, 0.75, 1.6, 3.25, 0.75, 1.0, 1.6, R, R);
  else b.add(box(1.0, 1.65, 1.6), GLASS, { paint: 0.5, part: R }, M(0.75, 2.42, 0.75));
  b.add(box(0.25, 0.2, 0.05), HEAD, { paint: LAMP, part: R }, M(0.75, 3.1, 1.57));
  // boom foot bracket (on the house)
  b.add(box(0.8, 0.6, 0.6), GUNMETAL, { part: R }, M(E.foot.x, E.foot.y - 0.25, E.foot.z - 0.15));
  // ── boom (PART.box): a box beam foot → tip, the boom ram from the house
  const { boomTip, stickTip } = excavTips();
  const f = E.foot;
  b.add(box(1, 1, 1), PAINT, { paint: 1, part: PART.box }, segM(f.x, f.y, f.z, boomTip.x, boomTip.y, boomTip.z, 0.5, 0.62));
  b.add(box(0.56, 0.2, 0.7), DARK, { part: PART.box }, M(f.x, boomTip.y, boomTip.z));
  b.add(cyl(0.11, 0.11, 1, 8), CHROME_L, { part: PART.box }, segM(f.x, f.y - 0.35, f.z + 0.3, f.x, f.y + 1.7, f.z + 2.2, 1, 1));
  // stick ram on top of the boom
  b.add(cyl(0.09, 0.09, 1, 8), CHROME_L, { part: PART.box }, segM(f.x, f.y + 1.2, f.z + 1.4, f.x, boomTip.y + 0.55, boomTip.z - 0.6, 1, 1));
  // ── stick (PART.trunk)
  b.add(box(1, 1, 1), PAINT, { paint: 1, part: PART.trunk }, segM(f.x, boomTip.y + 0.35, boomTip.z - 0.2, stickTip.x, stickTip.y, stickTip.z, 0.38, 0.5));
  b.add(cyl(0.12, 0.12, 0.5, 10), DARK, { part: PART.trunk }, M(f.x, boomTip.y, boomTip.z, 0, 0, Math.PI / 2));
  // ── bucket (PART.hood): a scoop hanging from the stick tip, opening forward (+Z), teeth at its lip
  const BK = PART.hood;
  const ty = stickTip.y, tz = stickTip.z, bx = f.x;
  b.add(cyl(0.11, 0.11, 0.7, 10), DARK, { part: BK }, M(bx, ty, tz, 0, 0, Math.PI / 2));
  b.add(box(1.1, 1.1, 0.1), GUNMETAL, { part: BK }, M(bx, ty - 0.6, tz - 0.25, -0.25)); // back plate
  b.add(box(1.1, 0.1, 0.85), GUNMETAL, { part: BK }, M(bx, ty - 1.2, tz + 0.12, 0.1)); // floor
  for (const s of [-1, 1]) b.add(box(0.08, 1.15, 0.95), PAINT, { paint: 1, part: BK }, M(bx + s * 0.55, ty - 0.68, tz + 0.08));
  for (let k = 0; k < 5; k++) b.add(box(0.1, 0.1, 0.3), STEEL, { part: BK }, M(bx - 0.44 + k * 0.22, ty - 1.25, tz + 0.62, 0.1));
  return b.build();
}

// ─────────────────────────────── Bramble Furrow (tractor + plough) ───────────────────────────────
/** Tractor layout (model m): the plough (PART.bumperR) hangs on the 3-point hitch and turns about `hitch`. */
export const TRACTOR = {
  L: 5.2, W: 2.5, height: 3.0,
  frontZ: 1.55, frontR: 0.55, frontTrack: 0.92, frontW: 0.38,
  rearZ: -1.0, rearR: 0.9, rearTrack: 1.02, rearW: 0.6,
  hitch: { y: 0.85, z: -1.95 },
  /** Plough working width (m), its centre (model, lowered), lift angle (rad). */
  plough: { width: 4, z: -3.1, liftRad: 0.42 },
};

export function buildTractor(lod: 0 | 1): THREE.BufferGeometry {
  const T = TRACTOR;
  const b = new VehGeoBuilder(0.25, 0.22);
  if (lod) {
    for (const s of [-1, 1]) {
      b.add(cylX(T.frontR, T.frontW, 8), TRACK, { part: PART.misc, ao: false }, M(s * T.frontTrack, T.frontR, T.frontZ));
      b.add(cylX(T.rearR, T.rearW, 10), TRACK, { part: PART.misc, ao: false }, M(s * T.rearTrack, T.rearR, T.rearZ));
    }
  }
  // chassis + engine block, front axle beam, front weights
  b.add(box(0.8, 0.55, 2.6), DARK, { part: PART.misc }, M(0, 0.82, 0.55));
  b.add(box(1.7, 0.16, 0.2), DARK, { part: PART.misc }, M(0, T.frontR, T.frontZ));
  b.add(box(1.0, 0.36, 0.34), GUNMETAL, { part: PART.bumperF }, M(0, 0.78, 2.62));
  for (let i = 0; i < 4; i++) b.add(box(0.98, 0.04, 0.32), DARK, { part: PART.bumperF }, M(0, 0.66 + i * 0.08, 2.79));
  // hood (paint) + grille + lamps + stack + intake
  b.add(sideX([[-0.2, 1.05], [2.3, 1.05], [2.46, 1.28], [2.4, 1.62], [-0.2, 1.76]], 0.96, 0.05), PAINT, { paint: 1, part: PART.hood });
  b.add(box(0.8, 0.5, 0.05), DARK, { part: PART.front }, M(0, 1.33, 2.44));
  for (let i = 0; i < 5; i++) b.add(box(0.74, 0.03, 0.04), STEEL, { part: PART.front }, M(0, 1.15 + i * 0.09, 2.47));
  for (const s of [-1, 1]) b.add(box(0.14, 0.12, 0.05), HEAD, { paint: LAMP, part: PART.front }, M(s * 0.36, 1.58, 2.42));
  b.add(box(0.98, 0.06, 2.4), CAMO, { paint: 1, part: PART.hood }, M(0, 1.7, 0.9, -0.03));
  b.add(cyl(0.06, 0.07, 1.25, 8), GUNMETAL, { part: PART.extras }, M(0.33, 2.25, 1.65));
  b.add(cyl(0.075, 0.06, 0.12, 8), CHROME_L, { part: PART.extras }, M(0.33, 2.9, 1.65));
  b.add(cyl(0.1, 0.1, 0.8, 8), DARK, { part: PART.extras }, M(-0.33, 2.0, 1.55));
  // cab (glass box on a painted frame) + roof beacon
  if (!lod) cab(b, 0, 1.4, 2.9, -0.95, 1.35, 1.5, PART.roof);
  else b.add(box(1.35, 1.5, 1.5), GLASS, { paint: 0.5, part: PART.glass }, M(0, 2.15, -0.95));
  b.add(box(1.5, 0.12, 1.65), PAINT, { paint: 1, part: PART.roof }, M(0, 2.97, -0.95));
  b.add(cyl(0.1, 0.12, 0.14, 8), 0xff9a2a, { paint: LAMP, part: PART.roof }, M(-0.5, 3.1, -0.6));
  b.add(box(1.5, 0.35, 1.55), PAINT, { paint: 1, part: PART.mid }, M(0, 1.22, -0.95));
  // rear fenders over the big wheels, steps, tail lamps
  for (const s of [-1, 1]) {
    b.add(box(0.7, 0.07, 1.9), PAINT, { paint: 1, part: s > 0 ? PART.doorL : PART.doorR }, M(s * T.rearTrack, 1.95, T.rearZ));
    b.add(box(0.05, 0.6, 1.1), PAINT, { paint: 1, part: s > 0 ? PART.doorL : PART.doorR }, M(s * (T.rearTrack - 0.33), 1.65, T.rearZ));
    b.add(box(0.12, 0.1, 0.05), TAIL, { paint: LAMP, part: PART.rear }, M(s * 0.95, 1.9, T.rearZ - 0.95));
    b.add(box(0.35, 0.05, 0.25), STEEL, { part: PART.misc }, M(s * 0.85, 0.75, -0.2));
  }
  // 3-point hitch arms (fixed on the tractor)
  for (const s of [-1, 1]) b.add(box(1, 1, 1), DARK, { part: PART.rear }, segM(s * 0.45, 0.65, -1.2, s * 0.55, T.hitch.y - 0.1, T.hitch.z, 0.08, 0.08));
  // ── the plough (PART.bumperR): a diagonal beam with five mouldboards + shares, a gauge wheel, the headstock
  const P = PART.bumperR;
  const pz = T.plough.z;
  b.add(box(0.5, 0.6, 0.3), PAINT, { paint: 1, part: P }, M(0, T.hitch.y - 0.05, T.hitch.z - 0.2));
  b.add(box(1, 1, 1), GUNMETAL, { part: P }, segM(-1.9, 0.75, pz + 0.75, 1.9, 0.75, pz - 0.75, 0.16, 0.16));
  b.add(box(1, 1, 1), GUNMETAL, { part: P }, segM(0, T.hitch.y, T.hitch.z - 0.3, 0, 0.75, pz, 0.14, 0.14));
  for (let k = 0; k < 5; k++) {
    const f = k / 4 - 0.5;
    const x = -f * 3.6, z = pz + f * 1.5;
    b.add(box(1, 1, 1), DARK, { part: P }, segM(x, 0.75, z, x, 0.28, z + 0.05, 0.08, 0.12));
    // mouldboard: a twisted curved plate, painted, its share (point) in steel
    b.add(box(0.06, 0.42, 0.62), PAINT, { paint: 1, part: P }, M(x + 0.18, 0.2, z + 0.02, 0, 0.6, 0.25));
    b.add(box(0.1, 0.06, 0.38), STEEL, { part: P }, M(x + 0.05, 0.03, z + 0.24, 0, 0.35, 0));
  }
  b.add(cylX(0.26, 0.14, lod ? 6 : 12), TRACK, { part: P }, M(2.05, 0.26, pz - 0.95));
  return b.build();
}
