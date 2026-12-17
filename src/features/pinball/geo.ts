import * as THREE from 'three';

/**
 * T6-N06 · a flat-shaded vertex-colour writer in DECK space (X across, Y = playfield normal, Z up the slope).
 * Non-indexed triangles + `aSec` (which section matrix moves the vertex: the collapse slides sections without new
 * meshes) + per-element vertex ranges (a broken bumper / ramp is hidden by pointing its range at the zero matrix).
 */
const _c = new THREE.Color();
const _m = new THREE.Matrix4();
const _nm = new THREE.Matrix3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const UPV = new THREE.Vector3(0, 1, 0);

const FACES: [number[], number[][]][] = [
  [[1, 0, 0], [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]]],
  [[-1, 0, 0], [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]]],
  [[0, 1, 0], [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]]],
  [[0, -1, 0], [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]]],
  [[0, 0, 1], [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]],
  [[0, 0, -1], [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]]],
];
const ORDER = [0, 1, 2, 0, 2, 3];

export interface Range { start: number; count: number }

export class Geo {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];
  sec: number[] = [];
  /** Section index written with every vertex (set before each element). */
  s = 0;
  /** Element id → vertex ranges in this geometry. */
  readonly ranges = new Map<number, Range[]>();
  private el = -1;
  private elStart = 0;

  begin(el: number): void {
    this.end();
    this.el = el;
    this.elStart = this.count;
  }

  end(): void {
    if (this.el < 0) return;
    const n = this.count - this.elStart;
    if (n > 0) {
      let l = this.ranges.get(this.el);
      if (!l) this.ranges.set(this.el, (l = []));
      l.push({ start: this.elStart, count: n });
    }
    this.el = -1;
  }

  get count(): number {
    return this.pos.length / 3;
  }

  private vert(x: number, y: number, z: number, nx: number, ny: number, nz: number, k: number): void {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.col.push(Math.min(4, _c.r * k), Math.min(4, _c.g * k), Math.min(4, _c.b * k));
    this.sec.push(this.s);
  }

  /** Box by matrix (unit cube × half extents, then m). */
  boxM(m: THREE.Matrix4, hx: number, hy: number, hz: number, color: number, faces = 63, bright = 1): this {
    _nm.getNormalMatrix(m);
    _c.setHex(color);
    for (let f = 0; f < 6; f++) {
      if (!(faces & (1 << f))) continue;
      const [n, cs] = FACES[f];
      _n.set(n[0], n[1], n[2]).applyMatrix3(_nm).normalize();
      const k = (f === 2 ? 1.06 : f === 3 ? 0.78 : 1) * bright;
      for (const i of ORDER) {
        const c = cs[i];
        _v.set(c[0] * hx, c[1] * hy, c[2] * hz).applyMatrix4(m);
        this.vert(_v.x, _v.y, _v.z, _n.x, _n.y, _n.z, k);
      }
    }
    return this;
  }

  /** Axis box rotated by `ry` about the deck normal. */
  box(x: number, y: number, z: number, hx: number, hy: number, hz: number, color: number, ry = 0, faces = 63, bright = 1): this {
    _m.makeRotationY(ry).setPosition(x, y, z);
    return this.boxM(_m, hx, hy, hz, color, faces, bright);
  }

  /** A beam from a to b (deck points), square section (hw × hh), its "up" near the deck normal. */
  beam(ax: number, ay: number, az: number, bx: number, by: number, bz: number, hw: number, hh: number, color: number, bright = 1): this {
    _a.set(ax, ay, az);
    _b.set(bx, by, bz);
    _d.subVectors(_b, _a);
    const len = _d.length();
    if (len < 1e-4) return this;
    basis(_d, _x, _y, _z);
    _m.makeBasis(_x, _y, _z).setPosition((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
    return this.boxM(_m, hw, hh, len / 2, color, 63, bright);
  }

  /** Vertical-axis (deck Y) cylinder / prism with n sides. */
  cyl(x: number, y0: number, z: number, r: number, h: number, color: number, n = 16, top = true, bright = 1, rTop = r): this {
    _c.setHex(color);
    for (let i = 0; i < n; i++) {
      const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      const nx = Math.cos((a0 + a1) / 2), nz = Math.sin((a0 + a1) / 2);
      const p = [
        [x + c0 * r, y0, z + s0 * r], [x + c1 * rTop, y0 + h, z + s1 * rTop], [x + c1 * r, y0, z + s1 * r],
        [x + c0 * r, y0, z + s0 * r], [x + c0 * rTop, y0 + h, z + s0 * rTop], [x + c1 * rTop, y0 + h, z + s1 * rTop],
      ];
      for (const q of p) this.vert(q[0], q[1], q[2], nx, 0, nz, bright);
      if (top) {
        this.vert(x, y0 + h, z, 0, 1, 0, 1.08 * bright);
        this.vert(x + c1 * rTop, y0 + h, z + s1 * rTop, 0, 1, 0, 1.08 * bright);
        this.vert(x + c0 * rTop, y0 + h, z + s0 * rTop, 0, 1, 0, 1.08 * bright);
      }
    }
    return this;
  }

  /** A flat ring / disc on the deck (y), facing +Y. r0 = 0 = disc. */
  ring(x: number, y: number, z: number, r0: number, r1: number, color: number, n = 24, bright = 1, a0 = 0, a1 = Math.PI * 2): this {
    _c.setHex(color);
    for (let i = 0; i < n; i++) {
      const p0 = a0 + ((a1 - a0) * i) / n, p1 = a0 + ((a1 - a0) * (i + 1)) / n;
      const c0 = Math.cos(p0), s0 = Math.sin(p0), c1 = Math.cos(p1), s1 = Math.sin(p1);
      this.vert(x + c0 * r1, y, z + s0 * r1, 0, 1, 0, bright);
      this.vert(x + c0 * r0, y, z + s0 * r0, 0, 1, 0, bright);
      this.vert(x + c1 * r1, y, z + s1 * r1, 0, 1, 0, bright);
      if (r0 > 0) {
        this.vert(x + c1 * r1, y, z + s1 * r1, 0, 1, 0, bright);
        this.vert(x + c0 * r0, y, z + s0 * r0, 0, 1, 0, bright);
        this.vert(x + c1 * r0, y, z + s1 * r0, 0, 1, 0, bright);
      }
    }
    return this;
  }

  /** Flat triangle on the deck (x/z pairs), facing +Y. */
  tri(ax: number, az: number, bx: number, bz: number, cx: number, cz: number, y: number, color: number, bright = 1): this {
    _c.setHex(color);
    // keep it facing up: (b - a) × (c - a) must point +Y
    const cr = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    if (cr > 0) {
      this.vert(ax, y, az, 0, 1, 0, bright);
      this.vert(bx, y, bz, 0, 1, 0, bright);
      this.vert(cx, y, cz, 0, 1, 0, bright);
    } else {
      this.vert(ax, y, az, 0, 1, 0, bright);
      this.vert(cx, y, cz, 0, 1, 0, bright);
      this.vert(bx, y, bz, 0, 1, 0, bright);
    }
    return this;
  }

  /** Flat quad on the deck: centre, half sizes, rotation about Y. */
  quad(x: number, y: number, z: number, hx: number, hz: number, color: number, ry = 0, bright = 1): this {
    const c = Math.cos(ry), s = Math.sin(ry);
    const px = (u: number, w: number) => x + u * c + w * s;
    const pz = (u: number, w: number) => z - u * s + w * c;
    this.tri(px(-hx, -hz), pz(-hx, -hz), px(hx, -hz), pz(hx, -hz), px(hx, hz), pz(hx, hz), y, color, bright);
    this.tri(px(-hx, -hz), pz(-hx, -hz), px(hx, hz), pz(hx, hz), px(-hx, hz), pz(-hx, hz), y, color, bright);
    return this;
  }

  /** Raw triangle (any orientation) with a computed normal. */
  tri3(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, color: number, bright = 1): this {
    _c.setHex(color);
    _d.subVectors(b, a);
    _n.subVectors(c, a).cross(_d).negate().normalize();
    this.vert(a.x, a.y, a.z, _n.x, _n.y, _n.z, bright);
    this.vert(b.x, b.y, b.z, _n.x, _n.y, _n.z, bright);
    this.vert(c.x, c.y, c.z, _n.x, _n.y, _n.z, bright);
    return this;
  }

  build(): THREE.BufferGeometry {
    this.end();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    const sec = new THREE.Float32BufferAttribute(this.sec, 1);
    sec.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aSec', sec);
    g.computeBoundingSphere();
    g.computeBoundingBox();
    this.pos = [];
    this.nor = [];
    this.col = [];
    this.sec = [];
    return g;
  }
}

/** Orthonormal frame with z along d and y as close to the deck normal as possible. */
export function basis(d: THREE.Vector3, x: THREE.Vector3, y: THREE.Vector3, z: THREE.Vector3): void {
  z.copy(d).normalize();
  x.crossVectors(UPV, z);
  if (x.lengthSq() < 1e-6) x.set(1, 0, 0);
  x.normalize();
  y.crossVectors(z, x).normalize();
}
