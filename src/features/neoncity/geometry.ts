import * as THREE from 'three';
import { K_NEEDLE, K_RING, K_SLAB, K_TWIST, K_ZIG } from './gen';
import { KIND_FAR, RING_Y } from './materials';

/**
 * B27 · Unit tower geometries (footprint x, z ∈ [−0.5, 0.5], base y = 0, top y = 1; the instance matrix scales them
 * to w × h × d). Every face carries the coordinates the tower shader turns into neon edges and windows:
 *  - `aFace` (u 0..1 across the face, v 0..1 up its section, unit face width, unit section height)
 *  - `aSec`  (section base y in unit space, flag: 0 facade · 1 roof / ledge · 2 glow band · 3 spire)
 *  - `aTw` is per INSTANCE (seed, param, pattern, spare): added by the mesh owner.
 * Triangle budgets (spec): needle ≈ 260, slab ≈ 60, ziggurat ≈ 60, twisted ≈ 260 (16 segments), ring ≈ 300.
 */

class Builder {
  pos: number[] = [];
  nor: number[] = [];
  face: number[] = [];
  sec: number[] = [];
  idx: number[] = [];

  private v(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, vv: number, fw: number, sh: number, sb: number, flag: number): number {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.face.push(u, vv, fw, sh);
    this.sec.push(sb, flag);
    return this.pos.length / 3 - 1;
  }

  /**
   * A vertical quad from (x0, z0) → (x1, z1) at the bottom (y0) to (x2, z2) → (x3, z3) at the top (y1). Outward normal
   * from the bottom edge (flat shading). v runs 0..1 over [y0, y1] unless (vb, vt) are given (sections split in rings).
   */
  wall(x0: number, z0: number, x1: number, z1: number, x2: number, z2: number, x3: number, z3: number, y0: number, y1: number, secBase: number, secH: number, flag: number, vb = 0, vt = 1): void {
    const ex = x1 - x0;
    const ez = z1 - z0;
    const len = Math.sqrt(ex * ex + ez * ez) || 1;
    // outward normal: (−ez, ex) (box walls go +z face → +x face → −z face → −x face; prisms by increasing angle)
    let nx = -ez / len;
    let nz = ex / len;
    // a tilt from the taper (top edge pulled in): lean the normal up a little
    const tx = (x2 + x3) * 0.5 - (x0 + x1) * 0.5;
    const tz = (z2 + z3) * 0.5 - (z0 + z1) * 0.5;
    const inward = -(tx * nx + tz * nz);
    const ny = inward / Math.max(1e-6, y1 - y0);
    const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
    nx /= nl;
    nz /= nl;
    const nyn = ny / nl;
    const wTop = Math.sqrt((x3 - x2) ** 2 + (z3 - z2) ** 2);
    const a = this.v(x0, y0, z0, nx, nyn, nz, 0, vb, len, secH, secBase, flag);
    const b = this.v(x1, y0, z1, nx, nyn, nz, 1, vb, len, secH, secBase, flag);
    const c = this.v(x3, y1, z3, nx, nyn, nz, 1, vt, wTop, secH, secBase, flag);
    const d = this.v(x2, y1, z2, nx, nyn, nz, 0, vt, wTop, secH, secBase, flag);
    this.idx.push(a, b, c, a, c, d);
  }

  /** Horizontal top quad (roof) of the rectangle [x0, x1] × [z0, z1] at y (u along x, v along z). */
  roof(x0: number, x1: number, z0: number, z1: number, y: number, secBase: number): void {
    const w = x1 - x0;
    const d = z1 - z0;
    const a = this.v(x0, y, z0, 0, 1, 0, 0, 0, w, d, secBase, 1);
    const b = this.v(x0, y, z1, 0, 1, 0, 0, 1, w, d, secBase, 1);
    const c = this.v(x1, y, z1, 0, 1, 0, 1, 1, w, d, secBase, 1);
    const e = this.v(x1, y, z0, 0, 1, 0, 1, 0, w, d, secBase, 1);
    this.idx.push(a, b, c, a, c, e);
  }

