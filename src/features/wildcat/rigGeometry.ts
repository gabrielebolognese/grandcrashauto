import * as THREE from 'three';

/**
 * T7-N08 · procedural geometry of the oil platform: a tiny flat-shaded vertex-colour builder (boxes, beams between
 * two points, vertical cylinders) and the lattice / deck / derrick / crane / wellhead builders. Rig frame: X along
 * the platform (modules C · B · A from −X to +X), Z across, Y up from the still water level. Every builder returns ONE
 * non-indexed BufferGeometry (position, normal, color) for a merged mesh on `libMaterial('vc.flat')`.
 */

export const COL = {
  steel: 0x8a9096,
  dark: 0x4b5057,
  black: 0x24272c,
  yellow: 0xe9b42a,
  rust: 0xa8402a,
  red: 0xc8322b,
  white: 0xf0efe9,
  cream: 0xe6e1d3,
  orange: 0xf08a24,
  green: 0x4f6b52,
  pad: 0x2f5a3a,
  window: 0x2a3644,
  blue: 0x3d5a9e,
} as const;

const _c = new THREE.Color();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _u = new THREE.Vector3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();

export class GeoBuilder {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];
  private r = 1;
  private g = 1;
  private bl = 1;

  color(hex: number): this {
    _c.setHex(hex);
    this.r = _c.r;
    this.g = _c.g;
    this.bl = _c.b;
    return this;
  }

  private tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number): void {
    _u.set(bx - ax, by - ay, bz - az);
    _v.set(cx - ax, cy - ay, cz - az);
    _n.crossVectors(_u, _v).normalize();
    this.pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    for (let i = 0; i < 3; i++) {
      this.nor.push(_n.x, _n.y, _n.z);
      this.col.push(this.r, this.g, this.bl);
    }
  }

  quad(p0: THREE.Vector3, p1: THREE.Vector3, p2: THREE.Vector3, p3: THREE.Vector3): void {
    this.tri(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z, p2.x, p2.y, p2.z);
    this.tri(p0.x, p0.y, p0.z, p2.x, p2.y, p2.z, p3.x, p3.y, p3.z);
  }

  /** axis-aligned box (centre, half extents) */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, hex?: number): this {
    if (hex !== undefined) this.color(hex);
    const x0 = cx - hx, x1 = cx + hx, y0 = cy - hy, y1 = cy + hy, z0 = cz - hz, z1 = cz + hz;
    const f = (a: number[], b: number[], c: number[], d: number[]) => {
      this.tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      this.tri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2]);
    };
    f([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]); // top
    f([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]); // bottom
    f([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]); // +z
    f([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]); // -z
    f([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]); // +x
    f([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]); // -x
    return this;
  }

  /** prism beam of `sides` sides and radius r from a to b (open ends) */
  beam(ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number, sides = 4, hex?: number, caps = false): this {
    if (hex !== undefined) this.color(hex);
    _a.set(ax, ay, az);
    _b.set(bx, by, bz);
    _d.subVectors(_b, _a);
    const L = _d.length();
    if (L < 1e-4) return this;
    _d.divideScalar(L);
    // a perpendicular basis
    if (Math.abs(_d.y) < 0.9) _u.set(0, 1, 0);
    else _u.set(1, 0, 0);
    const e1 = new THREE.Vector3().crossVectors(_d, _u).normalize();
    const e2 = new THREE.Vector3().crossVectors(_d, e1).normalize();
    const ring = (o: THREE.Vector3, i: number, out: THREE.Vector3) => {
      const t = (i / sides) * Math.PI * 2 + Math.PI / sides;
      return out.copy(o).addScaledVector(e1, Math.cos(t) * r).addScaledVector(e2, Math.sin(t) * r);
    };
    const p0 = new THREE.Vector3(), p1 = new THREE.Vector3(), p2 = new THREE.Vector3(), p3 = new THREE.Vector3();
    for (let i = 0; i < sides; i++) {
      ring(_a, i, p0);
      ring(_a, i + 1, p1);
      ring(_b, i + 1, p2);
      ring(_b, i, p3);
      this.quad(p0, p1, p2, p3);
    }
    if (caps) {
      const pa = new THREE.Vector3(), pb = new THREE.Vector3();
      for (let i = 1; i < sides - 1; i++) {
        ring(_b, 0, p0);
        ring(_b, i, pa);
        ring(_b, i + 1, pb);
        this.tri(p0.x, p0.y, p0.z, pa.x, pa.y, pa.z, pb.x, pb.y, pb.z);
        ring(_a, 0, p0);
        ring(_a, i + 1, pa);
        ring(_a, i, pb);
        this.tri(p0.x, p0.y, p0.z, pa.x, pa.y, pa.z, pb.x, pb.y, pb.z);
      }
    }
    return this;
  }

  /** vertical cylinder with caps */
  cyl(cx: number, y0: number, cz: number, y1: number, r: number, sides = 8, hex?: number): this {
    return this.beam(cx, y0, cz, cx, y1, cz, r, sides, hex, true);
  }

  /** a square lattice tower from y0 to y1, half widths w0 (bottom) → w1 (top), bays of `bay` m */
  lattice(cx: number, cz: number, y0: number, y1: number, w0: number, w1: number, bay: number, chordR: number, braceR: number, hex: number, braceHex = hex, sides = 6): this {
    const H = y1 - y0;
    const nb = Math.max(1, Math.round(H / bay));
    const W = (y: number) => w0 + (w1 - w0) * ((y - y0) / H);
    const C: [number, number][] = [[1, 1], [-1, 1], [-1, -1], [1, -1]];
    this.color(hex);
    for (const [sx, sz] of C) this.beam(cx + sx * w0, y0, cz + sz * w0, cx + sx * w1, y1, cz + sz * w1, chordR, sides);
    this.color(braceHex);
    for (let i = 0; i < nb; i++) {
      const ya = y0 + (H * i) / nb;
      const yb = y0 + (H * (i + 1)) / nb;
      const wa = W(ya);
      const wb = W(yb);
      for (let k = 0; k < 4; k++) {
        const [ax, az] = C[k];
        const [bx, bz] = C[(k + 1) % 4];
        // X brace on this face + the horizontal at the bottom of the bay
        this.beam(cx + ax * wa, ya, cz + az * wa, cx + bx * wb, yb, cz + bz * wb, braceR, 4);
        if (i % 2 === 0 || nb < 6) this.beam(cx + bx * wa, ya, cz + bz * wa, cx + ax * wb, yb, cz + az * wb, braceR, 4);
        this.beam(cx + ax * wb, yb, cz + az * wb, cx + bx * wb, yb, cz + bz * wb, braceR, 4);
      }
    }
    return this;
  }

  /** a flat horizontal lattice girder from a to b (two chords + diagonals), depth d */
  girder(ax: number, ay: number, az: number, bx: number, by: number, bz: number, d: number, w: number, r: number, hex: number): this {
    const dx = bx - ax, dz = bz - az;
    const L = Math.sqrt(dx * dx + dz * dz);
    const nx = (-dz / L) * w, nz = (dx / L) * w;
    const n = Math.max(2, Math.round(Math.sqrt(dx * dx + (by - ay) * (by - ay) + dz * dz) / (d * 1.2)));
    this.color(hex);
    for (const s of [1, -1]) {
      this.beam(ax + nx * s, ay, az + nz * s, bx + nx * s, by, bz + nz * s, r, 4);
      this.beam(ax + nx * s, ay + d, az + nz * s, bx + nx * s, by + d, bz + nz * s, r, 4);
      for (let i = 0; i < n; i++) {
        const t0 = i / n, t1 = (i + 1) / n;
        const x0 = ax + (bx - ax) * t0 + nx * s, y0 = ay + (by - ay) * t0, z0 = az + (bz - az) * t0 + nz * s;
        const x1 = ax + (bx - ax) * t1 + nx * s, y1 = ay + (by - ay) * t1, z1 = az + (bz - az) * t1 + nz * s;
        if (i % 2 === 0) this.beam(x0, y0, z0, x1, y1 + d, z1, r * 0.7, 4);
        else this.beam(x0, y0 + d, z0, x1, y1, z1, r * 0.7, 4);
      }
    }
    return this;
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

// ─────────────────────────────── the platform ───────────────────────────────

export interface RigDims {
  depth: number;
  deckY: number;
  span: number;
  hinge: number;
  derrickH: number;
  flareLen: number;
}

/** levels of the main deck (y of each plate top) */
export const levels = (D: RigDims): [number, number, number] => [D.deckY, D.deckY + 9, D.deckY + 18];
/** module x ranges: C (drilling), B (process), A (quarters + helipad) */
export const MODX: [number, number][] = [[-44, -14], [-14, 14], [14, 44]];
export const DECK_HZ = 34;

/** N08-b · the 6 lifeboat capsules hanging on module A's sides (rig frame centres; boat length along X, 6 m) */
export function lifeboatStations(D: RigDims): { x: number; y: number; z: number }[] {
  const L = levels(D);
  const x0 = MODX[2][0];
  const out: { x: number; y: number; z: number }[] = [];
  for (const s of [1, -1]) for (let k = 0; k < 3; k++) out.push({ x: x0 + 9 + k * 8, y: L[1] + 3, z: s * (DECK_HZ + 1.5) });
  return out;
}

/** leg segment (lower = seabed → hinge, upper = hinge → under the cellar deck), origin at its bottom centre */
export function legGeometry(height: number, w0: number, w1: number): THREE.BufferGeometry {
  const g = new GeoBuilder();
  g.lattice(0, 0, 0, height, w0, w1, 14, 0.9, 0.35, COL.yellow, COL.steel, 6);
  return g.build();
}

/** one deck module i (0 = C drilling, 1 = B process, 2 = A quarters) */
export function moduleGeometry(D: RigDims, i: number): THREE.BufferGeometry {
  const g = new GeoBuilder();
  const [x0, x1] = MODX[i];
  const cx = (x0 + x1) / 2;
  const hx = (x1 - x0) / 2;
  const L = levels(D);
  const hz = DECK_HZ;
  // plates + under-deck girders + columns between levels
  for (let k = 0; k < 3; k++) {
    const y = L[k];
    g.box(cx, y - 0.6, 0, hx, 0.6, hz - k * 2, k === 2 ? COL.dark : COL.steel);
    g.box(cx, y - 2.2, -hz + k * 2 + 0.5, hx, 1, 0.5, COL.rust);
    g.box(cx, y - 2.2, hz - k * 2 - 0.5, hx, 1, 0.5, COL.rust);
    // yellow handrails
    g.box(cx, y + 0.55, hz - k * 2, hx, 0.06, 0.06, COL.yellow);
    g.box(cx, y + 0.55, -hz + k * 2, hx, 0.06, 0.06, COL.yellow);
    if (k < 2) for (const sx of [x0 + 1, cx, x1 - 1]) for (const sz of [-hz + 2 + k * 2, hz - 2 - k * 2]) g.box(sx, y + 4.5, sz, 0.5, 4.5, 0.5, COL.dark);
  }
  if (i === 0) {
    // wellbay enclosure (open lattice walls) on the cellar deck + christmas trees
    g.box(cx, L[0] + 4, 0, 10, 4, 10, COL.black);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      g.cyl(cx + a * 5, L[0], b * 5, L[0] + 6, 0.7, 6, COL.red);
      g.box(cx + a * 5, L[0] + 5, b * 5, 1.1, 0.4, 1.1, COL.yellow);
    }
    // drill floor + mud tanks + pipe rack
    g.box(cx, L[2] + 2, 0, 9, 2, 9, COL.rust);
    g.box(cx - 8, L[1] + 3, -20, 6, 3, 8, COL.green);
    g.box(cx + 6, L[1] + 2, 22, 7, 2, 6, COL.blue);
    for (let z = -26; z <= 26; z += 4) g.beam(x0 + 2, L[2] + 3.5, z, x1 - 2, L[2] + 3.5, z, 0.35, 5, z % 8 === 0 ? COL.steel : COL.rust);
  } else if (i === 1) {
    // process trains: horizontal separators, vertical scrubbers, pipe spaghetti on every level
    for (let k = 0; k < 3; k++) {
      const y = L[k];
      for (let z = -24; z <= 24; z += 12) {
        g.beam(x0 + 3, y + 2.8, z, x1 - 3, y + 2.8, z, 2.2, 8, k === 1 ? COL.white : COL.cream, true);
        g.box(x0 + 5, y + 1.2, z, 0.6, 1.2, 1.5, COL.dark);
        g.box(x1 - 5, y + 1.2, z, 0.6, 1.2, 1.5, COL.dark);
      }
      for (let z = -30; z <= 30; z += 2.5) g.beam(x0, y + 6.8, z, x1, y + 6.8, z, 0.28, 4, ((z * 4) | 0) % 3 === 0 ? COL.yellow : ((z * 4) | 0) % 3 === 1 ? COL.green : COL.steel);
    }
    for (const [x, z] of [[-8, -18], [-8, 18], [6, -26], [8, 0]] as const) g.cyl(x, L[2], z, L[2] + 16, 1.6, 8, COL.white);
    // crane pedestal (the crane itself is its own mesh)
    g.cyl(6, L[2], 26, L[2] + 8, 2, 8, COL.yellow);
    // bridges to the wellhead platforms (they tear off with this module)
    g.girder(0, L[0] - 1, DECK_HZ, 0, L[0] - 1, 97, 3.2, 1.6, 0.3, COL.steel);
    g.girder(0, L[0] - 1, -DECK_HZ, 0, L[0] - 1, -97, 3.2, 1.6, 0.3, COL.steel);
    for (const s of [1, -1]) g.box(0, L[0] - 1.1, s * (DECK_HZ + 97) / 2, 1.6, 0.1, (97 - DECK_HZ) / 2, COL.dark);
  } else {
    // living quarters: 4 storeys of white cabins with window bands, lifeboats on the side
    const qx = cx + 2;
    const qh = 13;
    g.box(qx, L[2] + qh / 2, 0, hx - 3, qh / 2, 22, COL.white);
    for (let s = 0; s < 4; s++) {
      const y = L[2] + 1.6 + s * 3.2;
      g.box(qx, y, 22.05, hx - 4, 0.6, 0.05, COL.window);
      g.box(qx, y, -22.05, hx - 4, 0.6, 0.05, COL.window);
      g.box(qx + hx - 2.95, y, 0, 0.05, 0.6, 20, COL.window);
    }
    // helideck on stilts over the outer edge (yellow-edged octagon on a green pad)
    const hy = L[2] + qh + 3;
    const hcx = x1 + 2;
    for (const [sx, sz] of [[-10, -10], [-10, 10], [8, -10], [8, 10]] as const) g.beam(hcx + sx, L[2] + qh, sz, hcx + sx * 0.7, hy - 0.4, sz * 0.7, 0.5, 4, COL.steel);
    const R = 13;
    g.color(COL.pad);
    for (let k = 0; k < 8; k++) {
      const a0 = (k / 8) * Math.PI * 2 + Math.PI / 8;
      const a1 = ((k + 1) / 8) * Math.PI * 2 + Math.PI / 8;
      _a.set(hcx, hy, 0);
      _b.set(hcx + Math.cos(a1) * R, hy, Math.sin(a1) * R);
      _d.set(hcx + Math.cos(a0) * R, hy, Math.sin(a0) * R);
      g.quad(_a, _b, _d, _a);
    }
    g.box(hcx, hy - 0.4, 0, R * 0.92, 0.38, R * 0.38, COL.dark);
    g.box(hcx, hy - 0.4, 0, R * 0.38, 0.38, R * 0.92, COL.dark);
    // the H
    g.box(hcx - 3, hy + 0.03, 0, 0.6, 0.03, 4, COL.white).box(hcx + 3, hy + 0.03, 0, 0.6, 0.03, 4, COL.white).box(hcx, hy + 0.03, 0, 3, 0.03, 0.5, COL.white);
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      g.box(hcx + Math.cos(a) * (R - 1.2), hy + 0.03, Math.sin(a) * (R - 1.2), 0.9, 0.03, 0.9, COL.yellow);
    }
    // lifeboat davits along both sides (the boats themselves are Evac's instanced capsules: they really launch)
    for (const st of lifeboatStations(D)) {
      for (const e of [-2.6, 2.6]) {
        g.beam(st.x + e, L[1], st.z - Math.sign(st.z) * 1.5, st.x + e, st.y + 2.6, st.z - Math.sign(st.z) * 0.4, 0.14, 4, COL.white);
        g.beam(st.x + e, st.y + 2.6, st.z - Math.sign(st.z) * 0.4, st.x + e, st.y + 2.2, st.z, 0.12, 4, COL.white);
      }
    }
    // comms mast
    g.cyl(qx - 8, L[2] + qh, -16, L[2] + qh + 18, 0.4, 5, COL.white);
  }
  return g.build();
}

