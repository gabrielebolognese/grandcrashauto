import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * Y06 · crane geometry: everything is merged boxes with vertex colours (one draw call per moving part, the shared
 * 'vc.flat' material). Lattices are real chords + zig-zag braces. Units: metres; local frames documented per builder.
 */

export const COL = {
  yellow: 0xffd45c,
  butter: 0xffe39a,
  red: 0xff7a6b,
  dark: 0x34373d,
  steel: 0x5b6068,
  grey: 0x9aa0a8,
  glass: 0x5cc8d6,
  concrete: 0xbdb7ad,
  cream: 0xfff4e0,
  aqua: 0x5cc8d6,
  white: 0xeeeae2,
  fence: 0x8fae9b,
  rust: 0xb0603e,
};

const _q = new THREE.Quaternion();
const _a = new THREE.Vector3();
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

export class Geo {
  private parts: THREE.BufferGeometry[] = [];

  /** An axis-aligned (or rotated) box centred at x, y, z. */
  box(w: number, h: number, d: number, x: number, y: number, z: number, color: number, q?: THREE.Quaternion): this {
    const g = new THREE.BoxGeometry(w, h, d);
    if (q) g.applyQuaternion(q);
    g.translate(x, y, z);
    return this.add(g, color);
  }

  /** A square-section bar from a to b. */
  beam(a: THREE.Vector3, b: THREE.Vector3, t: number, color: number): this {
    _a.subVectors(b, a);
    const len = _a.length();
    if (len < 1e-4) return this;
    _q.setFromUnitVectors(UP, _a.multiplyScalar(1 / len));
    return this.box(t, len, t, (a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2, color, _q);
  }

  /** A cylinder along Y centred at x, y, z (axis 'x' / 'z' lays it down). */
  cyl(r: number, h: number, x: number, y: number, z: number, color: number, seg = 10, axis: 'x' | 'y' | 'z' = 'y'): this {
    const g = new THREE.CylinderGeometry(r, r, h, seg, 1);
    if (axis === 'x') g.rotateZ(Math.PI / 2);
    else if (axis === 'z') g.rotateX(Math.PI / 2);
    g.translate(x, y, z);
    return this.add(g, color);
  }

  /**
   * A square lattice along +Y from y0 to y1, section s0 → s1 (tapering), centred on (cx, cz): 4 chords, zig-zag braces
   * on every face (bay ≈ the section), ties every `tieEvery` bays.
   */
  lattice(y0: number, y1: number, s0: number, s1: number, chord: number, brace: number, color: number, cx = 0, cz = 0, braceColor = color): this {
    const L = y1 - y0;
    const bays = Math.max(1, Math.round(L / Math.max(0.5, (s0 + s1) / 2)));
    const corner = (k: number, y: number, out: THREE.Vector3) => {
      const s = (s0 + (s1 - s0) * ((y - y0) / L)) / 2;
      const sx = k === 0 || k === 3 ? -s : s;
      const sz = k < 2 ? -s : s;
      return out.set(cx + sx, y, cz + sz);
    };
    const p = new THREE.Vector3(), q = new THREE.Vector3();
    for (let k = 0; k < 4; k++) this.beam(corner(k, y0, p), corner(k, y1, q), chord, color);
    for (let i = 0; i < bays; i++) {
      const ya = y0 + (L * i) / bays, yb = y0 + (L * (i + 1)) / bays;
      for (let f = 0; f < 4; f++) {
        const k0 = f, k1 = (f + 1) % 4;
        if (i % 2 === 0) this.beam(corner(k0, ya, p), corner(k1, yb, q), brace, braceColor);
        else this.beam(corner(k1, ya, p), corner(k0, yb, q), brace, braceColor);
      }
      if (i % 3 === 0) for (let f = 0; f < 4; f++) this.beam(corner(f, ya, p), corner((f + 1) % 4, ya, q), brace, braceColor);
    }
    for (let f = 0; f < 4; f++) this.beam(corner(f, y1, p), corner((f + 1) % 4, y1, q), brace, braceColor);
    return this;
  }

  add(g: THREE.BufferGeometry, color: number): this {
    if (g.index) g = g.toNonIndexed();
    g.deleteAttribute('uv');
    const n = g.getAttribute('position').count;
    const c = new Float32Array(n * 3);
    _c.setHex(color);
    for (let i = 0; i < n; i++) {
      c[i * 3] = _c.r;
      c[i * 3 + 1] = _c.g;
      c[i * 3 + 2] = _c.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(c, 3));
    this.parts.push(g);
    return this;
  }

  build(): THREE.BufferGeometry {
    const g = mergeGeometries(this.parts, false) ?? new THREE.BoxGeometry(1, 1, 1);
    for (const p of this.parts) p.dispose();
    this.parts.length = 0;
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

// ─────────────────────────────── crawler crane ───────────────────────────────
/** Base (tracks + carbody), origin on the ground at the slew axis, +Z forward. */
export function crawlerBaseGeo(): THREE.BufferGeometry {
  const g = new Geo();
  for (const s of [-1, 1]) {
    g.box(1.3, 1.25, 8.4, s * 2.7, 0.65, 0, COL.dark);
    g.box(1.1, 0.5, 7.0, s * 2.7, 1.3, 0, COL.steel);
    for (let i = -3; i <= 3; i++) g.cyl(0.42, 1.35, s * 2.7, 0.55, i * 1.12, COL.steel, 8, 'x');
    g.box(1.32, 0.16, 8.0, s * 2.7, 1.32, 0, COL.yellow); // track frame stripe
  }
  g.box(4.2, 0.9, 4.6, 0, 1.4, 0, COL.yellow);
  g.cyl(1.7, 0.4, 0, 2.05, 0, COL.dark, 16);
  return g.build();
}

/** Upper works, origin at the slew pivot (top of the ring), +Z forward. Boom foot at (0, 1.4, 1.8). */
export function crawlerHouseGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(4.6, 0.45, 7.6, 0, 0.22, -0.9, COL.dark); // deck
  g.box(4.2, 2.6, 4.4, -0.2, 1.75, -1.8, COL.yellow); // engine house
  g.box(4.3, 0.25, 4.5, -0.2, 3.1, -1.8, COL.red); // roof trim
  for (let i = 0; i < 5; i++) g.box(0.05, 1.4, 0.3, 1.92, 1.8, -3.4 + i * 0.6, COL.dark); // louvres
  g.box(4.4, 2.4, 1.8, 0, 1.6, -5.1, COL.steel); // counterweight
  g.box(4.45, 0.3, 1.85, 0, 2.95, -5.1, COL.yellow);
  // cab (front left = +X)
  g.box(1.5, 2.2, 2.2, 1.55, 1.55, 2.1, COL.yellow);
  g.box(1.52, 1.1, 1.4, 1.55, 2.0, 2.45, COL.glass);
  g.box(1.3, 1.0, 0.05, 1.55, 2.0, 3.21, COL.glass);
  // gantry (A-frame) behind the boom foot
  const top = v(0, 6.4, -2.6);
  for (const s of [-1, 1]) {
    g.beam(v(s * 1.6, 0.4, 0.4), top, 0.28, COL.yellow);
    g.beam(v(s * 1.6, 0.4, -4.4), top, 0.28, COL.yellow);
  }
  g.box(1.0, 0.6, 0.6, top.x, top.y, top.z, COL.dark);
  // boom foot lugs
  for (const s of [-1, 1]) g.box(0.25, 1.4, 1.2, s * 0.9, 0.9, 1.8, COL.dark);
  return g.build();
}

/** Lattice boom along +Z from the foot (0) to the tip (len); tip sheave at (0, 0, len). */
export function crawlerBoomGeo(len: number): THREE.BufferGeometry {
  const g = new Geo();
  const butt = 3.5;
  g.lattice(0, butt, 0.6, 1.5, 0.2, 0.1, COL.yellow);
  g.lattice(butt, len - 1.2, 1.5, 0.9, 0.17, 0.08, COL.yellow, 0, 0, COL.butter);
  g.box(0.9, 1.2, 0.9, 0, len - 0.6, 0, COL.red); // tip head
  g.cyl(0.55, 0.5, 0, len - 0.2, 0, COL.dark, 12, 'x');
  const geo = g.build();
  geo.rotateX(Math.PI / 2); // +Y → +Z
  geo.computeBoundingSphere();
  return geo;
}

/** Hook block (origin at the cable end, hangs down -Y). */
export function hookGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(0.9, 1.1, 0.55, 0, -0.6, 0, COL.yellow);
  g.box(0.95, 0.18, 0.6, 0, -0.1, 0, COL.red);
  g.cyl(0.12, 0.7, 0, -1.45, 0, COL.dark, 6);
  g.box(0.5, 0.14, 0.14, 0.2, -1.85, 0, COL.dark);
  g.box(0.14, 0.4, 0.14, 0.42, -1.68, 0, COL.dark);
  return g.build();
}

// ─────────────────────────────── tower crane ───────────────────────────────
/** One mast segment (square lattice 2.2 m), centred (D03 hands the segment centre frame). */
export function mastSegGeo(h: number): THREE.BufferGeometry {
  return new Geo().lattice(-h / 2, h / 2, 2.2, 2.2, 0.2, 0.1, COL.yellow).build();
}

/** Slewing top: origin at the top of the mast on the slew axis; jib along +Z, counter-jib along −Z. */
export function towerTopGeo(jib: number, cjib: number): THREE.BufferGeometry {
  const g = new Geo();
  g.box(2.6, 1.0, 2.6, 0, 0.5, 0, COL.dark); // slewing ring / turntable
  g.box(2.0, 2.0, 2.2, 1.9, 1.6, 0.6, COL.yellow); // cab
  g.box(2.02, 1.0, 1.4, 1.9, 1.9, 1.0, COL.glass);
  // tower head
  const apex = v(0, 11, 0);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.beam(v(sx * 1.0, 1.0, sz * 1.0), apex, 0.2, COL.yellow);
  g.box(0.6, 0.6, 0.6, apex.x, apex.y, apex.z, COL.red);
  // jib (triangle-ish lattice: 2 bottom chords + 1 top chord)
  const y0 = 1.2, hgt = 1.8, half = 0.8;
  const z0 = 1.2, z1 = jib;
  const bays = Math.round((z1 - z0) / 2.0);
  g.beam(v(-half, y0, z0), v(-half, y0, z1), 0.16, COL.yellow);
  g.beam(v(half, y0, z0), v(half, y0, z1), 0.16, COL.yellow);
  g.beam(v(0, y0 + hgt, z0), v(0, y0 + hgt * 0.4, z1), 0.16, COL.yellow);
  for (let i = 0; i < bays; i++) {
    const za = z0 + ((z1 - z0) * i) / bays, zb = z0 + ((z1 - z0) * (i + 1)) / bays;
    const ta = y0 + hgt * (1 - 0.6 * ((za - z0) / (z1 - z0))), tb = y0 + hgt * (1 - 0.6 * ((zb - z0) / (z1 - z0)));
    g.beam(v(-half, y0, za), v(0, tb, zb), 0.08, COL.butter);
    g.beam(v(half, y0, za), v(0, tb, zb), 0.08, COL.butter);
    g.beam(v(-half, y0, za), v(half, y0, za), 0.08, COL.butter);
    if (i % 2 === 0) g.beam(v(-half, y0, za), v(half, y0, zb), 0.06, COL.butter);
    void ta;
  }
  g.box(1.8, 0.8, 0.8, 0, y0 + 0.4, z1, COL.red); // jib end
  // counter-jib + counterweight
  g.box(1.8, 0.35, cjib, 0, y0, -cjib / 2, COL.yellow);
  g.box(1.9, 0.12, cjib - 2, 0, y0 + 0.24, -cjib / 2 - 0.5, COL.steel); // walkway
  for (let i = 0; i < 4; i++) g.box(2.4, 2.6, 0.7, 0, y0 - 1.3, -cjib + 0.6 + i * 0.75, COL.concrete);
  g.box(1.6, 1.2, 2.2, 0, y0 + 0.8, -cjib + 5, COL.dark); // winch
  // pendants (tie bars) apex → jib and counter-jib
  g.beam(apex, v(0, y0 + hgt * 0.7, jib * 0.55), 0.07, COL.dark);
  g.beam(apex, v(0, y0 + hgt * 0.4, jib - 1), 0.07, COL.dark);
  g.beam(apex, v(0, y0 + 0.2, -cjib + 1), 0.07, COL.dark);
  return g.build();
}

/** Trolley (runs under the jib), origin at the cable sheave. */
export function trolleyGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(1.9, 0.5, 1.6, 0, 0.35, 0, COL.dark);
  g.box(1.95, 0.12, 1.65, 0, 0.62, 0, COL.red);
  g.cyl(0.3, 0.3, 0, 0.05, 0, COL.steel, 8, 'x');
  return g.build();
}

