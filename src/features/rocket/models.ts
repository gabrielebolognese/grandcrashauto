import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { LAYOUT, ROCKET_DIMS } from './gen';

/**
 * S12 · Procedural geometry (vertex colours, position / normal / color only so everything batches together):
 * the three "Aurora" stages, the crawler, a swing arm, a service-tower section, a stacking-hall section, burning
 * debris chunks, and the static complex (pad, launch table, flame trench, crawlerway, viewing stands, masts, water
 * tower) merged into one mesh in the site frame. Original designs only.
 */

const WHITE = 0xf4efe6;
const CREAM = 0xfff4e0;
const CORAL = 0xff7a6b;
const DARK = 0x2b2d33;
const STEEL = 0x8d929c;
const RUST = 0xc4553a;
const CONCRETE = 0xc9c3b6;
const GRAVEL = 0xb9a990;
const AQUA = 0x5cc8d6;
const LILAC = 0xb8a6e8;
const BUTTER = 0xffe39a;
const SOOT = 0x3a3634;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _c = new THREE.Color();

/** Collects transformed, coloured primitives; `build()` merges them (non-indexed: position, normal, color). */
export class Geo {
  private parts: THREE.BufferGeometry[] = [];

  add(g: THREE.BufferGeometry, color: number, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1): this {
    const ng = g.index ? g.toNonIndexed() : g;
    if (ng !== g) g.dispose();
    ng.deleteAttribute('uv');
    _e.set(rx, ry, rz, 'YXZ');
    _q.setFromEuler(_e);
    _m.compose(_p.set(x, y, z), _q, _s.set(sx, sy, sz));
    ng.applyMatrix4(_m);
    const n = ng.getAttribute('position').count;
    const col = new Float32Array(n * 3);
    _c.setHex(color).convertSRGBToLinear();
    for (let i = 0; i < n; i++) {
      col[i * 3] = _c.r;
      col[i * 3 + 1] = _c.g;
      col[i * 3 + 2] = _c.b;
    }
    ng.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.parts.push(ng);
    return this;
  }

  box(x: number, y: number, z: number, hx: number, hy: number, hz: number, color: number, ry = 0, rx = 0, rz = 0): this {
    return this.add(new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2), color, x, y, z, rx, ry, rz);
  }

  /** Vertical cylinder / frustum from y0 to y1. */
  cyl(x: number, y0: number, z: number, y1: number, rBot: number, rTop: number, color: number, seg = 16, open = false): this {
    return this.add(new THREE.CylinderGeometry(rTop, rBot, y1 - y0, seg, 1, open), color, x, (y0 + y1) / 2, z);
  }

  sphere(x: number, y: number, z: number, r: number, color: number, seg = 12): this {
    return this.add(new THREE.SphereGeometry(r, seg, Math.max(6, seg >> 1)), color, x, y, z);
  }

  /** A thin strut between two points (box section `t`). */
  strut(ax: number, ay: number, az: number, bx: number, by: number, bz: number, t: number, color: number): this {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const g = new THREE.BoxGeometry(t, L, t);
    const ng = g.toNonIndexed();
    g.dispose();
    ng.deleteAttribute('uv');
    _q.setFromUnitVectors(_s.set(0, 1, 0), _p.set(dx / L, dy / L, dz / L));
    _m.compose(_p.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), _q, _s.set(1, 1, 1));
    ng.applyMatrix4(_m);
    const n = ng.getAttribute('position').count;
    const col = new Float32Array(n * 3);
    _c.setHex(color).convertSRGBToLinear();
    for (let i = 0; i < n; i++) {
      col[i * 3] = _c.r;
      col[i * 3 + 1] = _c.g;
      col[i * 3 + 2] = _c.b;
    }
    ng.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.parts.push(ng);
    return this;
  }

  build(): THREE.BufferGeometry {
    const g = mergeGeometries(this.parts, false) ?? new THREE.BufferGeometry();
    for (const p of this.parts) p.dispose();
    this.parts.length = 0;
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

// ─────────────────────────────── the rocket ───────────────────────────────
const R = ROCKET_DIMS.r;

/** Stage 1 (origin = its base centre): engine bells under y = 0, skirt, fins, body, coral bands. */
export function stage1Geometry(): THREE.BufferGeometry {
  const g = new Geo();
  const L = ROCKET_DIMS.len[0];
  // five engine bells
  g.cyl(0, -3.6, 0, 0.2, 1.5, 0.7, SOOT, 12, true);
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + Math.PI / 4;
    g.cyl(Math.cos(a) * 2.7, -3.4, Math.sin(a) * 2.7, 0.2, 1.3, 0.6, SOOT, 10, true);
  }
  g.cyl(0, 0, 0, 1.2, R - 0.2, R - 0.2, DARK, 20); // thrust plate
  g.cyl(0, 0, 0, 6, R + 0.9, R, WHITE, 24); // flared skirt
  g.cyl(0, 6, 0, L - 0.4, R, R, WHITE, 24);
  g.cyl(0, 14, 0, 15.6, R + 0.04, R + 0.04, CORAL, 24);
  g.cyl(0, 44, 0, 48, R + 0.04, R + 0.04, CORAL, 24);
  g.cyl(0, 30, 0, 30.8, R + 0.04, R + 0.04, DARK, 24);
  g.cyl(0, L - 0.4, 0, L, R, R, DARK, 24);
  // four fins
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2;
    g.box(Math.cos(a) * (R + 1.6), 4.2, Math.sin(a) * (R + 1.6), 1.7, 4, 0.22, CORAL, -a);
  }
  // cable raceways
  g.box(R + 0.25, L / 2, 0, 0.3, L / 2 - 6, 0.5, CREAM);
  g.box(-R - 0.25, L / 2, 0, 0.3, L / 2 - 6, 0.5, CREAM);
  return g.build();
}