/** the flare boom (on module C, pointing −X, tilted up): returns its tip in the rig frame */
export function flareBoom(g: GeoBuilder, D: RigDims, tip: THREE.Vector3): void {
  const L = levels(D);
  const ax = MODX[0][0];
  const ay = L[1];
  const ang = (28 * Math.PI) / 180;
  const bx = ax - Math.cos(ang) * D.flareLen;
  const by = ay + Math.sin(ang) * D.flareLen;
  g.girder(ax, ay, 0, bx, by, 0, 2.4, 1.4, 0.32, COL.steel);
  g.cyl(bx, by, 0, by + 4, 0.9, 6, COL.dark);
  tip.set(bx, by + 4, 0);
}

/** derrick: tapering lattice tower on the drill floor of module C, with its crown block (origin = drill floor centre) */
export function derrickGeometry(D: RigDims): THREE.BufferGeometry {
  const g = new GeoBuilder();
  g.lattice(0, 0, 0, D.derrickH, 6, 2, 7, 0.55, 0.25, COL.white, COL.red, 4);
  g.box(0, D.derrickH + 1.5, 0, 2.6, 1.5, 2.6, COL.red);
  g.box(-4, 8, 0, 1.2, 8, 3.5, COL.dark); // drawworks / doghouse
  return g.build();
}