/** A 2 × 1.6 × 1.6 m concrete block with lifting eyes (origin at its centre). */
export function blockGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(2.4, 1.6, 1.6, 0, 0, 0, COL.concrete);
  g.box(2.42, 0.12, 1.62, 0, 0.4, 0, COL.red);
  for (const s of [-1, 1]) g.box(0.12, 0.3, 0.12, s * 0.8, 0.95, 0, COL.dark);
  return g.build();
}

/** A bundle of 6 I-beams strapped together, 8 m long along Z (origin at its centre). */
export function bundleGeo(): THREE.BufferGeometry {
  const g = new Geo();
  for (let r = 0; r < 2; r++) for (let c = 0; c < 3; c++) {
    const x = (c - 1) * 0.42, y = (r - 0.5) * 0.42;
    g.box(0.36, 0.05, 8, x, y + 0.17, 0, COL.rust);
    g.box(0.36, 0.05, 8, x, y - 0.17, 0, COL.rust);
    g.box(0.05, 0.34, 8, x, y, 0, COL.rust);
  }
  for (const z of [-2.8, 2.8]) g.box(1.4, 0.95, 0.12, 0, 0, z, COL.red);
  return g.build();
}

// ─────────────────────────────── site ───────────────────────────────
/** An I-beam column of height h (centred), section ~0.4 m. */
export function columnGeo(h: number): THREE.BufferGeometry {
  const g = new Geo();
  g.box(0.42, h, 0.06, 0, 0, 0.18, COL.rust);
  g.box(0.42, h, 0.06, 0, 0, -0.18, COL.rust);
  g.box(0.06, h, 0.36, 0, 0, 0, COL.rust);
  g.box(0.6, 0.06, 0.6, 0, -h / 2 + 0.03, 0, COL.dark);
  return g.build();
}

