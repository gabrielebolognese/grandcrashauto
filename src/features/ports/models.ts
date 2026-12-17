import * as THREE from 'three';
import { Geo } from '../farms/models';
import { BOX, DECK_Y, FACE_V, GAUGE, RAIL_V0, type PortSite, type Yard } from './gen';
import { len2 } from '../../core/math';

/**
 * T5-N03 · Procedural port geometry (no assets): non-indexed position / normal / colour. Vertex colours are the shading
 * detail (ribs, doors, soles, screens); the per-instance colour multiplies them (livery, shoe colour, crane paint).
 * Every shape here is drawn with ONE program (`ports.mat`: vertex × instance colour).
 */

const W = 0xffffff;

/** Unit container (x = width, y = height, z = length, centred): LOD0 corrugated sides + doors, 52 tris. */
export function containerGeo(): THREE.BufferGeometry {
  const g = new Geo();
  const n = 10;
  for (let i = 0; i < n; i++) {
    const z0 = -0.5 + i / n, z1 = -0.5 + (i + 1) / n;
    const k = i % 2 ? 0.8 : 1;
    // +x side and −x side (ribbed by alternating shade)
    g.quad([0.5, -0.5, z1], [0.5, -0.5, z0], [0.5, 0.5, z0], [0.5, 0.5, z1], W, k);
    g.quad([-0.5, -0.5, z0], [-0.5, -0.5, z1], [-0.5, 0.5, z1], [-0.5, 0.5, z0], W, k * 0.94);
  }
  g.quad([-0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, -0.5], [-0.5, 0.5, -0.5], W, 0.92);
  g.quad([-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, -0.5, 0.5], [-0.5, -0.5, 0.5], W, 0.45);
  // door end (+z): two leaves + the locking bars
  g.quad([-0.5, -0.5, 0.5], [-0.03, -0.5, 0.5], [-0.03, 0.5, 0.5], [-0.5, 0.5, 0.5], W, 0.78);
  g.quad([-0.03, -0.5, 0.5], [0.03, -0.5, 0.5], [0.03, 0.5, 0.5], [-0.03, 0.5, 0.5], W, 0.4);
  g.quad([0.03, -0.5, 0.5], [0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [0.03, 0.5, 0.5], W, 0.74);
  g.quad([0.5, -0.5, -0.5], [-0.5, -0.5, -0.5], [-0.5, 0.5, -0.5], [0.5, 0.5, -0.5], W, 0.86);
  return g.build();
}

/** Unit container LOD1: a plain shaded box (12 tris). */
export function containerLowGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5, W);
  const geo = g.build();
  // shade: sides 0.88, top 0.95, bottom 0.45 (by normal)
  const n = geo.getAttribute('normal'), c = geo.getAttribute('color');
  for (let i = 0; i < n.count; i++) {
    const ny = n.getY(i);
    const k = ny > 0.5 ? 0.95 : ny < -0.5 ? 0.45 : n.getX(i) !== 0 ? 0.88 : 0.8;
    c.setXYZ(i, k, k, k);
  }
  return geo;
}

/** Unit box for the crane kit (instance colour = paint). */
export function unitBoxGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5, W);
  return g.build();
}

/** A tiny octahedron (8 tris) into g. */
function octa(g: Geo, cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, hex: number, k = 1): void {
  const px = [cx + rx, cy, cz], nx = [cx - rx, cy, cz], py = [cx, cy + ry, cz], ny = [cx, cy - ry, cz], pz = [cx, cy, cz + rz], nz = [cx, cy, cz - rz];
  const T = (a: number[], b: number[], c: number[], kk: number) => g.tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], hex, k * kk);
  T(px, py, pz, 1);
  T(pz, py, nx, 0.95);
  T(nx, py, nz, 0.9);
  T(nz, py, px, 0.95);
  T(pz, ny, px, 0.7);
  T(nx, ny, pz, 0.68);
  T(nz, ny, nx, 0.65);
  T(px, ny, nz, 0.68);
}

/** Rubber duck (~0.45 m, 24 tris; floats with y 0 on the waterline). Instance colour white = the classic yellow. */
export function duckGeo(): THREE.BufferGeometry {
  const g = new Geo();
  octa(g, 0, 0.08, -0.02, 0.2, 0.13, 0.25, 0xffd43b);
  octa(g, 0, 0.27, 0.12, 0.11, 0.11, 0.11, 0xffd43b);
  octa(g, 0, 0.25, 0.27, 0.06, 0.03, 0.08, 0xff8a1e);
  return g.build();
}