/** crane: cab + lattice boom (origin = slewing ring on the pedestal top) */
export function craneGeometry(): THREE.BufferGeometry {
  const g = new GeoBuilder();
  g.box(0, 2, 0, 3, 2, 2.5, COL.yellow);
  g.box(2.4, 3, 0, 0.6, 1, 2, COL.window);
  const ang = (38 * Math.PI) / 180;
  const L = 42;
  const bx = Math.cos(ang) * L;
  const by = 3 + Math.sin(ang) * L;
  for (const s of [1, -1]) {
    g.beam(1, 3, s * 1.3, bx, by, s * 0.4, 0.28, 4, COL.yellow);
    g.beam(1, 3, s * 1.3, bx, by, -s * 0.4, 0.18, 4, COL.yellow);
  }
  g.beam(-1, 5, 0, bx, by, 0, 0.08, 3, COL.dark);
  g.beam(bx, by, 0, bx, by - 18, 0, 0.06, 3, COL.dark);
  g.box(bx, by - 18.6, 0, 0.6, 0.6, 0.6, COL.red);
  return g.build();
}

/** a wellhead platform deck (centre at origin, deck top at y = deckY) */
export function wellheadGeometry(D: RigDims, out: GeoBuilder, cz: number): void {
  const y = D.deckY;
  out.box(0, y - 0.6, cz, 14, 0.6, 14, COL.steel);
  out.box(0, y + 0.55, cz + 14, 14, 0.06, 0.06, COL.yellow).box(0, y + 0.55, cz - 14, 14, 0.06, 0.06, COL.yellow);
  for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
    out.cyl(a * 4, y, cz + b * 4, y + 5, 0.6, 6, COL.red);
    out.box(a * 4, y + 4.3, cz + b * 4, 1, 0.35, 1, COL.yellow);
  }
  out.box(-8, y + 3, cz - 8, 4, 3, 4, COL.white);
  out.cyl(9, y, cz + 9, y + 12, 0.5, 5, COL.yellow);
  out.box(0, y - 3, cz, 14, 2, 1, COL.rust);
}