  /** A box section [−w/2, w/2] × [−d/2, d/2] from y0 to y1 (4 walls + roof). */
  box(w: number, d: number, y0: number, y1: number, flag = 0, cx = 0, cz = 0, roof = true): void {
    const x0 = cx - w / 2;
    const x1 = cx + w / 2;
    const z0 = cz - d / 2;
    const z1 = cz + d / 2;
    const h = y1 - y0;
    // counter-clockwise from above (x right, z down the screen): (x0,z1) → (x1,z1) → (x1,z0) → (x0,z0)
    this.wall(x0, z1, x1, z1, x0, z1, x1, z1, y0, y1, y0, h, flag);
    this.wall(x1, z1, x1, z0, x1, z1, x1, z0, y0, y1, y0, h, flag);
    this.wall(x1, z0, x0, z0, x1, z0, x0, z0, y0, y1, y0, h, flag);
    this.wall(x0, z0, x0, z1, x0, z0, x0, z1, y0, y1, y0, h, flag);
    if (roof) this.roof(x0, x1, z0, z1, y1, y0);
  }

  /** An n-gon prism tapering from radius r0 (y0) to r1 (y1), rotated by a0. */
  prism(n: number, r0: number, r1: number, y0: number, y1: number, flag = 0, a0 = 0, rings = 1): void {
    const h = y1 - y0;
    for (let k = 0; k < n; k++) {
      // walls wind like the box walls (outward normal = (−ez, ex)): increasing angle in (sin, cos) = (x, z)
      const aa = a0 + (k / n) * Math.PI * 2;
      const ab = a0 + ((k + 1) / n) * Math.PI * 2;
      for (let q = 0; q < rings; q++) {
        const t0 = q / rings;
        const t1 = (q + 1) / rings;
        const ra = r0 + (r1 - r0) * t0;
        const rb = r0 + (r1 - r0) * t1;
        this.wall(
          Math.sin(aa) * ra, Math.cos(aa) * ra, Math.sin(ab) * ra, Math.cos(ab) * ra,
          Math.sin(aa) * rb, Math.cos(aa) * rb, Math.sin(ab) * rb, Math.cos(ab) * rb,
          y0 + h * t0, y0 + h * t1, y0, h, flag, t0, t1,
        );
      }
    }
  }

  /** Annulus ledge at y between radius rOut and rIn (n-gon): u = 0 at the outer rim, 1 at the inner wall. */
  ledge(n: number, rOut: number, rIn: number, y: number, a0 = 0): void {
    for (let k = 0; k < n; k++) {
      const aa = a0 + (k / n) * Math.PI * 2;
      const ab = a0 + ((k + 1) / n) * Math.PI * 2;
      const w = rOut - rIn;
      const a = this.v(Math.sin(aa) * rOut, y, Math.cos(aa) * rOut, 0, 1, 0, 0, 0.5, w, 1, y, 1);
      const b = this.v(Math.sin(ab) * rOut, y, Math.cos(ab) * rOut, 0, 1, 0, 0, 0.5, w, 1, y, 1);
      const c = this.v(Math.sin(ab) * rIn, y, Math.cos(ab) * rIn, 0, 1, 0, 1, 0.5, w, 1, y, 1);
      const d = this.v(Math.sin(aa) * rIn, y, Math.cos(aa) * rIn, 0, 1, 0, 1, 0.5, w, 1, y, 1);
      this.idx.push(a, b, c, a, c, d);
    }
  }

  /** Cone (spire) from radius r at y0 to a point at y1 (flag 3: v = 0..1 up the spire). */
  cone(n: number, r: number, y0: number, y1: number, a0 = 0): void {
    const h = y1 - y0;
    for (let k = 0; k < n; k++) {
      const aa = a0 + (k / n) * Math.PI * 2;
      const ab = a0 + ((k + 1) / n) * Math.PI * 2;
      this.wall(Math.sin(aa) * r, Math.cos(aa) * r, Math.sin(ab) * r, Math.cos(ab) * r, Math.sin(aa) * 1e-3, Math.cos(aa) * 1e-3, Math.sin(ab) * 1e-3, Math.cos(ab) * 1e-3, y0, y1, y0, h, 3);
    }
  }

