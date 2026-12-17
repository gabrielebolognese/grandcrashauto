import * as THREE from 'three';

/**
 * T8-N11 · tiny merged-geometry builder: boxes / prisms with flat normals and vertex colours (linear), optionally
 * through a placement matrix. Build time only (allocations are fine here).
 */
const _m = new THREE.Matrix4();
const _n = new THREE.Matrix3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _c = new THREE.Color();

export class GeoBuilder {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];
  extra: number[] = [];
  /** Per-vertex extra float (flag waving weight, part id…), written with every vertex. */
  tag = 0;

  private push(x: number, y: number, z: number, nx: number, ny: number, nz: number, r: number, g: number, b: number, M: THREE.Matrix4 | null): void {
    if (M) {
      _p.set(x, y, z).applyMatrix4(M);
      _q.set(nx, ny, nz).applyMatrix3(_n.getNormalMatrix(M)).normalize();
      this.pos.push(_p.x, _p.y, _p.z);
      this.nor.push(_q.x, _q.y, _q.z);
    } else {
      this.pos.push(x, y, z);
      this.nor.push(nx, ny, nz);
    }
    this.col.push(r, g, b);
    this.extra.push(this.tag);
  }

  /** Axis-aligned box centred at (cx, cy, cz), size (sx, sy, sz), colour hex (sRGB), placed by M (optional). */
  box(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, color: number, M: THREE.Matrix4 | null = null, bottom = false): this {
    _c.setHex(color);
    const r = _c.r, g = _c.g, b = _c.b;
    const x0 = cx - sx / 2, x1 = cx + sx / 2, y0 = cy - sy / 2, y1 = cy + sy / 2, z0 = cz - sz / 2, z1 = cz + sz / 2;
    const q = (a: number[], bb: number[], c: number[], d: number[], n: number[]) => {
      for (const v of [a, bb, c, a, c, d]) this.push(v[0], v[1], v[2], n[0], n[1], n[2], r, g, b, M);
    };
    q([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]);
    q([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]);
    q([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]);
    q([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]);
    q([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]);
    if (bottom) q([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]);
    return this;
  }

  /** A box between two points (a beam / strut) of square section s. */
  strut(ax: number, ay: number, az: number, bx: number, by: number, bz: number, s: number, color: number, M: THREE.Matrix4 | null = null): this {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (L < 1e-4) return this;
    _p.set(dx / L, dy / L, dz / L);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), _p);
    const T = new THREE.Matrix4().compose(new THREE.Vector3((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), q, new THREE.Vector3(1, 1, 1));
    if (M) T.premultiply(M);
    return this.box(0, 0, 0, s, L, s, color, T);
  }

  /** An n-sided vertical prism (cylinder-ish), centre of the base at (cx, y0, cz). */
  prism(cx: number, y0: number, cz: number, rad: number, h: number, n: number, color: number, M: THREE.Matrix4 | null = null, caps = true): this {
    _c.setHex(color);
    const r = _c.r, g = _c.g, b = _c.b;
    for (let i = 0; i < n; i++) {
      const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
      const x0 = cx + Math.cos(a0) * rad, z0 = cz + Math.sin(a0) * rad, x1 = cx + Math.cos(a1) * rad, z1 = cz + Math.sin(a1) * rad;
      const am = (a0 + a1) / 2;
      const nx = Math.cos(am), nz = Math.sin(am);
      for (const v of [[x0, y0, z0], [x1, y0 + h, z1], [x1, y0, z1], [x0, y0, z0], [x0, y0 + h, z0], [x1, y0 + h, z1]]) this.push(v[0], v[1], v[2], nx, 0, nz, r, g, b, M);
      if (caps) for (const v of [[cx, y0 + h, cz], [x1, y0 + h, z1], [x0, y0 + h, z0]]) this.push(v[0], v[1], v[2], 0, 1, 0, r, g, b, M);
    }
    return this;
  }

  /** A flat quad (two triangles) from 4 corners, normal n, both faces when `two`. */
  quad(a: number[], b: number[], c: number[], d: number[], color: number, two = false, M: THREE.Matrix4 | null = null): this {
    _c.setHex(color);
    const r = _c.r, g = _c.g, bb = _c.b;
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = d[0] - a[0], vy = d[1] - a[1], vz = d[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    for (const v of [a, b, c, a, c, d]) this.push(v[0], v[1], v[2], nx, ny, nz, r, g, bb, M);
    if (two) for (const v of [a, c, b, a, d, c]) this.push(v[0], v[1], v[2], -nx, -ny, -nz, r, g, bb, M);
    return this;
  }

  get count(): number {
    return this.pos.length / 3;
  }

  build(extraName: string | null = null): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    if (extraName) g.setAttribute(extraName, new THREE.Float32BufferAttribute(this.extra, 1));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

export function mat(x: number, y: number, z: number, yaw = 0, pitch = 0, roll = 0): THREE.Matrix4 {
  return _m.clone().makeRotationFromEuler(new THREE.Euler(pitch, yaw, roll, 'YXZ')).setPosition(x, y, z);
}

/** Small integer hash → [0, 1). */
export function h01(i: number, salt: number): number {
  let x = (i * 374761393 + salt * 668265263) | 0;
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}
