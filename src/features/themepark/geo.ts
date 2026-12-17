import * as THREE from 'three';

/**
 * S10 · A tiny geometry builder: non-indexed triangles with position / normal / colour / aGlow (night glow share), so
 * every park geometry has the SAME attribute set (one BatchedMesh holds them all). Flat normals per face.
 */

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _n = new THREE.Vector3();
const _p = new THREE.Vector3();
const _col = new THREE.Color();

export class Geo {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];
  glow: number[] = [];
  /** Current colour + glow (set before adding shapes). */
  r = 1;
  g = 1;
  b = 1;
  gl = 0;
  /** Optional transform applied to every vertex / normal added. */
  m: THREE.Matrix4 | null = null;
  private nm = new THREE.Matrix3();

  color(hex: number, glow = 0, mul = 1): this {
    _col.setHex(hex);
    this.r = _col.r * mul;
    this.g = _col.g * mul;
    this.b = _col.b * mul;
    this.gl = glow;
    return this;
  }

  setMatrix(m: THREE.Matrix4 | null): this {
    this.m = m;
    if (m) this.nm.getNormalMatrix(m);
    return this;
  }

  get count(): number {
    return this.pos.length / 3;
  }

  private vtx(v: THREE.Vector3, n: THREE.Vector3): void {
    if (this.m) {
      v.applyMatrix4(this.m);
      n.applyMatrix3(this.nm).normalize();
    }
    this.pos.push(v.x, v.y, v.z);
    this.nor.push(n.x, n.y, n.z);
    this.col.push(this.r, this.g, this.b);
    this.glow.push(this.gl);
  }

  /** Triangle (flat normal, counter-clockwise = front). */
  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number): void {
    _a.set(ax, ay, az);
    _b.set(bx, by, bz);
    _c.set(cx, cy, cz);
    _n.subVectors(_c, _b).cross(_p.subVectors(_a, _b)).normalize();
    const nx = _n.x, ny = _n.y, nz = _n.z;
    this.vtx(_a, _n);
    this.vtx(_b, _n.set(nx, ny, nz));
    this.vtx(_c, _n.set(nx, ny, nz));
  }

  /** Quad a b c d (counter-clockwise). */
  quad(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, dx: number, dy: number, dz: number): void {
    this.tri(ax, ay, az, bx, by, bz, cx, cy, cz);
    this.tri(ax, ay, az, cx, cy, cz, dx, dy, dz);
  }

  /** Axis-aligned box (centre, half extents) rotated `yaw` about +Y around its centre. */
  box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, yaw = 0, bottom = false): void {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const P = (x: number, y: number, z: number): [number, number, number] => [cx + x * c + z * s, cy + y, cz - x * s + z * c];
    const v = [
      P(-hx, -hy, -hz), P(hx, -hy, -hz), P(hx, hy, -hz), P(-hx, hy, -hz),
      P(-hx, -hy, hz), P(hx, -hy, hz), P(hx, hy, hz), P(-hx, hy, hz),
    ];
    const f = (a: number, b: number, cc: number, d: number) => this.quad(...v[a], ...v[b], ...v[cc], ...v[d]);
    f(4, 5, 6, 7); // +z
    f(1, 0, 3, 2); // -z
    f(5, 1, 2, 6); // +x
    f(0, 4, 7, 3); // -x
    f(7, 6, 2, 3); // +y
    if (bottom) f(0, 1, 5, 4);
  }

  /** Box between two points (a beam): square section `w` × `h` (h along `up` projected), ends open unless caps. */
  beam(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, w: number, h = w, upx = 0, upy = 1, upz = 0): void {
    const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const tx = dx / L, ty = dy / L, tz = dz / L;
    // side = t × up, up' = side × t
    let sx = ty * upz - tz * upy, sy = tz * upx - tx * upz, sz = tx * upy - ty * upx;
    let sl = Math.sqrt(sx * sx + sy * sy + sz * sz);
    if (sl < 1e-4) {
      sx = 1;
      sy = 0;
      sz = 0;
      sl = 1;
    }
    sx /= sl;
    sy /= sl;
    sz /= sl;
    const ux = sy * tz - sz * ty, uy = sz * tx - sx * tz, uz = sx * ty - sy * tx;
    const hw = w / 2, hh = h / 2;
    const c = [
      [-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh],
    ];
    for (let k = 0; k < 4; k++) {
      const [a0, b0] = c[k], [a1, b1] = c[(k + 1) % 4];
      const p0x = sx * a0 + ux * b0, p0y = sy * a0 + uy * b0, p0z = sz * a0 + uz * b0;
      const p1x = sx * a1 + ux * b1, p1y = sy * a1 + uy * b1, p1z = sz * a1 + uz * b1;
      this.quad(x0 + p0x, y0 + p0y, z0 + p0z, x0 + p1x, y0 + p1y, z0 + p1z, x1 + p1x, y1 + p1y, z1 + p1z, x1 + p0x, y1 + p0y, z1 + p0z);
    }
  }

  /** Cylinder / cone along +Y (base centre, radii, height), `n` sides, caps optional. */
  cyl(cx: number, cy: number, cz: number, r0: number, r1: number, h: number, n = 8, top = true, bottom = false): void {
    for (let k = 0; k < n; k++) {
      const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      this.quad(cx + c0 * r0, cy, cz + s0 * r0, cx + c0 * r1, cy + h, cz + s0 * r1, cx + c1 * r1, cy + h, cz + s1 * r1, cx + c1 * r0, cy, cz + s1 * r0);
      if (top && r1 > 0) this.tri(cx, cy + h, cz, cx + c1 * r1, cy + h, cz + s1 * r1, cx + c0 * r1, cy + h, cz + s0 * r1);
      if (bottom && r0 > 0) this.tri(cx, cy, cz, cx + c0 * r0, cy, cz + s0 * r0, cx + c1 * r0, cy, cz + s1 * r0);
    }
  }

  /** Cylinder between two points (tube), `n` sides, no caps. */
  tube(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, r: number, n = 6): void {
    const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const tx = dx / L, ty = dy / L, tz = dz / L;
    let ax = 0, ay = 1, az = 0;
    if (Math.abs(ty) > 0.9) {
      ax = 1;
      ay = 0;
    }
    let sx = ty * az - tz * ay, sy = tz * ax - tx * az, sz = tx * ay - ty * ax;
    const sl = Math.sqrt(sx * sx + sy * sy + sz * sz) || 1;
    sx /= sl;
    sy /= sl;
    sz /= sl;
    const ux = sy * tz - sz * ty, uy = sz * tx - sx * tz, uz = sx * ty - sy * tx;
    for (let k = 0; k < n; k++) {
      const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
      const c0 = Math.cos(a0) * r, s0 = Math.sin(a0) * r, c1 = Math.cos(a1) * r, s1 = Math.sin(a1) * r;
      const p0x = sx * c0 + ux * s0, p0y = sy * c0 + uy * s0, p0z = sz * c0 + uz * s0;
      const p1x = sx * c1 + ux * s1, p1y = sy * c1 + uy * s1, p1z = sz * c1 + uz * s1;
      this.quad(x0 + p0x, y0 + p0y, z0 + p0z, x1 + p0x, y1 + p0y, z1 + p0z, x1 + p1x, y1 + p1y, z1 + p1z, x0 + p1x, y0 + p1y, z0 + p1z);
    }
  }

  /** UV sphere-ish ellipsoid (centre, radii), `w` × `h` segments. */
  ellipsoid(cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, w = 10, h = 7): void {
    const P = (i: number, j: number): [number, number, number] => {
      const th = (i / w) * Math.PI * 2, ph = (j / h) * Math.PI;
      return [cx + Math.cos(th) * Math.sin(ph) * rx, cy + Math.cos(ph) * ry, cz + Math.sin(th) * Math.sin(ph) * rz];
    };
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) {
        const a = P(i, j), b = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1);
        if (j === 0) this.tri(...a, ...c, ...d);
        else if (j === h - 1) this.tri(...a, ...b, ...c);
        else this.quad(...a, ...b, ...c, ...d);
      }
  }

  /** Flat disc facing +Y (or a ring when r0 > 0), `n` segments. */
  disc(cx: number, cy: number, cz: number, r0: number, r1: number, n = 16): void {
    for (let k = 0; k < n; k++) {
      const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      if (r0 <= 0) this.tri(cx, cy, cz, cx + c1 * r1, cy, cz + s1 * r1, cx + c0 * r1, cy, cz + s0 * r1);
      else this.quad(cx + c0 * r0, cy, cz + s0 * r0, cx + c1 * r0, cy, cz + s1 * r0, cx + c1 * r1, cy, cz + s1 * r1, cx + c0 * r1, cy, cz + s0 * r1);
    }
  }

  /** Horizontal quad (y up) from x0..x1, z0..z1 at height y. */
  flat(x0: number, z0: number, x1: number, z1: number, y: number): void {
    this.quad(x0, y, z1, x1, y, z1, x1, y, z0, x0, y, z0);
  }

  /** Append another builder's triangles. */
  append(o: Geo): void {
    for (let i = 0; i < o.pos.length; i++) {
      this.pos.push(o.pos[i]);
      this.nor.push(o.nor[i]);
      this.col.push(o.col[i]);
    }
    for (let i = 0; i < o.glow.length; i++) this.glow.push(o.glow[i]);
  }

  toGeometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aGlow', new THREE.Float32BufferAttribute(this.glow, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

/** Palette (pastel coastal funfair). */
export const PAL = {
  coral: 0xff7a6b,
  peach: 0xffb38a,
  sand: 0xf3dcb2,
  mint: 0x9ee0c8,
  aqua: 0x5cc8d6,
  lilac: 0xb8a6e8,
  butter: 0xffe39a,
  cream: 0xfff4e0,
  sky: 0x8fd0ec,
  white: 0xf4f1ea,
  steel: 0x9aa3ad,
  dark: 0x3b3f4a,
  asphalt: 0x4a4d57,
  grass: 0x7fbf6a,
  path: 0xe9c9a8,
  red: 0xe8443a,
  pink: 0xff8fc1,
  gold: 0xf2c14e,
  bulb: 0xfff2b0,
} as const;

export const STALL_COLORS = [PAL.coral, PAL.aqua, PAL.lilac, PAL.mint, PAL.pink, PAL.butter];