/** Stage 2 (origin = its base): dark interstage, body, a coral band, a dark top ring. */
export function stage2Geometry(): THREE.BufferGeometry {
  const g = new Geo();
  const L = ROCKET_DIMS.len[1];
  g.cyl(0, -1.6, 0, 0.2, 1.2, 0.6, SOOT, 10, true); // vacuum bell
  g.cyl(0, 0, 0, 4.5, R, R, DARK, 24); // interstage
  g.cyl(0, 4.5, 0, L, R, R, WHITE, 24);
  g.cyl(0, 20, 0, 22.5, R + 0.04, R + 0.04, CORAL, 24);
  return g.build();
}

/** Stage 3 + fairing (origin = its base): body, the ogive fairing, the coral nose. */
export function stage3Geometry(): THREE.BufferGeometry {
  const g = new Geo();
  g.cyl(0, 0, 0, 1.2, R, R, DARK, 24);
  g.cyl(0, 1.2, 0, 7, R, R, WHITE, 24);
  g.cyl(0, 7, 0, 10, R, R + 0.2, CREAM, 24);
  g.cyl(0, 10, 0, 15, R + 0.2, 3.4, CREAM, 24);
  g.cyl(0, 15, 0, 18.6, 3.4, 1.2, CREAM, 24);
  g.cyl(0, 18.6, 0, 20, 1.2, 0.05, CORAL, 16);
  g.box(0, 11, R + 0.1, 0.12, 3.5, 0.08, CORAL);
  return g.build();
}

/** The crawler (origin = ground centre): tracked base 32 × 40, the deck at y 6, a pedestal to y 12. */
export function crawlerGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  for (const x of [-12, 12])
    for (const z of [-15, 15]) {
      g.box(x, 1.6, z, 3.6, 1.6, 5.4, DARK);
      g.box(x, 3.6, z, 2.6, 0.5, 4, STEEL);
    }
  g.box(0, 5, 0, 15.5, 1, 19.5, STEEL);
  g.box(0, 6.2, 0, 16, 0.25, 20, CREAM);
  g.box(13, 7.8, 16, 2.5, 1.6, 3, BUTTER); // cab
  g.box(-13, 7.8, -16, 2.5, 1.6, 3, BUTTER);
  g.cyl(0, 6.2, 0, 12, 4.2, 5.6, CONCRETE, 16); // pedestal
  for (const x of [-15, 15]) g.box(x, 6.9, 0, 0.12, 0.6, 19.5, CORAL); // rails
  return g.build();
}

/** A swing arm: a truss box from the pivot (x 0) to x = len, with a white room at the tip. */
export function armGeometry(len: number): THREE.BufferGeometry {
  const g = new Geo();
  g.box(len / 2, 0, 0, len / 2, 0.15, 1.3, STEEL);
  g.box(len / 2, 2.4, 0, len / 2, 0.15, 1.3, STEEL);
  for (const z of [-1.2, 1.2]) {
    for (let k = 0; k <= 4; k++) g.box((len * k) / 4, 1.2, z, 0.12, 1.2, 0.12, RUST);
    for (let k = 0; k < 4; k++) g.strut((len * k) / 4, 0, z, (len * (k + 1)) / 4, 2.4, z, 0.14, RUST);
  }
  g.box(len - 1.2, 1.2, 0, 1.2, 1.4, 1.6, WHITE);
  return g.build();
}

