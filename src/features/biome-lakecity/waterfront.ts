import * as THREE from 'three';
import { southShoreZ } from '../../terrain/gen/geo';
import { C, GB, PAL } from './geom';
import { CRANE, DECK, LINK, type LakeLayout } from './gen';
import type { FarLanding } from './lane';
import { len2 } from '../../core/math';

/**
 * B01 · The static waterfront (one merged mesh): marina gangway / guide piles / lamp posts, the fixed fuel pier with
 * its kiosk and barge hull, the harbour quay (deck, walls, fenders, bollards, rails, ramps, office, flood masts), the
 * ferry terminal (plaza, ramps, pier, art-deco terminal building, linkspan towers) + the colliders and night bulbs that
 * go with them. Coordinates relative to the root R (ABSOLUTE (pierX, 0, shoreZ(pierX))): mesh and colliders are
 * placed at R − origin.offset.
 */

export interface ColBox {
  cx: number;
  cy: number;
  cz: number;
  hx: number;
  hy: number;
  hz: number;
  /** Rotation (rad): about x (ramps along z), about z (ramps along x), then yaw about y. */
  rx?: number;
  rz?: number;
  ry?: number;
  material: 'concrete' | 'wood' | 'metal';
  kind: 'building' | 'road';
}

export type BulbKind = 'lamp' | 'red' | 'green' | 'amber' | 'white' | 'aqua';
export const BULB_COLORS: Record<BulbKind, number> = { lamp: 0xffd9a0, red: 0xff3b30, green: 0x3dff8a, amber: 0xffb347, white: 0xfff6e8, aqua: 0x7fe9ff };

export interface Bulb {
  x: number;
  y: number;
  z: number;
  size: number;
  kind: BulbKind;
}

export interface StaticOut {
  gb: GB;
  boxes: ColBox[];
  bulbs: Bulb[];
}

/** Root of the waterfront (ABSOLUTE). */
export function waterfrontRoot(L: LakeLayout): { x: number; z: number } {
  return { x: L.pierX, z: southShoreZ(L.pierX, L.seed) };
}

function lampPost(g: GB, x: number, y: number, z: number, h: number, bulbs: Bulb[], kind: BulbKind = 'lamp'): void {
  const pole = C(0x3c4250);
  g.cyl(x, y, z, 0.12, 0.09, h, 6, pole);
  g.box(x - 0.35, y + h - 0.1, z - 0.2, x + 0.35, y + h + 0.15, z + 0.2, C(PAL.cream));
  bulbs.push({ x, y: y + h - 0.2, z, size: 0.32, kind });
}

/** A sloped slab from (z0, y0) to (z1, y1) across x0..x1 (ramps), + its collider. */
function rampZ(g: GB, boxes: ColBox[], x0: number, x1: number, z0: number, y0: number, z1: number, y1: number, col: THREE.Color, material: ColBox['material']): void {
  const th = 0.5;
  g.quad({ x: x0, y: y0, z: z0 }, { x: x0, y: y1, z: z1 }, { x: x1, y: y1, z: z1 }, { x: x1, y: y0, z: z0 }, col, 1);
  g.quad({ x: x1, y: y0 - th, z: z0 }, { x: x1, y: y0, z: z0 }, { x: x1, y: y1, z: z1 }, { x: x1, y: y1 - th - 1.5, z: z1 }, col, 0.8);
  g.quad({ x: x0, y: y1 - th - 1.5, z: z1 }, { x: x0, y: y1, z: z1 }, { x: x0, y: y0, z: z0 }, { x: x0, y: y0 - th, z: z0 }, col, 0.78);
  const len = len2(z1 - z0, y1 - y0);
  const pitch = Math.atan2(y1 - y0, z1 - z0);
  // box 0.5 m thick under the slope: rotated about x by −pitch (its +z climbs the slope), centre 0.25 m below the
  // surface along the slope normal (0, cos p, −sin p)
  boxes.push({
    cx: (x0 + x1) / 2,
    cy: (y0 + y1) / 2 - Math.cos(pitch) * 0.25,
    cz: (z0 + z1) / 2 + Math.sin(pitch) * 0.25,
    hx: (x1 - x0) / 2,
    hy: 0.25,
    hz: len / 2,
    rx: -pitch,
    material,
    kind: 'road',
  });
}