/** One floor frame W × D (centred, depth 0.5): perimeter + cross beams + a corner deck plate. */
export function frameGeo(W: number, D: number, nx: number, nz: number): THREE.BufferGeometry {
  const g = new Geo();
  const t = 0.42;
  for (let i = 0; i <= nz; i++) {
    const z = -D / 2 + (D * i) / nz;
    g.box(W + t, 0.48, 0.24, 0, 0, z, COL.rust);
  }
  for (let i = 0; i <= nx; i++) {
    const x = -W / 2 + (W * i) / nx;
    g.box(0.24, 0.48, D + t, x, 0, 0, COL.rust);
  }
  // joists
  for (let i = 1; i < nx * 3; i++) {
    if (i % 3 === 0) continue;
    const x = -W / 2 + (W * i) / (nx * 3);
    g.box(0.12, 0.3, D, x, -0.05, 0, COL.steel);
  }
  // a deck plate on one bay (half-built)
  g.box(W / nx - 0.3, 0.08, D / nz - 0.3, -W / 2 + W / nx / 2, 0.28, -D / 2 + D / nz / 2, COL.grey);
  return g.build();
}

/** Fence round a W × D lot (centred, local frame), gate gap on the +Z side; posts, rails, mesh tarp, warning boards. */
export function fenceGeo(W: number, D: number): THREE.BufferGeometry {
  const g = new Geo();
  const hgt = 2.2;
  const side = (ax: number, az: number, bx: number, bz: number) => {
    const len = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2);
    const n = Math.max(1, Math.round(len / 3.2));
    const yaw = Math.atan2(bx - ax, bz - az);
    _q.setFromAxisAngle(UP, yaw);
    for (let i = 0; i <= n; i++) {
      const x = ax + ((bx - ax) * i) / n, z = az + ((bz - az) * i) / n;
      g.box(0.08, hgt, 0.08, x, hgt / 2, z, COL.grey);
      g.box(0.5, 0.25, 0.7, x, 0.12, z, COL.concrete);
    }
    const mx = (ax + bx) / 2, mz = (az + bz) / 2;
    g.box(0.04, hgt - 0.3, len, mx, hgt / 2 + 0.05, mz, COL.fence, _q.clone());
    g.box(0.06, 0.06, len, mx, hgt, mz, COL.grey, _q.clone());
    // a warning board every ~12 m
    const nb = Math.floor(len / 12);
    for (let i = 0; i < nb; i++) {
      const u = (i + 0.5) / nb;
      g.box(0.08, 0.6, 1.4, ax + (bx - ax) * u, 1.5, az + (bz - az) * u, COL.yellow, _q.clone());
    }
  };
  const w = W / 2, d = D / 2, gate = 5;
  side(-w, -d, w, -d);
  side(-w, -d, -w, d);
  side(w, -d, w, d);
  side(-w, d, -gate, d);
  side(gate, d, w, d);
  return g.build();
}

