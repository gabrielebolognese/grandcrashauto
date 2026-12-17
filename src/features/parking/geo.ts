import * as THREE from 'three';

/** Tiny geometry builders: vertex-coloured triangle soup (flat normals) + a parallel trimesh collector. */

const _c = new THREE.Color();

export class GB {
  pos: number[] = [];
  col: number[] = [];

  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, hex: number): void {
    _c.setHex(hex);
    this.pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    for (let i = 0; i < 3; i++) this.col.push(_c.r, _c.g, _c.b);
  }

  /** Quad a b c d (counter-clockwise seen from the front). */
  quad(a: ArrayLike<number>, b: ArrayLike<number>, c: ArrayLike<number>, d: ArrayLike<number>, hex: number): void {
    this.tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], hex);
    this.tri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2], hex);
  }

  /** Axis box (centre, half extents) rotated by `yaw` (three rotY) about its centre. */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, hex: number, yaw = 0, top?: number): void {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const P = (x: number, y: number, z: number): number[] => [cx + x * c + z * s, cy + y, cz - x * s + z * c];
    const p000 = P(-hx, -hy, -hz), p100 = P(hx, -hy, -hz), p110 = P(hx, hy, -hz), p010 = P(-hx, hy, -hz);
    const p001 = P(-hx, -hy, hz), p101 = P(hx, -hy, hz), p111 = P(hx, hy, hz), p011 = P(-hx, hy, hz);
    const t = top ?? hex;
    this.quad(p001, p101, p111, p011, hex); // +z
    this.quad(p100, p000, p010, p110, hex); // -z
    this.quad(p101, p100, p110, p111, hex); // +x
    this.quad(p000, p001, p011, p010, hex); // -x
    this.quad(p011, p111, p110, p010, t); // top
    this.quad(p000, p100, p101, p001, hex); // bottom
  }

  /** A ring sector band: radii r0..r1, angles a0..a1 (my convention: (r cos a, r sin a)), y = fy(a) top, thickness. */
  sector(r0: number, r1: number, a0: number, a1: number, segs: number, fy: (a: number) => number, th: number, top: number, side: number, bottom = side, faces = 15): void {
    for (let i = 0; i < segs; i++) {
      const ta = a0 + ((a1 - a0) * i) / segs, tb = a0 + ((a1 - a0) * (i + 1)) / segs;
      const ya = fy(ta), yb = fy(tb);
      const ca = Math.cos(ta), sa = Math.sin(ta), cb = Math.cos(tb), sb = Math.sin(tb);
      const iA = [r0 * ca, ya, r0 * sa], oA = [r1 * ca, ya, r1 * sa], iB = [r0 * cb, yb, r0 * sb], oB = [r1 * cb, yb, r1 * sb];
      const iAd = [iA[0], ya - th, iA[2]], oAd = [oA[0], ya - th, oA[2]], iBd = [iB[0], yb - th, iB[2]], oBd = [oB[0], yb - th, oB[2]];
      if (faces & 1) this.quad(iA, iB, oB, oA, top);
      if (faces & 2) this.quad(iAd, oAd, oBd, iBd, bottom);
      if (faces & 4) this.quad(oA, oB, oBd, oAd, side);
      if (faces & 8) this.quad(iB, iA, iAd, iBd, side);
    }
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeVertexNormals();
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}

/** Trimesh collector (Rapier): vertices + indices. */
export class TB {
  v: number[] = [];
  i: number[] = [];

  quad(a: ArrayLike<number>, b: ArrayLike<number>, c: ArrayLike<number>, d: ArrayLike<number>): void {
    const n = this.v.length / 3;
    this.v.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], d[0], d[1], d[2]);
    this.i.push(n, n + 1, n + 2, n, n + 2, n + 3);
  }

  /** Top of a ring sector (+ optional outer / inner vertical walls of height h). */
  sector(r0: number, r1: number, a0: number, a1: number, segs: number, fy: (a: number) => number): void {
    for (let k = 0; k < segs; k++) {
      const ta = a0 + ((a1 - a0) * k) / segs, tb = a0 + ((a1 - a0) * (k + 1)) / segs;
      const ya = fy(ta), yb = fy(tb);
      const ca = Math.cos(ta), sa = Math.sin(ta), cb = Math.cos(tb), sb = Math.sin(tb);
      this.quad([r0 * ca, ya, r0 * sa], [r0 * cb, yb, r0 * sb], [r1 * cb, yb, r1 * sb], [r1 * ca, ya, r1 * sa]);
    }
  }

  /** Vertical wall along radius r from a0 to a1: bottom fy(a), height h. */
  wall(r: number, a0: number, a1: number, segs: number, fy: (a: number) => number, h: number): void {
    for (let k = 0; k < segs; k++) {
      const ta = a0 + ((a1 - a0) * k) / segs, tb = a0 + ((a1 - a0) * (k + 1)) / segs;
      const ya = fy(ta), yb = fy(tb);
      const ca = Math.cos(ta), sa = Math.sin(ta), cb = Math.cos(tb), sb = Math.sin(tb);
      this.quad([r * ca, ya, r * sa], [r * cb, yb, r * sb], [r * cb, yb + h, r * sb], [r * ca, ya + h, r * sa]);
    }
  }

  get empty(): boolean {
    return this.i.length === 0;
  }
}