/** Same along x (ramp rising from x0 to x1). */
function rampX(g: GB, boxes: ColBox[], z0: number, z1: number, x0: number, y0: number, x1: number, y1: number, col: THREE.Color, material: ColBox['material']): void {
  g.quad({ x: x0, y: y0, z: z1 }, { x: x1, y: y1, z: z1 }, { x: x1, y: y1, z: z0 }, { x: x0, y: y0, z: z0 }, col, 1);
  const len = len2(x1 - x0, y1 - y0);
  const slope = Math.atan2(y1 - y0, x1 - x0);
  boxes.push({
    cx: (x0 + x1) / 2 + Math.sin(slope) * 0.25,
    cy: (y0 + y1) / 2 - Math.cos(slope) * 0.25,
    cz: (z0 + z1) / 2,
    hx: len / 2,
    hy: 0.25,
    hz: (z1 - z0) / 2,
    rz: slope,
    material,
    kind: 'road',
  });
}

export function buildWaterfront(L: LakeLayout): StaticOut {
  const R = waterfrontRoot(L);
  const g = new GB();
  const boxes: ColBox[] = [];
  const bulbs: Bulb[] = [];
  const X = (ax: number) => ax - R.x;
  const Z = (az: number) => az - R.z;
  const pile = C(0x5f5a55);
  const conc = C(PAL.concrete);
  const concD = C(PAL.concreteDark);
  const wood = C(PAL.plankA);
  const woodD = C(PAL.plankB);

  // ───── marina: gangway, guide piles, lamps ─────
  const M = L.marina;
  {
    const gx = X(M.gangX);
    const z0 = Z(M.shoreMin - 7);
    const z1 = Z(M.walkZ - 2);
    rampZ(g, boxes, gx - 1.3, gx + 1.3, z0, 0.45, z1, DECK.dock, wood, 'wood');
    for (const sx of [-1, 1]) g.box(gx + sx * 1.3 - 0.05, 0.45, z0 + 2, gx + sx * 1.3 + 0.05, DECK.dock + 1.05, z1, woodD);
    const pileAt = (ax: number, az: number, top = 2.6) => {
      g.cyl(X(ax), -5, Z(az), 0.32, 0.32, top + 5, 7, pile, { top: true, topCol: C(PAL.white) });
    };
    pileAt(M.x0 - 0.5, M.walkZ + 2.6);
    pileAt(M.x1 + 0.5, M.walkZ + 2.6);
    for (const f of M.fingers) {
      pileAt(f - 2, M.fingerZ1 - 1);
      pileAt(f + 2, M.fingerZ0 + 45);
    }
    for (let k = 0; k < 4; k++) lampPost(g, X(M.x0 + 14 + 30 * k), DECK.dock, Z(M.walkZ - 1.6), 3.6, bulbs);
    // marina entrance lights on the outer finger ends (green west, red east) + white tips
    M.fingers.forEach((f, i) => {
      const kind: BulbKind = i === 0 ? 'green' : i === 3 ? 'red' : 'white';
      g.cyl(X(f), DECK.dock, Z(M.fingerZ1 - 0.8), 0.1, 0.1, 1.4, 5, C(PAL.white));
      bulbs.push({ x: X(f), y: DECK.dock + 1.5, z: Z(M.fingerZ1 - 0.8), size: 0.22, kind });
    });
  }

  // ───── fuel pier (fixed, on piles), kiosk, sign, barge hull ─────
  const Fd = L.fuel;
  {
    const x0 = X(Fd.ax - Fd.width / 2);
    const x1 = X(Fd.ax + Fd.width / 2);
    const z0 = Z(Fd.z0);
    const z1 = Z(Fd.z1);
    const y = DECK.fuel;
    for (let z = z0; z < z1; z += 1.2) g.quad({ x: x0, y, z }, { x: x0, y, z: Math.min(z1, z + 1.2) }, { x: x1, y, z: Math.min(z1, z + 1.2) }, { x: x1, y, z }, (Math.round((z - z0) / 1.2) % 2 ? wood : woodD), 1);
    g.box(x0, y - 0.45, z0, x1, y, z1, woodD, { top: wood });
    for (let z = z0 + 4; z < z1; z += 6) for (const x of [x0 + 0.3, x1 - 0.3]) g.cyl(x, -5, z, 0.28, 0.28, y + 5 - 0.4, 6, pile);
    for (let z = z0 + 6; z < z1 - 1; z += 3) g.box(x0 + 0.05, y, z - 0.05, x0 + 0.15, y + 1, z + 0.05, C(PAL.white));
    g.box(x0 + 0.03, y + 0.92, z0 + 6, x0 + 0.17, y + 1.04, z1 - 1, C(PAL.white));
    boxes.push({ cx: (x0 + x1) / 2, cy: y - 0.25, cz: (z0 + z1) / 2, hx: (x1 - x0) / 2, hy: 0.25, hz: (z1 - z0) / 2, material: 'wood', kind: 'road' });
    // kiosk + striped canopy over two pumps at the sea end
    const kz = z1 - 9;
    g.box(x0 + 0.4, y, kz, x0 + 3.4, y + 2.8, kz + 4, C(PAL.cream), { top: C(PAL.coral) });
    g.box(x0 + 0.35, y + 1.4, kz - 0.02, x0 + 3.45, y + 2.2, kz + 4.02, C(PAL.glass));
    for (let i = 0; i < 6; i++) g.box(x0 + 0.2, y + 3.4, kz - 3 + i * 1.6, x1 - 0.2, y + 3.6, kz - 1.4 + i * 1.6, C(i % 2 ? PAL.coral : PAL.cream));
    for (const z of [kz - 2.6, kz + 6.2]) for (const x of [x0 + 0.4, x1 - 0.4]) g.box(x - 0.1, y, z - 0.1, x + 0.1, y + 3.4, z + 0.1, C(PAL.white));
    for (const z of [kz - 1.2, kz + 5]) g.box(x0 + 4.2, y, z - 0.4, x0 + 5.0, y + 1.5, z + 0.4, C(PAL.coral));
    bulbs.push({ x: (x0 + x1) / 2, y: y + 3.2, z: kz + 1.6, size: 0.35, kind: 'amber' }, { x: x1 - 0.5, y: y + 1.6, z: z1 - 0.4, size: 0.2, kind: 'red' });
    // the FUEL sign on two posts at the land end
    g.box(x0 + 0.6, y, z0 + 2, x0 + 0.8, y + 3.6, z0 + 2.2, C(PAL.white));
    g.box(x1 - 0.8, y, z0 + 2, x1 - 0.6, y + 3.6, z0 + 2.2, C(PAL.white));
    g.box(x0 + 0.4, y + 2.4, z0 + 1.95, x1 - 0.4, y + 3.8, z0 + 2.25, C(PAL.butter));
    g.box(x0 + 1.2, y + 2.75, z0 + 1.9, x1 - 1.2, y + 3.45, z0 + 1.95, C(PAL.coral));
    // fuel barge hull (its big tank is a breakable instance)
    const bx = X(Fd.barge.ax);
    const bz = Z(Fd.barge.az);
    g.box(bx - 3.6, -1.2, bz - 6.5, bx + 3.6, 0.9, bz + 6.5, C(0x7a4a3c), { top: C(0x6a6e78) });
    g.box(bx - 3.65, 0.3, bz - 6.55, bx + 3.65, 0.9, bz + 6.55, C(PAL.butter));
    g.beam(bx - 1, 1.4, bz - 6.4, X(Fd.ax + 1), y + 0.4, Z(Fd.z1 - 0.5), 0.25, 0.25, C(PAL.black));
    boxes.push({ cx: bx, cy: -0.15, cz: bz, hx: 3.6, hy: 1.05, hz: 6.5, material: 'metal', kind: 'building' });
  }

  // ───── harbour quay ─────
  const H = L.harbour;
  {
    const x0 = X(H.x0);
    const x1 = X(H.x1);
    const z0 = Z(H.zLand);
    const z1 = Z(H.zFace);
    const y = DECK.quay;
    const railSea = z1 - 4;
    const railLand = railSea - CRANE.gauge;
    g.box(x0, y - 1.2, z0, x1, y, z1, concD, { top: conc });
    g.box(x0, -14, z1 - 0.9, x1, y - 1.2, z1, concD); // front wall to the dredged bottom
    g.box(x0 - 0.9, -8, z0, x0, y, z1, concD);
    g.box(x1, -8, z0, x1 + 0.9, y, z1, concD);
    g.box(x0 - 0.2, y, z1 - 0.5, x1 + 0.2, y + 0.18, z1, C(PAL.white)); // edge coping
    for (let x = x0 + 6; x < x1 - 3; x += 12) {
      g.box(x - 0.7, -0.6, z1, x + 0.7, y - 0.3, z1 + 0.7, C(PAL.rubber)); // fender
      g.cyl(x + 6, y, z1 - 1.4, 0.32, 0.26, 0.75, 7, C(PAL.black), { top: true }); // bollard
    }
    // crane rails (dark strips) and painted yard lines
    for (const rz of [railSea, railLand]) g.box(x0, y, rz - 0.45, x1, y + 0.08, rz + 0.45, C(PAL.rail), { top: C(0x8d8a86) });
    for (const lz of [railLand - 6, z0 + 6]) g.box(x0 + 2, y + 0.01, lz - 0.12, x1 - 2, y + 0.04, lz + 0.12, C(PAL.butter));
    for (let x = x0 + 30; x < x1 - 20; x += 35) g.box(x - 0.12, y + 0.01, z0 + 7, x + 0.12, y + 0.04, railLand - 7, C(PAL.white));
    boxes.push({ cx: (x0 + x1) / 2, cy: (y - 10) / 2, cz: (z0 + z1) / 2, hx: (x1 - x0) / 2, hy: (y + 10) / 2, hz: (z1 - z0) / 2, material: 'concrete', kind: 'road' });
    // access ramps from the beach
    for (const rx of [x0 + 22, x1 - 72]) rampZ(g, boxes, rx, rx + 50, z0 - 15, 0.5, z0, y, conc, 'concrete');
    // harbour office (art-deco, two floors) at the west end
    const ox0 = x0 + 4;
    const oz0 = z0 + 3;
    g.box(ox0, y, oz0, ox0 + 18, y + 7.2, oz0 + 11, C(PAL.cream), { top: C(PAL.concrete) });
    for (const fy of [y + 1.2, y + 4.6]) g.box(ox0 - 0.03, fy, oz0 + 1, ox0 + 18.03, fy + 1.5, oz0 + 10, C(PAL.glass));
    g.box(ox0 - 0.1, y + 6.6, oz0 - 0.1, ox0 + 18.1, y + 7.4, oz0 + 11.1, C(PAL.coral));
    g.cyl(ox0 + 18, y, oz0 + 5.5, 3.2, 3.2, 8.4, 12, C(PAL.cream), { top: true, topCol: C(PAL.aqua) });
    g.box(ox0 + 8.9, y + 7.4, oz0 + 5.4, ox0 + 9.1, y + 12, oz0 + 5.6, C(PAL.steel));
    bulbs.push({ x: ox0 + 9, y: y + 12.1, z: oz0 + 5.5, size: 0.25, kind: 'red' });
    boxes.push({ cx: ox0 + 9, cy: y + 3.6, cz: oz0 + 5.5, hx: 9, hy: 3.6, hz: 5.5, material: 'concrete', kind: 'building' });
    // flood-light masts over the yard
    for (const fx of [x0 + 32, x0 + 104, x0 + 178, x1 - 8]) {
      g.cyl(fx, y, z0 + 4, 0.35, 0.25, 18, 6, C(0x9aa0a8));
      g.box(fx - 1.6, y + 17.6, z0 + 3.4, fx + 1.6, y + 18.4, z0 + 4.6, C(0x3c4250));
      bulbs.push({ x: fx - 0.9, y: y + 17.7, z: z0 + 4.7, size: 0.45, kind: 'lamp' }, { x: fx + 0.9, y: y + 17.7, z: z0 + 4.7, size: 0.45, kind: 'lamp' });
    }
  }

  // ───── ferry terminal ─────
  const T = L.terminal;
  {
    const cx = X(T.ax);
    const z0 = Z(T.zLand);
    const zp = Z(T.zPlaza);
    const zh = Z(T.zHinge);
    const y = DECK.terminal;
    const ph = T.plazaHalf;
    const pw = T.pierHalf;
    // plaza (on land) + pier (on piles)
    g.box(cx - ph, y - 1.6, z0, cx + ph, y, zp, concD, { top: C(0xe6dfd2) });
    g.box(cx - pw, y - 0.8, zp, cx + pw, y, zh, concD, { top: conc });
    for (let z = zp + 6; z < zh; z += 9) for (const x of [cx - pw + 0.8, cx + pw - 0.8]) g.cyl(x, -6, z, 0.45, 0.45, y + 6 - 0.8, 7, pile);
    g.box(cx - pw, -6, zh - 1, cx + pw, y - 0.8, zh, concD); // berth face
    for (const sx of [-1, 1]) g.box(cx + sx * pw - 0.15, y, zp + 3, cx + sx * pw + 0.15, y + 1.05, zh - 2, C(PAL.white));
    boxes.push({ cx, cy: (y - 4) / 2, cz: (z0 + zp) / 2, hx: ph, hy: (y + 4) / 2, hz: (zp - z0) / 2, material: 'concrete', kind: 'road' });
    boxes.push({ cx, cy: y - 0.4, cz: (zp + zh) / 2, hx: pw, hy: 0.4, hz: (zh - zp) / 2, material: 'concrete', kind: 'road' });
    for (const sx of [-1, 1]) boxes.push({ cx: cx + sx * pw, cy: y + 0.5, cz: (zp + 3 + zh - 2) / 2, hx: 0.15, hy: 0.5, hz: (zh - zp - 5) / 2, material: 'metal', kind: 'building' });
    // lane markings: three boarding lanes down the pier
    for (const lx of [-4, 0, 4]) for (let z = zp + 4; z < zh - 4; z += 7) g.box(cx + lx - 0.1, y + 0.01, z, cx + lx + 0.1, y + 0.03, z + 3.5, C(PAL.white));
    g.box(cx - pw + 1, y + 0.01, zh - 3, cx + pw - 1, y + 0.03, zh - 2.6, C(PAL.butter)); // stop line
    // ramps up from the promenade (west) and from the beach road (north)
    rampZ(g, boxes, cx - 30, cx + 30, z0 - 13, 0.35, z0, y, C(0xe6dfd2), 'concrete');
    rampX(g, boxes, z0 + 4, zp - 4, cx - ph - 13, 0.35, cx - ph, y, C(0xe6dfd2), 'concrete');
    // terminal building: art-deco block with a round corner tower, glass bands, coral parapet, sign mast
    const bx0 = cx + 12;
    const bx1 = cx + ph - 2;
    const bz0 = z0 + 3;
    const bz1 = z0 + 19;
    g.box(bx0, y, bz0, bx1, y + 9, bz1, C(PAL.cream), { top: C(PAL.concrete) });
    for (const fy of [y + 1.3, y + 5.4]) g.box(bx0 - 0.03, fy, bz0 + 1, bx1 + 0.03, fy + 2, bz1 - 1, C(PAL.glass));
    g.box(bx0 - 0.12, y + 8.4, bz0 - 0.12, bx1 + 0.12, y + 9.6, bz1 + 0.12, C(PAL.coral));
    g.cyl(bx0, y, bz1, 4.2, 4.2, 11, 16, C(PAL.cream), { top: true, topCol: C(PAL.aqua) });
    g.cyl(bx0, y + 4.2, bz1, 4.25, 4.25, 2.6, 16, C(PAL.glass));
    g.box(bx0 - 0.15, y + 11, bz1 - 0.15, bx0 + 0.15, y + 19, bz1 + 0.15, C(PAL.steel));
    g.box(bx0 - 0.15, y + 15.5, bz1 - 3.6, bx0 + 0.15, y + 18.5, bz1 + 3.6, C(PAL.aqua)); // HALCYON FERRY sign board
    g.box(bx0 - 0.2, y + 16.4, bz1 - 3.0, bx0 + 0.2, y + 17.6, bz1 + 3.0, C(PAL.cream));
    bulbs.push({ x: bx0, y: y + 19.1, z: bz1, size: 0.3, kind: 'red' });
    boxes.push({ cx: (bx0 + bx1) / 2, cy: y + 4.5, cz: (bz0 + bz1) / 2, hx: (bx1 - bx0) / 2, hy: 4.5, hz: (bz1 - bz0) / 2, material: 'concrete', kind: 'building' });
    boxes.push({ cx: bx0, cy: y + 5.5, cz: bz1, hx: 3.2, hy: 5.5, hz: 3.2, material: 'concrete', kind: 'building' });
    // linkspan lifting towers at the hinge
    for (const sx of [-1, 1]) {
      const tx = cx + sx * (LINK.width / 2 + 1.4);
      g.box(tx - 0.5, y, zh - 1.4, tx + 0.5, y + 11, zh - 0.4, C(PAL.butter));
      g.box(tx - 0.5, y, zh + 0.6, tx + 0.5, y + 11, zh + 1.6, C(PAL.butter));
      g.box(tx - 0.6, y + 10.4, zh - 1.5, tx + 0.6, y + 11.2, zh + 1.7, C(PAL.steel));
      bulbs.push({ x: tx, y: y + 11.4, z: zh, size: 0.25, kind: 'amber' });
    }
    g.box(cx - LINK.width / 2 - 1.9, y + 10.4, zh - 0.3, cx + LINK.width / 2 + 1.9, y + 11.2, zh + 0.5, C(PAL.steel));
    for (let k = 0; k < 4; k++) lampPost(g, cx + (k % 2 ? pw - 1 : -pw + 1), y, zp + 14 + 25 * Math.floor(k / 2) + (k % 2) * 12, 5, bulbs);
    for (let k = 0; k < 3; k++) lampPost(g, cx - ph + 8 + 24 * k, y, z0 + 2, 5, bulbs);
  }
  return { gb: g, boxes, bulbs };
}

