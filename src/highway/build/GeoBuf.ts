import * as THREE from 'three';
import { len3 } from '../../core/math';

/**
 * Non-indexed flat-shaded triangle accumulator (low-poly look: one normal + one colour per face).
 * Positions are given in ABSOLUTE coordinates and stored relative to `anchor` (float precision), so the mesh is
 * placed at (anchor − origin offset).
 */
/** Growable Float32 buffer (avoids number[] garbage while building chunks). */
class FBuf {
  a = new Float32Array(4096);
  length = 0;
  push9(v0: number, v1: number, v2: number, v3: number, v4: number, v5: number, v6: number, v7: number, v8: number): void {
    if (this.length + 9 > this.a.length) this.grow();
    const a = this.a, n = this.length;
    a[n] = v0; a[n + 1] = v1; a[n + 2] = v2; a[n + 3] = v3; a[n + 4] = v4; a[n + 5] = v5; a[n + 6] = v6; a[n + 7] = v7; a[n + 8] = v8;
    this.length = n + 9;
  }
  push4(v0: number, v1: number, v2: number, v3: number): void {
    if (this.length + 4 > this.a.length) this.grow();
    const a = this.a, n = this.length;
    a[n] = v0; a[n + 1] = v1; a[n + 2] = v2; a[n + 3] = v3;
    this.length = n + 4;
  }
  push3(v0: number, v1: number, v2: number): void {
    if (this.length + 3 > this.a.length) this.grow();
    const a = this.a, n = this.length;
    a[n] = v0; a[n + 1] = v1; a[n + 2] = v2;
    this.length = n + 3;
  }
  push6(v0: number, v1: number, v2: number, v3: number, v4: number, v5: number): void {
    if (this.length + 6 > this.a.length) this.grow();
    const a = this.a, n = this.length;
    a[n] = v0; a[n + 1] = v1; a[n + 2] = v2; a[n + 3] = v3; a[n + 4] = v4; a[n + 5] = v5;
    this.length = n + 6;
  }
  private grow(): void {
    const b = new Float32Array(this.a.length * 2);
    b.set(this.a);
    this.a = b;
  }
  slice(): Float32Array {
    return this.a.slice(0, this.length);
  }
}

/** S08: growable Int32 buffer (per-vertex bridge piece tags). */
class IBuf {
  a = new Int32Array(2048);
  length = 0;
  push3(v: number): void {
    if (this.length + 3 > this.a.length) {
      const b = new Int32Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    const a = this.a, n = this.length;
    a[n] = v;
    a[n + 1] = v;
    a[n + 2] = v;
    this.length = n + 3;
  }
  slice(): Int32Array {
    return this.a.slice(0, this.length);
  }
}

export class GeoBuf {
  pos = new FBuf();
  nor = new FBuf();
  col = new FBuf();
  uv: FBuf | null;
  /** R02 neon roads: per-vertex `aNeon` (s along the route, lateral l, edge-line offset a1, kind code). */
  ext: FBuf | null;
  /** S08: per-vertex tags (breakable bridge piece / pier, −1 = static road), on after `enableTags()`; every triangle
   *  takes the current `tag`. */
  tags: IBuf | null = null;
  tag = -1;
  constructor(readonly ax: number, readonly ay: number, readonly az: number, withUv = false, withExt = false) {
    this.uv = withUv ? new FBuf() : null;
    this.ext = withExt ? new FBuf() : null;
  }

  enableTags(): void {
    this.tags ??= new IBuf();
  }

  /** S08: the per-vertex tags (null when tagging is off). */
  tagArray(): Int32Array | null {
    return this.tags ? this.tags.slice() : null;
  }

  get triCount(): number {
    return this.pos.length / 9;
  }

