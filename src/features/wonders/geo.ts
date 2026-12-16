import * as THREE from 'three';

/**
 * S01 · Tiny triangle-soup builder for the wonder sections: non-indexed (BatchedMesh with no index buffer), flat
 * normals (faceted low-poly stone, like the W02 spires), per-vertex colour (LINEAR, from sRGB hex) and `aMat`
 * (x = glow 0..1, y = metal 0..1). Sections are built in their own frame (origin = pivot / centre).
 */

const _c = new THREE.Color();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _n = new THREE.Vector3();

export type V3 = readonly [number, number, number];

function jit(i: number): number {
  const x = Math.sin(i * 12.9898 + 4.1414) * 43758.5453;
  return x - Math.floor(x);
}

export class GeoBuilder {
  pos: number[] = [];
  col: number[] = [];
  mat: number[] = [];
  private r = 1;
  private g = 1;
  private b = 1;
  private glow = 0;
  private metal = 0;
  /** ± brightness jitter per triangle (faceted stone). */
  jitter = 0.06;
  private triN = 0;

  color(hex: number, mul = 1): this {
    _c.setHex(hex);
    this.r = _c.r * mul;
    this.g = _c.g * mul;
    this.b = _c.b * mul;
    return this;
  }

  material(glow: number, metal: number): this {
    this.glow = glow;
    this.metal = metal;
    return this;
  }

  get triangles(): number {
    return this.pos.length / 9;
  }

  tri(a: V3, b: V3, c: V3): this {
    const k = 1 + (jit(this.triN++) - 0.5) * 2 * this.jitter;
    this.pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    const r = this.r * k, g = this.g * k, bl = this.b * k;
    this.col.push(r, g, bl, r, g, bl, r, g, bl);
    this.mat.push(this.glow, this.metal, this.glow, this.metal, this.glow, this.metal);
    return this;
  }

  /** a b c d counter-clockwise seen from outside. */
  quad(a: V3, b: V3, c: V3, d: V3): this {
    return this.tri(a, b, c).tri(a, c, d);
  }

  /**
   * Loft between rings of equal length n (each ring counter-clockwise seen from the loft's start looking along it):
   * side quads, optional flat caps (fan) at both ends.
   */
  loft(rings: V3[][], capStart = true, capEnd = true): this {
    const n = rings[0].length;
    for (let k = 0; k + 1 < rings.length; k++) {
      const A = rings[k], B = rings[k + 1];
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        this.quad(A[i], A[j], B[j], B[i]);
      }
    }
    if (capStart) this.fan(rings[0], true);
    if (capEnd) this.fan(rings[rings.length - 1], false);
    return this;
  }

  /** Flat fan over a ring (reverse = flip the winding). */
  fan(ring: V3[], reverse: boolean): this {
    for (let i = 1; i + 1 < ring.length; i++) {
      if (reverse) this.tri(ring[0], ring[i + 1], ring[i]);
      else this.tri(ring[0], ring[i], ring[i + 1]);
    }
    return this;
  }

  /** Axis-aligned box (centre, half extents) in the section frame, optional yaw about +Y. */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, yaw = 0): this {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const P = (x: number, y: number, z: number): V3 => [cx + x * c + z * s, cy + y, cz - x * s + z * c];
    const p = [P(-hx, -hy, -hz), P(hx, -hy, -hz), P(hx, -hy, hz), P(-hx, -hy, hz), P(-hx, hy, -hz), P(hx, hy, -hz), P(hx, hy, hz), P(-hx, hy, hz)];
    this.quad(p[3], p[2], p[6], p[7]); // +z
    this.quad(p[1], p[0], p[4], p[5]); // -z
    this.quad(p[2], p[1], p[5], p[6]); // +x
    this.quad(p[0], p[3], p[7], p[4]); // -x
    this.quad(p[7], p[6], p[5], p[4]); // +y
    this.quad(p[0], p[1], p[2], p[3]); // -y
    return this;
  }

  /**
   * Lathe about +Y: profile [radius, y] bottom → top, `seg` sides, optional squash (x/z radii scales), offset.
   * Caps where the radius is > 0 at the ends.
   */
  lathe(profile: readonly (readonly [number, number])[], seg: number, sx = 1, sz = 1, ox = 0, oy = 0, oz = 0, phase = 0): this {
    const rings: V3[][] = [];
    for (const [r, y] of profile) {
      const ring: V3[] = [];
      for (let i = 0; i < seg; i++) {
        const a = phase - (i / seg) * Math.PI * 2;
        ring.push([ox + Math.cos(a) * r * sx, oy + y, oz + Math.sin(a) * r * sz]);
      }
      rings.push(ring);
    }
    return this.loft(rings, profile[0][0] > 0, profile[profile.length - 1][0] > 0);
  }

  /** Frustum of a square pyramid (centre bottom at y0): half sizes at the bottom / top. */
  frustum(y0: number, y1: number, h0: number, h1: number, cx = 0, cz = 0): this {
    const r0: V3[] = [[cx - h0, y0, cz - h0], [cx - h0, y0, cz + h0], [cx + h0, y0, cz + h0], [cx + h0, y0, cz - h0]];
    const r1: V3[] = [[cx - h1, y1, cz - h1], [cx - h1, y1, cz + h1], [cx + h1, y1, cz + h1], [cx + h1, y1, cz - h1]];
    return this.loft([r0, r1], true, h1 > 0.01);
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aMat', new THREE.Float32BufferAttribute(this.mat, 2));
    // flat normals (non-indexed: one face normal per triangle)
    const p = this.pos;
    const nrm = new Float32Array(p.length);
    for (let i = 0; i < p.length; i += 9) {
      _a.set(p[i + 3] - p[i], p[i + 4] - p[i + 1], p[i + 5] - p[i + 2]);
      _b.set(p[i + 6] - p[i], p[i + 7] - p[i + 1], p[i + 8] - p[i + 2]);
      _n.crossVectors(_a, _b);
      const l = _n.length() || 1;
      _n.multiplyScalar(1 / l);
      for (let k = 0; k < 3; k++) {
        nrm[i + k * 3] = _n.x;
        nrm[i + k * 3 + 1] = _n.y;
        nrm[i + k * 3 + 2] = _n.z;
      }
    }
    g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }

  reset(): this {
    this.pos.length = 0;
    this.col.length = 0;
    this.mat.length = 0;
    this.triN = 0;
    return this;
  }
}