/**
 * The far-shore landing (its own root at the far hinge): a 20 m pier from the shore to the hinge, a fixed linkspan
 * at boarding angle, a waiting hut, lamps. Local frame: +z = toward the sea (−d), origin at the hinge, deck y 1.6.
 */
export function buildFarTerminal(F: FarLanding): StaticOut {
  const g = new GB();
  const boxes: ColBox[] = [];
  const bulbs: Bulb[] = [];
  const pileC = C(0x5f5a55);
  const y = DECK.terminal;
  const len = len2(F.hingeX - F.shoreX, F.hingeZ - F.shoreZ) + 14; // pier from 14 m inland to the hinge
  const zA = -len;
  g.box(-10, y - 0.8, zA, 10, y, 0, C(PAL.concreteDark), { top: C(PAL.concrete) });
  for (let z = zA + 18; z < 0; z += 9) for (const x of [-9.2, 9.2]) g.cyl(x, -6, z, 0.45, 0.45, y + 6 - 0.8, 7, pileC);
  for (const sx of [-1, 1]) g.box(sx * 10 - 0.15, y, zA + 6, sx * 10 + 0.15, y + 1.05, -2, C(PAL.white));
  boxes.push({ cx: 0, cy: y - 0.4, cz: zA / 2, hx: 10, hy: 0.4, hz: -zA / 2, material: 'concrete', kind: 'road' });
  rampZ(g, boxes, -8, 8, zA - 12, Math.max(0.3, F.landY - 0.2), zA, y, C(PAL.concrete), 'concrete');
  // fixed linkspan down to the ferry deck
  const pitch = Math.atan2(3.0 - y, LINK.len);
  g.quad({ x: -LINK.width / 2, y, z: 0 }, { x: -LINK.width / 2, y: y + Math.sin(pitch) * LINK.len, z: LINK.len }, { x: LINK.width / 2, y: y + Math.sin(pitch) * LINK.len, z: LINK.len }, { x: LINK.width / 2, y, z: 0 }, C(0x5a5d66), 1);
  boxes.push({ cx: 0, cy: y + (Math.sin(pitch) * LINK.len) / 2 - 0.25, cz: LINK.len / 2, hx: LINK.width / 2, hy: 0.25, hz: LINK.len / 2, rx: -pitch, material: 'metal', kind: 'road' });
  for (const sx of [-1, 1]) g.box(sx * (LINK.width / 2) - 0.15, y, 0, sx * (LINK.width / 2) + 0.15, y + 1.1 + Math.sin(pitch) * LINK.len, LINK.len, C(PAL.butter));
  // hut + sign + lamps
  g.box(4, y, zA + 6, 9.4, y + 3.4, zA + 14, C(PAL.cream), { top: C(PAL.coral) });
  g.box(3.97, y + 1.2, zA + 7, 9.43, y + 2.4, zA + 13, C(PAL.glass));
  boxes.push({ cx: 6.7, cy: y + 1.7, cz: zA + 10, hx: 2.7, hy: 1.7, hz: 4, material: 'concrete', kind: 'building' });
  for (const sx of [-1, 1]) {
    g.box(sx * 6 - 0.5, y, -1.4, sx * 6 + 0.5, y + 9, -0.4, C(PAL.butter));
    bulbs.push({ x: sx * 6, y: y + 9.3, z: -0.9, size: 0.25, kind: 'amber' });
  }
  for (const z of [zA + 20, zA / 2, -8]) lampPost(g, -9, y, z, 5, bulbs);
  return { gb: g, boxes, bulbs };
}