  /**
   * R02: triangle a, b, c of the corner arrays (`p` xyz × n ABSOLUTE, `c` linear rgb × n, `e` aNeon vec4 × n) with
   * per-vertex colour + ext (the neon road shader interpolates them). CCW seen from the front.
   */
  triX(p: ArrayLike<number>, c: ArrayLike<number>, e: ArrayLike<number>, a: number, b: number, d: number): void {
    const x0 = p[3 * a], y0 = p[3 * a + 1], z0 = p[3 * a + 2];
    const x1 = p[3 * b], y1 = p[3 * b + 1], z1 = p[3 * b + 2];
    const x2 = p[3 * d], y2 = p[3 * d + 1], z2 = p[3 * d + 2];
    const ux = x1 - x0, uy = y1 - y0, uz = z1 - z0;
    const vx = x2 - x0, vy = y2 - y0, vz = z2 - z0;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = len3(nx, ny, nz);
    if (l < 1e-12) return;
    nx /= l;
    ny /= l;
    nz /= l;
    this.pos.push9(x0 - this.ax, y0 - this.ay, z0 - this.az, x1 - this.ax, y1 - this.ay, z1 - this.az, x2 - this.ax, y2 - this.ay, z2 - this.az);
    this.nor.push9(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    this.col.push9(c[3 * a], c[3 * a + 1], c[3 * a + 2], c[3 * b], c[3 * b + 1], c[3 * b + 2], c[3 * d], c[3 * d + 1], c[3 * d + 2]);
    if (this.tags) this.tags.push3(this.tag);
    const x = this.ext;
    if (x) {
      x.push4(e[4 * a], e[4 * a + 1], e[4 * a + 2], e[4 * a + 3]);
      x.push4(e[4 * b], e[4 * b + 1], e[4 * b + 2], e[4 * b + 3]);
      x.push4(e[4 * d], e[4 * d + 1], e[4 * d + 2], e[4 * d + 3]);
    }
  }

  /** R02: quad 0..3 of the corner arrays (two triangles 012, 023), see `triX`. */
  quadX(p: ArrayLike<number>, c: ArrayLike<number>, e: ArrayLike<number>): void {
    this.triX(p, c, e, 0, 1, 2);
    this.triX(p, c, e, 0, 2, 3);
  }

  /** Triangle (CCW seen from the front). */
  tri(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, r: number, g: number, b: number): void {
    const ux = x1 - x0, uy = y1 - y0, uz = z1 - z0;
    const vx = x2 - x0, vy = y2 - y0, vz = z2 - z0;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = len3(nx, ny, nz);
    if (l < 1e-12) return;
    nx /= l;
    ny /= l;
    nz /= l;
    this.pos.push9(x0 - this.ax, y0 - this.ay, z0 - this.az, x1 - this.ax, y1 - this.ay, z1 - this.az, x2 - this.ax, y2 - this.ay, z2 - this.az);
    this.nor.push9(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    this.col.push9(r, g, b, r, g, b, r, g, b);
    if (this.tags) this.tags.push3(this.tag);
    const x = this.ext;
    if (x) {
      const e = this.cur;
      for (let k = 0; k < 3; k++) x.push4(e[0], e[1], e[2], e[3]);
    }
  }

  /** R02: the `aNeon` value `tri` / `quad` / `box` write on an ext buffer (one constant per primitive). */
  private cur = [0, 0, 0, 0];
  setExt(s: number, l: number, a1: number, code: number): this {
    const e = this.cur;
    e[0] = s;
    e[1] = l;
    e[2] = a1;
    e[3] = code;
    return this;
  }

  /** Quad p0..p3 CCW seen from the front (two triangles 012, 023). `p` = flat [x0,y0,z0, …, x3,y3,z3]. */
  quad(p: ArrayLike<number>, c: ArrayLike<number>): void {
    this.tri(p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], c[0], c[1], c[2]);
    this.tri(p[0], p[1], p[2], p[6], p[7], p[8], p[9], p[10], p[11], c[0], c[1], c[2]);
  }

  /** Textured quad (sign panels): uv rect [u0,v0,u1,v1] mapped p0=(u0,v0) p1=(u1,v0) p2=(u1,v1) p3=(u0,v1). */
  quadUV(p: ArrayLike<number>, uvr: ArrayLike<number>): void {
    const before = this.pos.length;
    this.quad(p, [1, 1, 1]);
    if (!this.uv || this.pos.length === before) return;
    const [u0, v0, u1, v1] = [uvr[0], uvr[1], uvr[2], uvr[3]];
    const tris = (this.pos.length - before) / 9;
    this.uv.push6(u0, v0, u1, v0, u1, v1);
    if (tris > 1) this.uv.push6(u0, v0, u1, v1, u0, v1);
  }

  /**
   * Oriented box. Frame: f = forward (fx, fz) horizontal unit, up = +Y, r = (−fz, 0, fx). Centre (cx, cy, cz);
   * half sizes hr (along r), hy, hf (along f). `pitch` tilts f upward by atan(pitch) (rise per metre). skipBottom by default.
   */
  box(cx: number, cy: number, cz: number, fx: number, fz: number, hr: number, hy: number, hf: number, c: ArrayLike<number>, pitch = 0, skipBottom = true): void {
    const rx = -fz, rz = fx;
    const fy = pitch;
    const corner = (sr: number, sy: number, sf: number, out: number[], o: number) => {
      out[o] = cx + rx * hr * sr + fx * hf * sf;
      out[o + 1] = cy + hy * sy + fy * hf * sf;
      out[o + 2] = cz + rz * hr * sr + fz * hf * sf;
    };
    const q = BOX_Q;
    const face = (a: number[], b: number[], cc: number[], d: number[]) => {
      corner(a[0], a[1], a[2], q, 0);
      corner(b[0], b[1], b[2], q, 3);
      corner(cc[0], cc[1], cc[2], q, 6);
      corner(d[0], d[1], d[2], q, 9);
      this.quad(q, c);
    };
    // +r
    face([1, -1, -1], [1, -1, 1], [1, 1, 1], [1, 1, -1]);
    // −r
    face([-1, -1, 1], [-1, -1, -1], [-1, 1, -1], [-1, 1, 1]);
    // top
    face([-1, 1, -1], [1, 1, -1], [1, 1, 1], [-1, 1, 1]);
    // +f
    face([1, -1, 1], [-1, -1, 1], [-1, 1, 1], [1, 1, 1]);
    // −f
    face([-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1]);
    if (!skipBottom) face([-1, -1, 1], [1, -1, 1], [1, -1, -1], [-1, -1, -1]);
  }

  toGeometry(): THREE.BufferGeometry | null {
    if (this.pos.length === 0) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos.slice(), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(this.nor.slice(), 3));
    if (this.uv) g.setAttribute('uv', new THREE.BufferAttribute(this.uv.slice(), 2));
    else g.setAttribute('color', new THREE.BufferAttribute(this.col.slice(), 3));
    if (this.ext) g.setAttribute('aNeon', new THREE.BufferAttribute(this.ext.slice(), 4));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

const BOX_Q: number[] = new Array(12).fill(0);

/** Linear-space RGB triple from an sRGB hex colour (vertex colours are linear). */
export function rgb(hex: number, mul = 1): [number, number, number] {
  const c = new THREE.Color(hex);
  return [c.r * mul, c.g * mul, c.b * mul];
}