/** Beach ball (r 0.35, 20 tris, panels shaded). */
export function ballGeo(): THREE.BufferGeometry {
  const ico = new THREE.IcosahedronGeometry(0.35, 0).toNonIndexed();
  const p = ico.getAttribute('position');
  const g = new Geo();
  for (let i = 0; i < p.count; i += 3) {
    const k = (i / 3) % 3 === 0 ? 1 : (i / 3) % 3 === 1 ? 0.55 : 0.85;
    g.tri(p.getX(i), p.getY(i), p.getZ(i), p.getX(i + 1), p.getY(i + 1), p.getZ(i + 1), p.getX(i + 2), p.getY(i + 2), p.getZ(i + 2), W, k);
  }
  ico.dispose();
  return g.build();
}

/** Sneaker (0.32 m): white sole + coloured upper. */
export function sneakerGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(-0.06, 0, -0.16, 0.06, 0.035, 0.16, W, 1.4);
  g.box(-0.055, 0.035, -0.15, 0.055, 0.1, 0.05, W, 1);
  g.box(-0.05, 0.035, 0.05, 0.05, 0.065, 0.15, W, 0.9);
  return g.build();
}

/** Flat-pack furniture plank (2 × 0.4 m). */
export function plankGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(-0.2, 0, -1, 0.2, 0.04, 1, W);
  return g.build();
}

/** Flat TV (0.9 × 0.55 m): frame + dark screen. */
export function tvGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(-0.45, 0, -0.04, 0.45, 0.55, 0.04, W, 0.6);
  g.quad([-0.42, 0.03, 0.041], [0.42, 0.03, 0.041], [0.42, 0.52, 0.041], [-0.42, 0.52, 0.041], 0x203040, 0.5);
  return g.build();
}

/** Straddle carrier (local: z along its travel, y up, footprint ±2.6 × ±5) carrying a box under its frame. */
export function carrierGeo(): THREE.BufferGeometry {
  const g = new Geo();
  const Y = 0xf2c14e;
  for (const sx of [-2.4, 2.4]) {
    g.box(sx - 0.35, 0.6, -4.6, sx + 0.35, 1.3, 4.6, 0x3a3d44); // wheel beam
    for (const sz of [-3.8, 3.8]) g.box(sx - 0.25, 1.3, sz - 0.25, sx + 0.25, 13.5, sz + 0.25, Y);
    g.box(sx - 0.3, 12.8, -4.2, sx + 0.3, 13.6, 4.2, Y);
    for (const sz of [-4.3, -1.5, 1.5, 4.3]) g.box(sx - 0.38, 0, sz - 0.6, sx + 0.38, 1.2, sz + 0.6, 0x222428);
  }
  g.box(-2.6, 13.4, -1.2, 2.6, 14.2, 1.2, Y);
  g.box(-2.6, 13.4, 3.4, 2.6, 14.2, 4.4, Y);
  g.box(1.2, 14.2, 3.2, 2.8, 16.2, 4.8, 0xfff4e0); // cab
  g.quad([1.21, 14.9, 4.81], [2.79, 14.9, 4.81], [2.79, 15.9, 4.81], [1.21, 15.9, 4.81], 0x5cc8d6);
  // the box it carries (spreader-held, 2 m up)
  g.box(-1.22, 2.0, -3.03, 1.22, 4.59, 3.03, 0x2f6fb0, 0.95);
  g.box(-1.3, 4.6, -3.1, 1.3, 5.0, 3.1, 0x3a3d44);
  return g.build();
}

/** Rubber-tyred yard gantry spanning a block (span 24 m, local x across the block, z along it). */
export function rtgGeo(): THREE.BufferGeometry {
  const g = new Geo();
  const P = 0x3f9fc4;
  for (const sx of [-12, 12]) {
    for (const sz of [-4, 4]) {
      g.box(sx - 0.5, 1.2, sz - 0.5, sx + 0.5, 22, sz + 0.5, P);
      g.box(sx - 0.7, 0, sz - 1, sx + 0.7, 1.4, sz + 1, 0x222428);
    }
    g.box(sx - 0.6, 1.2, -4.6, sx + 0.6, 2.4, 4.6, P);
  }
  for (const sz of [-4, 4]) g.box(-12.6, 21.5, sz - 0.7, 12.6, 23.2, sz + 0.7, P);
  g.box(-3, 23.2, -2.6, 3, 25.5, 2.6, 0xfff4e0);
  g.box(8, 18, 3.5, 11.4, 21, 5.6, 0xfff4e0);
  return g.build();
}