  /** Torus in WIDTH units around (0, yc, 0) (the shader scales it by the footprint width): flag 2. */
  torus(R: number, tube: number, radial: number, tubular: number, yc: number): void {
    const base = this.pos.length / 3;
    for (let i = 0; i <= radial; i++) {
      const u = (i / radial) * Math.PI * 2;
      for (let j = 0; j <= tubular; j++) {
        const v = (j / tubular) * Math.PI * 2;
        const cx = Math.sin(u) * R;
        const cz = Math.cos(u) * R;
        const nx = Math.sin(u) * Math.cos(v);
        const ny = Math.sin(v);
        const nz = Math.cos(u) * Math.cos(v);
        this.v(cx + nx * tube, yc + ny * tube, cz + nz * tube, nx, ny, nz, i / radial, j / tubular, 1, 1, yc, 2);
      }
    }
    for (let i = 0; i < radial; i++) {
      for (let j = 0; j < tubular; j++) {
        const a = base + i * (tubular + 1) + j;
        const b = a + tubular + 1;
        this.idx.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
  }

  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('aFace', new THREE.Float32BufferAttribute(this.face, 4));
    g.setAttribute('aSec', new THREE.Float32BufferAttribute(this.sec, 2));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

/** Needle: 12-sided, tapered in three setback sections + a spire (≈ 250 tris). */
function needle(): THREE.BufferGeometry {
  const b = new Builder();
  const n = 12;
  const a0 = Math.PI / n;
  b.prism(n, 0.5, 0.47, 0, 0.07, 0, a0);
  b.ledge(n, 0.47, 0.4, 0.07, a0);
  b.prism(n, 0.4, 0.33, 0.07, 0.42, 0, a0, 2);
  b.ledge(n, 0.33, 0.27, 0.42, a0);
  b.prism(n, 0.27, 0.2, 0.42, 0.7, 0, a0, 2);
  b.ledge(n, 0.2, 0.15, 0.7, a0);
  b.prism(n, 0.15, 0.11, 0.7, 0.86, 0, a0);
  b.ledge(n, 0.11, 0.05, 0.86, a0);
  b.cone(n, 0.05, 0.86, 1, a0);
  return b.geometry();
}

/** Slab: a box with two setbacks (≈ 30 tris). */
function slab(): THREE.BufferGeometry {
  const b = new Builder();
  b.box(1, 1, 0, 0.64);
  b.box(0.8, 0.84, 0.64, 0.87);
  b.box(0.58, 0.64, 0.87, 1);
  return b.geometry();
}

/** Ziggurat: 5 stepped boxes (≈ 50 tris). */
function ziggurat(): THREE.BufferGeometry {
  const b = new Builder();
  for (let k = 0; k < 5; k++) {
    const s = 1 - 0.17 * k;
    b.box(s, s, k / 5, (k + 1) / 5);
  }
  return b.geometry();
}

/** Twisted: a square prism in 16 rings (the shader twists it), one section for the whole height (≈ 130 tris). */
function twisted(): THREE.BufferGeometry {
  const b = new Builder();
  const r = Math.SQRT1_2; // circumradius of the unit square
  b.prism(4, r, r * 0.84, 0, 0.94, 0, Math.PI / 4, 16);
  b.ledge(4, r * 0.84, r * 0.12, 0.94, Math.PI / 4);
  b.cone(4, r * 0.12, 0.94, 1, Math.PI / 4);
  return b.geometry();
}

/** Ring spire: an octagonal spire + one tilted halo ring (≈ 280 tris). */
function ring(): THREE.BufferGeometry {
  const b = new Builder();
  const n = 8;
  const a0 = Math.PI / n;
  b.prism(n, 0.34, 0.26, 0, 0.5, 0, a0, 2);
  b.ledge(n, 0.26, 0.2, 0.5, a0);
  b.prism(n, 0.2, 0.13, 0.5, 0.9, 0, a0, 2);
  b.ledge(n, 0.13, 0.04, 0.9, a0);
  b.cone(n, 0.04, 0.9, 1, a0);
  b.torus(0.62, 0.03, 20, 5, RING_Y);
  return b.geometry();
}

/** Far LOD: one box (the shader tapers its top by aTw.y). */
function farBox(): THREE.BufferGeometry {
  const b = new Builder();
  b.box(1, 1, 0, 1);
  return b.geometry();
}

export function towerGeometry(kind: number): THREE.BufferGeometry {
  switch (kind) {
    case K_NEEDLE:
      return needle();
    case K_SLAB:
      return slab();
    case K_ZIG:
      return ziggurat();
    case K_TWIST:
      return twisted();
    case K_RING:
      return ring();
    case KIND_FAR:
    default:
      return farBox();
  }
}

/** Top width of the far box per kind (taper). */
export const FAR_TOP: readonly number[] = [0.3, 0.62, 0.36, 0.85, 0.4];

/** Unit box [−0.5, 0.5]³ (decks, piers). */
export function unitBox(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1);
  g.deleteAttribute('uv');
  return g;
}
