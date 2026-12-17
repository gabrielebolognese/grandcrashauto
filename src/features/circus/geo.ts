import * as THREE from 'three';

/**
 * T8-N03 · tiny build-time geometry builder (non-indexed position / normal / colour arrays, one merge at the end).
 * Allocation is fine here: everything is built once per session (the lot is shared by every circus).
 */
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _n = new THREE.Matrix3();
const _c = new THREE.Color();
const _v = new THREE.Vector3();

const TEMPLATES = new Map<string, THREE.BufferGeometry>();
function template(key: string, make: () => THREE.BufferGeometry): THREE.BufferGeometry {
  let g = TEMPLATES.get(key);
  if (!g) {
    const src = make();
    g = src.index ? src.toNonIndexed() : src;
    if (g !== src) src.dispose();
    TEMPLATES.set(key, g);
  }
  return g;
}

export class Geo {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];

  /** Append a template under a transform, painted one colour. */
  add(g: THREE.BufferGeometry, m: THREE.Matrix4, color: number, shade = 1): this {
    const P = g.getAttribute('position');
    const N = g.getAttribute('normal');
    _n.getNormalMatrix(m);
    _c.setHex(color);
    const r = _c.r * shade, gg = _c.g * shade, b = _c.b * shade;
    for (let i = 0; i < P.count; i++) {
      _v.fromBufferAttribute(P, i).applyMatrix4(m);
      this.pos.push(_v.x, _v.y, _v.z);
      _v.fromBufferAttribute(N, i).applyMatrix3(_n).normalize();
      this.nor.push(_v.x, _v.y, _v.z);
      this.col.push(r, gg, b);
    }
    return this;
  }

  /** Box w × h × d centred at (x, y, z), rotated (rx, ry, rz) (Euler XYZ… YXZ order: yaw first). */
  box(w: number, h: number, d: number, x: number, y: number, z: number, color: number, ry = 0, rx = 0, rz = 0): this {
    const g = template('box', () => new THREE.BoxGeometry(1, 1, 1));
    _e.set(rx, ry, rz, 'YXZ');
    _q.setFromEuler(_e);
    _m.compose(_p.set(x, y, z), _q, _s.set(w, h, d));
    return this.add(g, _m, color);
  }

  /** Cylinder (radiusTop, radiusBottom, height, segments) centred at (x, y, z), axis Y rotated by (rx, ry, rz). */
  cyl(rt: number, rb: number, h: number, seg: number, x: number, y: number, z: number, color: number, ry = 0, rx = 0, rz = 0, open = false): this {
    const g = template(`cyl:${rt.toFixed(3)}:${rb.toFixed(3)}:${seg}:${open ? 1 : 0}`, () => new THREE.CylinderGeometry(rt, rb, 1, seg, 1, open));
    _e.set(rx, ry, rz, 'YXZ');
    _q.setFromEuler(_e);
    _m.compose(_p.set(x, y, z), _q, _s.set(1, h, 1));
    return this.add(g, _m, color);
  }

  /** A rod (thin box) from a to b with square section `t`. */
  rod(ax: number, ay: number, az: number, bx: number, by: number, bz: number, t: number, color: number): this {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (L < 1e-4) return this;
    const g = template('box', () => new THREE.BoxGeometry(1, 1, 1));
    _v.set(dx / L, dy / L, dz / L);
    _q.setFromUnitVectors(_p.set(0, 1, 0), _v);
    _m.compose(_p.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), _q, _s.set(t, L, t));
    return this.add(g, _m, color);
  }

  /** A tube segment (open cylinder, n sides) from a to b, radius r. */
  tube(ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number, n: number, color: number): this {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (L < 1e-4) return this;
    const g = template(`tube:${n}`, () => new THREE.CylinderGeometry(1, 1, 1, n, 1, true));
    _v.set(dx / L, dy / L, dz / L);
    _q.setFromUnitVectors(_p.set(0, 1, 0), _v);
    _m.compose(_p.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), _q, _s.set(r, L, r));
    return this.add(g, _m, color);
  }

  /** Sphere (lat-long) at (x, y, z). */
  ball(r: number, x: number, y: number, z: number, color: number, seg = 8): this {
    const g = template(`ball:${seg}`, () => new THREE.SphereGeometry(1, seg, Math.max(4, seg >> 1)));
    _m.compose(_p.set(x, y, z), _q.identity(), _s.set(r, r, r));
    return this.add(g, _m, color);
  }

  /** Transform everything added since `from` (vertex index) by m (build sub-parts in their own frame). */
  transformFrom(from: number, m: THREE.Matrix4): this {
    _n.getNormalMatrix(m);
    for (let i = from; i < this.pos.length / 3; i++) {
      _v.set(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]).applyMatrix4(m);
      this.pos[i * 3] = _v.x;
      this.pos[i * 3 + 1] = _v.y;
      this.pos[i * 3 + 2] = _v.z;
      _v.set(this.nor[i * 3], this.nor[i * 3 + 1], this.nor[i * 3 + 2]).applyMatrix3(_n).normalize();
      this.nor[i * 3] = _v.x;
      this.nor[i * 3 + 1] = _v.y;
      this.nor[i * 3 + 2] = _v.z;
    }
    return this;
  }

  get count(): number {
    return this.pos.length / 3;
  }

  toGeometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

/** Palette (CLAUDE.md look + circus reds). */
export const PAL = {
  red: 0xd9433b,
  redDark: 0xa8322c,
  cream: 0xfff4e0,
  gold: 0xffc94a,
  wood: 0x9a6a3e,
  woodDark: 0x6b4a2c,
  steel: 0x8d96a3,
  steelDark: 0x4a505b,
  sawdust: 0xe8c98e,
  ring: 0xc8664f,
  coral: 0xff7a6b,
  aqua: 0x5cc8d6,
  lilac: 0xb8a6e8,
  mint: 0x9ee0c8,
  butter: 0xffe39a,
  peach: 0xffb38a,
  navy: 0x2a3550,
  rope: 0x3b3f4a,
  net: 0x40485a,
  grass: 0x6f9a52,
  white: 0xf6f6f0,
};