/** Ground of a loaded port, built in the port frame (u, y, v): deck, quay wall, rails, markings, fence, gate, office. */
export function groundGeo(P: PortSite, Y: Yard): THREE.BufferGeometry {
  const g = new Geo();
  const D = DECK_Y + 0.03;
  const u0 = -P.L / 2, u1 = P.L / 2;
  const vb = P.D + 24;
  const CONC = 0xc9c3b8, ASPH = 0x5a5d66, YEL = 0xf2c14e, WHITE = 0xf4f1ea, DARK = 0x3a3d44;
  // apron (concrete) and the asphalt yard
  g.quad([u0, D, FACE_V], [u1, D, FACE_V], [u1, D, 60], [u0, D, 60], CONC);
  g.quad([u0, D, 60], [u1, D, 60], [u1, D, vb], [u0, D, vb], ASPH);
  // quay wall down to the seabed + a coping edge
  g.quad([u1, D, FACE_V], [u0, D, FACE_V], [u0, -14, FACE_V], [u1, -14, FACE_V], 0x9a948a);
  g.box(u0, D, FACE_V - 0.1, u1, D + 0.35, FACE_V + 0.9, 0xefe6d6);
  // rails (2 lines), yellow safety lines along the crane lane
  const RY = D + 0.02;
  for (const rv of [RAIL_V0, RAIL_V0 + GAUGE]) g.quad([u0 + 4, RY, rv - 0.3], [u1 - 4, RY, rv - 0.3], [u1 - 4, RY, rv + 0.3], [u0 + 4, RY, rv + 0.3], DARK);
  for (const lv of [RAIL_V0 - 2.5, RAIL_V0 + GAUGE + 2.5, 56]) g.quad([u0 + 4, RY, lv - 0.18], [u1 - 4, RY, lv - 0.18], [u1 - 4, RY, lv + 0.18], [u0 + 4, RY, lv + 0.18], YEL);
  // block outlines + slot ticks (white paint), aisle centre lines (yellow dashes)
  for (const b of Y.blocks) {
    const a = b.u - b.hu - 0.5, c = b.u + b.hu + 0.5, d0 = b.v - b.hv - 0.5, d1 = b.v + b.hv + 0.5;
    g.quad([a, RY, d0], [c, RY, d0], [c, RY, d0 + 0.25], [a, RY, d0 + 0.25], WHITE);
    g.quad([a, RY, d1 - 0.25], [c, RY, d1 - 0.25], [c, RY, d1], [a, RY, d1], WHITE);
    g.quad([a, RY, d0], [a + 0.25, RY, d0], [a + 0.25, RY, d1], [a, RY, d1], WHITE);
    g.quad([c - 0.25, RY, d0], [c, RY, d0], [c, RY, d1], [c - 0.25, RY, d1], WHITE);
  }
  for (const au of Y.aisles) {
    for (let v = Y.aisleV0 + 4; v < Y.aisleV1 - 6; v += 9) g.quad([au - 0.15, RY, v], [au + 0.15, RY, v], [au + 0.15, RY, v + 4.5], [au - 0.15, RY, v + 4.5], YEL);
  }
  // bollards along the quay
  for (let u = u0 + 12; u < u1 - 8; u += 22) g.box(u - 0.45, D, FACE_V + 1.1, u + 0.45, D + 0.9, FACE_V + 2.0, DARK);
  // lamp masts (40 m, 4-lamp heads) in the yard
  for (let k = 0; k < Y.aisles.length; k += 3) {
    const au = Y.aisles[k];
    for (const lv of [Y.aisleV0 + 20, (Y.aisleV0 + Y.aisleV1) / 2, Y.aisleV1 - 20]) {
      g.box(au - 0.4, D, lv - 0.4, au + 0.4, D + 36, lv + 0.4, 0xb9c0c7);
      g.box(au - 2.2, D + 36, lv - 1.2, au + 2.2, D + 37.2, lv + 1.2, 0x8e959c);
    }
  }
  // reefer racks: steel frames with walkways along the reefer blocks
  for (const b of Y.blocks) {
    if (!b.reefer) continue;
    for (let v = b.v - b.hv; v <= b.v + b.hv + 0.1; v += BOX.slot * 2) {
      g.box(b.u - b.hu - 1.4, D, v - 0.2, b.u - b.hu - 1.0, D + 11.5, v + 0.2, 0x8e959c);
      g.box(b.u + b.hu + 1.0, D, v - 0.2, b.u + b.hu + 1.4, D + 11.5, v + 0.2, 0x8e959c);
    }
    for (const y of [3.6, 7.2, 10.8]) {
      g.box(b.u - b.hu - 2.2, D + y, b.v - b.hv, b.u - b.hu - 1.0, D + y + 0.2, b.v + b.hv, 0x9ee0c8);
      g.box(b.u + b.hu + 1.0, D + y, b.v - b.hv, b.u + b.hu + 2.2, D + y + 0.2, b.v + b.hv, 0x9ee0c8);
    }
  }
  // hazmat row: red fence + a hatched pad
  const H = Y.hazmat;
  const hu0 = H.u - 13, hu1 = H.u + 13, hv0 = H.v - H.len / 2 - 8, hv1 = H.v + H.len / 2 + 8;
  g.quad([hu0, RY, hv0], [hu1, RY, hv0], [hu1, RY, hv1], [hu0, RY, hv1], 0x8a6f62);
  const fence = (a0: number, b0: number, a1: number, b1: number) => {
    const L = len2(a1 - a0, b1 - b0);
    const n = Math.max(1, Math.round(L / 6));
    for (let i = 0; i <= n; i++) {
      const t = i / n, x = a0 + (a1 - a0) * t, z = b0 + (b1 - b0) * t;
      g.box(x - 0.1, D, z - 0.1, x + 0.1, D + 2.6, z + 0.1, 0xc8302a);
    }
    g.beam(a0, D + 2.4, b0, a1, D + 2.4, b1, 0.12, 0xc8302a);
    g.beam(a0, D + 1.2, b0, a1, D + 1.2, b1, 0.08, 0xc8302a);
  };
  fence(hu0, hv0, hu1, hv0);
  fence(hu1, hv0, hu1, hv1);
  fence(hu1, hv1, hu0, hv1);
  fence(hu0, hv1, hu0, hv0 + 12);
  // the back fence with the gate, gatehouse, truck lanes and an office block
  const gu = P.gateU;
  const fv = P.D + 10;
  for (const [a, b] of [[u0 + 6, gu - 22], [gu + 22, u1 - 6]] as [number, number][]) {
    if (b - a < 2) continue;
    g.box(a, D, fv - 0.12, b, D + 3, fv + 0.12, 0xb9c0c7);
    for (let u = a; u <= b; u += 8) g.box(u - 0.15, D, fv - 0.15, u + 0.15, D + 3.2, fv + 0.15, 0x8e959c);
  }
  g.box(gu - 18, D + 6.5, fv - 6, gu + 18, D + 7.3, fv + 6, 0xfff4e0); // canopy over the lanes
  for (const su of [-17, -6, 6, 17]) g.box(gu + su - 0.4, D, fv - 0.4, gu + su + 0.4, D + 6.5, fv + 0.4, 0xb9c0c7);
  g.box(gu - 1.6, D, fv - 3, gu + 1.6, D + 3.2, fv + 3, 0xff7a6b); // the booth
  g.box(gu + 30, D, fv - 26, gu + 62, D + 14, fv - 8, [0xfff4e0, 0xfff4e0, 0xe8604f, 0xfff4e0, 0xffb38a, 0xfff4e0]); // office
  for (let y = 3; y < 13; y += 3.4) g.box(gu + 30.1, D + y, fv - 25.9, gu + 61.9, D + y + 1.4, fv - 25.8, 0x5cc8d6);
  return g.build();
}

