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
      b.add(new THREE.DodecahedronGeometry(1.5 + (k % 2) * 0.4, 0), 0x8e8576, { part: B, flat: true }, M(x, S.bedY + 1.0 + (k % 3 === 1 ? 0.5 : 0), z, k, k * 2, 0, 1.3, 0.8, 1.2));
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