/** One service-tower section (centred): corner posts, rings, X bracing on 4 faces, a platform, red / white paint. */
export function towerSectionGeometry(hw: number, h: number): THREE.BufferGeometry {
  const g = new Geo();
  const y0 = -h / 2, y1 = h / 2;
  for (const x of [-hw, hw])
    for (const z of [-hw, hw]) g.box(x, 0, z, 0.55, h / 2, 0.55, RUST);
  for (const y of [y0 + 0.3, y1 - 0.3]) {
    g.box(0, y, -hw, hw, 0.3, 0.3, RUST).box(0, y, hw, hw, 0.3, 0.3, RUST);
    g.box(-hw, y, 0, 0.3, 0.3, hw, RUST).box(hw, y, 0, 0.3, 0.3, hw, RUST);
  }
  const t = 0.26;
  g.strut(-hw, y0, -hw, hw, y1, -hw, t, WHITE).strut(hw, y0, -hw, -hw, y1, -hw, t, WHITE);
  g.strut(-hw, y0, hw, hw, y1, hw, t, WHITE).strut(hw, y0, hw, -hw, y1, hw, t, WHITE);
  g.strut(-hw, y0, -hw, -hw, y1, hw, t, WHITE).strut(-hw, y0, hw, -hw, y1, -hw, t, WHITE);
  g.strut(hw, y0, -hw, hw, y1, hw, t, WHITE).strut(hw, y0, hw, hw, y1, -hw, t, WHITE);
  g.box(0, 0, 0, hw - 0.4, 0.18, hw - 0.4, STEEL); // platform
  g.box(hw - 1.6, 0, 0, 1.2, h / 2 - 0.6, 1.2, DARK); // lift shaft
  return g.build();
}

/** A stacking-hall section (centred): white walls, an aqua stripe, the tall door on +Z, a roof lip. */
export function hallSectionGeometry(hx: number, h: number, hz: number): THREE.BufferGeometry {
  const g = new Geo();
  g.box(0, 0, 0, hx, h / 2, hz, WHITE);
  g.box(-hx * 0.62, 0, hz + 0.1, 3, h / 2, 0.2, AQUA);
  g.box(0, 0, hz + 0.15, 14, h / 2, 0.25, LILAC); // the door (full height through every section)
  g.box(0, 0, hz + 0.3, 0.3, h / 2, 0.3, CREAM);
  g.box(0, h / 2 - 0.6, 0, hx + 0.6, 0.6, hz + 0.6, CONCRETE);
  for (const x of [-hx + 6, hx - 6]) g.box(x, 0, -hz - 0.15, 1.6, h / 2, 0.2, CORAL);
  return g.build();
}

/** A burning debris chunk (unit, jagged): charred metal with a coral / white panel. */
export function debrisGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(0, 0, 0, 1, 0.35, 0.7, SOOT, 0.3);
  g.box(0.3, 0.25, 0.1, 0.6, 0.15, 0.5, WHITE, -0.4, 0.2);
  g.box(-0.4, -0.2, -0.2, 0.4, 0.2, 0.4, CORAL, 0.8);
  return g.build();
}