/** Far silhouette of a port's yard: every block as one box per tier band (inset so the near pool wins). */
export function farYardGeo(Y: Yard): THREE.BufferGeometry {
  const g = new Geo();
  const D = DECK_Y;
  for (let i = 0; i < Y.blocks.length; i++) {
    const b = Y.blocks[i];
    let maxT = 0;
    for (let c = b.c0; c < b.c0 + b.cn; c++) if (Y.colTiers[c] > maxT) maxT = Y.colTiers[c];
    for (let t = 0; t < Math.max(1, maxT - 1); t++) {
      const hex = [0xd9503f, 0x2f6fb0, 0xe2a33b, 0x3f8f5a, 0x8a4f9e, 0x1f8a8f][(t + i) % 6];
      g.box(b.u - b.hu + 0.4, D + t * BOX.h, b.v - b.hv + 0.4, b.u + b.hu - 0.4, D + (t + 1) * BOX.h - 0.05, b.v + b.hv - 0.4, hex, 0.9);
    }
  }
  return g.build();
}

/** Far shell: deck slab + cranes (standing, or lying where they fell). */
export function farShellGeo(P: PortSite, down: ReadonlySet<number>, ship = false): THREE.BufferGeometry {
  const g = new Geo();
  const D = DECK_Y;
  if (ship && P.berths.length) {
    // T5-N03-b: SH01 off: the static ship's silhouette at the middle berth (hull, deck cargo, accommodation)
    const b = P.berths[Math.floor(P.berths.length / 2)];
    const L = Math.max(170, Math.min(300, Math.max(b.len, P.L * 0.4)));
    const B = Math.round(L / 7.2);
    const vc = FACE_V - 12 - B / 2, u0 = b.u - L / 2;
    g.box(u0, -2, vc - B / 2, u0 + L, 10, vc + B / 2, [0x24476b, 0x24476b, 0x8a8f96, 0x24476b, 0x24476b, 0x24476b]);
    g.box(u0 + 34, 10, vc - B / 2 + 1.5, u0 + L - 20, 22, vc + B / 2 - 1.5, 0xd9503f, 0.85);
    g.box(u0 + 12, 10, vc - B / 2 + 2, u0 + 30, 38, vc + B / 2 - 2, 0xfff4e0);
  }
  g.quad([-P.L / 2, D + 0.02, FACE_V], [P.L / 2, D + 0.02, FACE_V], [P.L / 2, D + 0.02, P.D + 24], [-P.L / 2, D + 0.02, P.D + 24], 0x8a8a8c);
  for (let k = 0; k < P.craneU.length; k++) {
    const u = P.craneU[k];
    const c = P.craneColor;
    const v = RAIL_V0 + GAUGE / 2;
    if (down.has(k)) {
      g.box(u - 2, D, v - 70, u + 70, D + 14, v + 40, c, 0.8);
      continue;
    }
    for (const lu of [-9, 9]) for (const lv of [-15.25, 15.25]) g.box(u + lu - 0.9, D, v + lv - 0.9, u + lu + 0.9, D + 46, v + lv + 0.9, c);
    g.box(u - 5.5, D + 44, v - 78, u + 5.5, D + 48, v + 40, c);
    g.box(u - 1.2, D + 46, v + 4, u + 1.2, D + 78, v + 8, c);
    g.box(u - 6, D + 48, v + 22, u + 6, D + 55, v + 34, 0xfff4e0);
  }
  return g.build();
}