/** A two-storey stack of site cabins 6 × 2.5 m with windows and a stair (origin: ground centre). */
export function cabinGeo(): THREE.BufferGeometry {
  const g = new Geo();
  for (let k = 0; k < 2; k++) {
    const y = k * 2.7;
    g.box(6, 2.6, 2.5, 0, y + 1.3, 0, k ? COL.aqua : COL.white);
    g.box(6.05, 0.15, 2.55, 0, y + 2.55, 0, COL.dark);
    for (let i = 0; i < 2; i++) g.box(1.2, 0.9, 0.05, -1.5 + i * 3, y + 1.5, 1.27, COL.glass);
    g.box(0.9, 2.0, 0.05, 2.2, y + 1.0, 1.27, COL.steel);
  }
  // stair
  for (let i = 0; i < 9; i++) g.box(0.9, 0.08, 0.28, 3.5, 0.3 * i + 0.2, 1.0 - i * 0.26, COL.grey);
  g.box(1.2, 0.08, 1.2, 3.5, 2.7, -1.4, COL.grey);
  return g.build();
}

/** Tower crane footing: a concrete pad with a fixing-angle base and ballast blocks (origin: ground centre). */
export function footingGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(7, 1.0, 7, 0, 0.5, 0, COL.concrete);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.box(2.2, 1.2, 2.2, sx * 2.3, 1.6, sz * 2.3, COL.concrete);
  g.box(2.8, 0.5, 2.8, 0, 1.25, 0, COL.red);
  return g.build();
}

/** A 6 m steel pipe along X (origin: centre). */
export function pipeGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.cyl(0.35, 6, 0, 0, 0, COL.steel, 10, 'x');
  for (const x of [-2.9, 2.9]) g.cyl(0.37, 0.18, x, 0, 0, COL.rust, 10, 'x');
  return g.build();
}

/** A 7 m I-beam along X (origin: centre). */
export function ibeamGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(7, 0.05, 0.4, 0, 0.22, 0, COL.rust);
  g.box(7, 0.05, 0.4, 0, -0.22, 0, COL.rust);
  g.box(7, 0.42, 0.06, 0, 0, 0, COL.rust);
  return g.build();
}