// ─────────────────────────────── the static complex ───────────────────────────────
/** Everything that never moves, in the site frame (origin = pad centre on the floor). */
export function complexGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  const L = LAYOUT;
  // pad slab + apron
  g.box(0, 0.15, 0, 75, 0.25, 75, CONCRETE);
  g.box(0, 0.32, 0, 30, 0.08, 30, 0xb5ad9e);
  // launch table: 4 pillar pairs (the crawler drives between them along Z) + the top frame with a hole
  for (const x of [-21, 21])
    for (const z of [-11, 11]) g.box(x, L.tableY / 2, z, 2.2, L.tableY / 2, 2.2, CONCRETE);
  g.box(-17, L.tableY - 0.9, 0, 5.5, 0.9, 13, CONCRETE).box(17, L.tableY - 0.9, 0, 5.5, 0.9, 13, CONCRETE);
  g.box(0, L.tableY - 0.9, -10, 11.5, 0.9, 3, CONCRETE).box(0, L.tableY - 0.9, 10, 11.5, 0.9, 3, CONCRETE);
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + Math.PI / 4;
    g.box(Math.cos(a) * 6.6, L.tableY + 0.6, Math.sin(a) * 6.6, 0.8, 0.6, 0.8, CORAL); // hold-down clamps
  }
  // flame deflector + trench along +X (raised walls, a dark scorched floor)
  const T = L.trench;
  g.box(T.x0 + 6, 3, 0, 6, 3, T.hw - 0.5, 0x9c968b, 0, 0, -0.5);
  g.box((T.x0 + T.x1) / 2, 0.36, 0, (T.x1 - T.x0) / 2, 0.06, T.hw, SOOT);
  for (const s of [-1, 1]) g.box((T.x0 + T.x1) / 2, T.wall / 2, s * (T.hw + 1), (T.x1 - T.x0) / 2, T.wall / 2, 1, CONCRETE);
  // crawlerway: two gravel lanes hall → pad
  const C = L.crawler;
  for (const s of [-1, 1]) g.box(s * C.gap, 0.25, (C.z0 + C.z1) / 2, C.w, 0.2, (C.z1 - C.z0) / 2, GRAVEL);
  // service road pad → stands
  g.box(0, 0.22, (75 + L.stands.z - 30) / 2, 6, 0.12, (L.stands.z - 30 - 75) / 2, 0x6a6a72);
  // tower base
  g.box(L.tower.x, 0.6, L.tower.z, L.tower.hw + 3, 0.6, L.tower.hw + 3, CONCRETE);
  // flood-light / lightning masts
  for (const [x, z] of L.masts) {
    g.cyl(x, 0, z, 92, 1.1, 0.5, STEEL, 8);
    g.box(x, 92, z, 3, 1.6, 0.6, DARK);
    g.box(x, 93.8, z, 0.2, 0.4, 0.2, CORAL);
  }
  // deluge water tower
  g.cyl(70, 0, -120, 34, 2.2, 2.2, STEEL, 10);
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2;
    g.strut(70 + Math.cos(a) * 7, 0, -120 + Math.sin(a) * 7, 70 + Math.cos(a) * 3, 34, -120 + Math.sin(a) * 3, 0.5, STEEL);
  }
  g.sphere(70, 42, -120, 9, WHITE, 16);
  g.cyl(70, 50.5, -120, 52, 0.4, 0.4, CORAL, 8);
  // viewing stands: stepped rows rising away from the pad (+Z), a roof on posts, coral rails
  const S = L.stands;
  for (const sx of S.xs) {
    for (let r = 0; r < S.rows; r++) {
      const z = S.z + r * S.depth + S.depth / 2;
      const y = (r + 1) * S.rise;
      g.box(sx, y / 2, z, S.w / 2, y / 2, S.depth / 2, r % 2 ? CREAM : 0xe9e0cf);
    }
    const zb = S.z + S.rows * S.depth;
    g.box(sx, (S.rows * S.rise + 6) / 2, zb + 0.4, S.w / 2, (S.rows * S.rise + 6) / 2, 0.4, WHITE);
    for (let k = 0; k <= 4; k++) g.cyl(sx - S.w / 2 + (k * S.w) / 4, 0, zb, S.rows * S.rise + 8, 0.35, 0.35, STEEL, 6);
    g.box(sx, S.rows * S.rise + 8.2, S.z + S.rows * S.depth * 0.55, S.w / 2 + 1, 0.25, S.rows * S.depth * 0.6, CORAL, 0, -0.12);
    g.box(sx, 1.1, S.z - 0.6, S.w / 2, 0.5, 0.08, CORAL);
  }
  // a countdown board on two legs in front of the stands, facing them
  g.box(0, 14, S.z - 40, 16, 5, 0.6, DARK).box(-12, 6, S.z - 40, 0.6, 6, 0.6, STEEL).box(12, 6, S.z - 40, 0.6, 6, 0.6, STEEL);
  // hall annexes + a control bunker
  g.box(L.hall.x + 80, 6, L.hall.z + 10, 22, 6, 18, CREAM).box(L.hall.x - 84, 9, L.hall.z - 6, 26, 9, 22, WHITE);
  g.box(150, 2.5, 220, 16, 2.5, 10, CONCRETE).box(150, 5.3, 220, 12, 0.3, 7, CORAL);
  return g.build();
}