/** Static ship at berth (SH01 off), port frame: hull dims + the top of its deck cargo, for colliders. */
export interface ShipDims {
  uc: number;
  vc: number;
  L: number;
  B: number;
  /** deck height, top of the container stacks (y) */
  deck: number;
  top: number;
  /** u range of the cargo bays */
  bay0: number;
  bay1: number;
}

/**
 * T5-N03-b · a container ship moored at the quay when SH01 is off (one merged mesh in the port frame, ~4k tris): navy
 * hull with a red boot-top, raked bow, accommodation block + funnel aft, bays of stacked boxes in the yard liveries.
 */
export function staticShipGeo(D: ShipDims, seed: number): THREE.BufferGeometry {
  const g = new Geo();
  const { uc, vc, L, B, deck } = D;
  const u0 = uc - L / 2, ub = uc + L / 2 - 36, ut = uc + L / 2;
  const NAVY = 0x24476b, RED = 0xb8403a, GREY = 0x8a8f96, WHITE = 0xfff4e0, DARK = 0x2a3440;
  const v0 = vc - B / 2, v1 = vc + B / 2;
  g.box(u0, -4, v0, ub, 1.2, v1, RED);
  g.box(u0, 1.2, v0, ub, deck, v1, [NAVY, NAVY, GREY, RED, NAVY, NAVY]);
  // raked bow (both windings: the wedge is seen from every side)
  const both = (a: number[], b: number[], c: number[], hex: number) => {
    g.tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], hex);
    g.tri(a[0], a[1], a[2], c[0], c[1], c[2], b[0], b[1], b[2], hex);
  };
  const P1 = [ub, -4, v0], P2 = [ub, -4, v1], P3 = [ub, deck, v1], P4 = [ub, deck, v0], T1 = [ut - 10, -4, vc], T2 = [ut, deck + 2.5, vc];
  both(P1, T1, T2, NAVY);
  both(P1, T2, P4, NAVY);
  both(P2, P3, T2, NAVY);
  both(P2, T2, T1, NAVY);
  both(P4, T2, P3, GREY);
  // white sheer line
  g.box(u0, deck - 0.6, v0 - 0.05, ub, deck - 0.2, v1 + 0.05, WHITE);
  // accommodation aft: block, window bands, bridge wings, funnel
  const a0 = u0 + 12, a1 = u0 + 30;
  g.box(a0, deck, v0 + 2, a1, deck + 28, v1 - 2, WHITE);
  for (let y = deck + 3; y < deck + 27; y += 3.4) g.box(a0 - 0.1, y, v0 + 1.9, a1 + 0.1, y + 1.1, v1 - 1.9, DARK);
  g.box(a1 - 5, deck + 25, v0 - 1, a1 + 1, deck + 27, v1 + 1, WHITE);
  g.box(u0 + 4, deck, vc - 3, u0 + 10, deck + 22, vc + 3, 0xe8604f);
  g.box(u0 + 4, deck + 22, vc - 3, u0 + 10, deck + 24, vc + 3, 0x222428);
  g.box(a0 + 6, deck + 28, vc - 0.3, a0 + 6.6, deck + 36, vc + 0.3, 0xb9c0c7); // mast
  // deck cargo: bays of 40 ft stacks, a hatch-cover rim each
  let h = (seed >>> 0) || 1;
  const rnd = () => ((h = (Math.imul(h, 1664525) + 1013904223) >>> 0) / 4294967296);
  const rows = Math.max(6, Math.floor((B - 3) / 2.5));
  const rw = (B - 3) / rows;
  let top = deck;
  for (let u = a1 + 4; u + 12.4 < ub + 18; u += 13.2) {
    // the bays narrow into the bow
    const narrow = u + 12.4 > ub ? Math.min(rows - 2, Math.ceil(((u + 12.4 - ub) / 36) * rows)) : 0;
    const r0 = Math.floor(narrow / 2), r1 = rows - Math.ceil(narrow / 2);
    g.box(u - 0.2, deck, v0 + 1.3, u + 12.4, deck + 0.6, v1 - 1.3, GREY, 0.85);
    const base = 3 + Math.floor(rnd() * 4);
    for (let r = r0; r < r1; r++) {
      const tiers = Math.max(1, base + Math.floor(rnd() * 3) - 1 - (r === r0 || r === r1 - 1 ? 1 : 0));
      const vv = v0 + 1.5 + r * rw;
      const split = 1 + Math.floor(rnd() * tiers);
      const c1 = LIVERY_HEX[Math.floor(rnd() * LIVERY_HEX.length)], c2 = LIVERY_HEX[Math.floor(rnd() * LIVERY_HEX.length)];
      const y0 = deck + 0.6, ym = y0 + split * BOX.h, y1 = y0 + tiers * BOX.h;
      g.box(u, y0, vv + 0.08, u + 12.2, ym, vv + rw - 0.08, c1, 0.92);
      if (tiers > split) g.box(u, ym, vv + 0.08, u + 12.2, y1, vv + rw - 0.08, c2, 0.92);
      if (y1 > top) top = y1;
    }
  }
  D.top = top;
  D.bay0 = a1 + 4;
  D.bay1 = Math.min(ut - 8, ub + 16);
  return g.build();
}

const LIVERY_HEX = [0xd9503f, 0x2f6fb0, 0x3f8f5a, 0xe2a33b, 0x8a4f9e, 0x1f8a8f, 0xc9c3b8, 0xf08a5d, 0x4d5d73, 0xff7a6b, 0x5cc8d6];
