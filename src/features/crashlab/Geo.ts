import * as THREE from 'three';

/**
 * T6-N02 · a tiny flat-shaded box writer in the LAB frame (X = left of the rail, Y = height, Z = distance along the
 * rail). Boxes may be pitched about X (the rail grade) and yawed about Y. Non-indexed, 36 vertices per box, vertex
 * colours: everything static of a site goes into ONE geometry (1 draw).
 */
const _c = new THREE.Color();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _nm = new THREE.Matrix3();

// unit box corners per face (outward normal, 4 corners CCW seen from outside)
const FACES: [number[], number[][]][] = [
  [[1, 0, 0], [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]]],
  [[-1, 0, 0], [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]]],
  [[0, 1, 0], [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]]],
  [[0, -1, 0], [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]]],
  [[0, 0, 1], [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]],
  [[0, 0, -1], [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]]],
];

export class Geo {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];

  /** Box centre (x, y, z), half extents, colour; pitch about X, yaw about Y (rad); faces bit mask (default all). */
  box(x: number, y: number, z: number, hx: number, hy: number, hz: number, color: number, pitch = 0, yaw = 0, faces = 63, shadeTop = 1.06): this {
    _e.set(pitch, yaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    _m.compose(_p.set(x, y, z), _q, _s);
    _nm.getNormalMatrix(_m);
    _c.setHex(color);
    for (let f = 0; f < 6; f++) {
      if (!(faces & (1 << f))) continue;
      const [n, cs] = FACES[f];
      _n.set(n[0], n[1], n[2]).applyMatrix3(_nm).normalize();
      const k = f === 2 ? shadeTop : f === 3 ? 0.8 : 1;
      const order = [0, 1, 2, 0, 2, 3];
      for (const i of order) {
        const c = cs[i];
        _v.set(c[0] * hx, c[1] * hy, c[2] * hz).applyMatrix4(_m);
        this.pos.push(_v.x, _v.y, _v.z);
        this.nor.push(_n.x, _n.y, _n.z);
        this.col.push(Math.min(1, _c.r * k), Math.min(1, _c.g * k), Math.min(1, _c.b * k));
      }
    }
    return this;
  }

  /** A flat quad facing `normal` (one of ±X ±Y ±Z in the box frame): centre, half sizes on its two axes. */
  quadZ(x: number, y: number, z: number, hx: number, hy: number, facing: 1 | -1, color: number): this {
    // a 2D quad in the XY plane facing ±Z
    _c.setHex(color);
    const pts = facing > 0 ? [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]] : [[1, -1], [-1, -1], [-1, 1], [1, -1], [-1, 1], [1, 1]];
    for (const p of pts) {
      this.pos.push(x + p[0] * hx, y + p[1] * hy, z);
      this.nor.push(0, 0, facing);
      this.col.push(_c.r, _c.g, _c.b);
    }
    return this;
  }

  get count(): number {
    return this.pos.length / 3;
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
