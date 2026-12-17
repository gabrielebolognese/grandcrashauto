import * as THREE from 'three';

/**
 * B05 · a tiny merged-geometry builder (vertex colours, flat normals): boxes, cylinders, wedges in a local frame,
 * optionally yawed. One BufferGeometry per build (non-indexed, `position` / `normal` / `color`), for `vc.flat`.
 */
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();

export class GeoKit {
  private pos: number[] = [];
  private nor: number[] = [];
  private col: number[] = [];

  get empty(): boolean {
    return this.pos.length === 0;
  }

  private add(g: THREE.BufferGeometry, color: number, x: number, y: number, z: number, rx: number, ry: number, rz: number, shade = true): void {
    let geo = g;
    if (geo.index) {
      const ng = geo.toNonIndexed();
      geo.dispose();
      geo = ng;
    }
    _e.set(rx, ry, rz);
    _q.setFromEuler(_e);
    _m.compose(_v.set(x, y, z), _q, _s.set(1, 1, 1));
    geo.applyMatrix4(_m);
    geo.computeVertexNormals();
    const P = geo.getAttribute('position') as THREE.BufferAttribute;
    const N = geo.getAttribute('normal') as THREE.BufferAttribute;
    _c.set(color);
    for (let i = 0; i < P.count; i++) {
      this.pos.push(P.getX(i), P.getY(i), P.getZ(i));
      this.nor.push(N.getX(i), N.getY(i), N.getZ(i));
      const k = shade ? 0.88 + 0.12 * (N.getY(i) * 0.5 + 0.5) : 1;
      this.col.push(_c.r * k, _c.g * k, _c.b * k);
    }
    geo.dispose();
  }

  /** Box centred at (x, y, z), size (sx, sy, sz), yawed. */
  box(x: number, y: number, z: number, sx: number, sy: number, sz: number, color: number, yaw = 0, pitch = 0, roll = 0): this {
    this.add(new THREE.BoxGeometry(sx, sy, sz), color, x, y, z, pitch, yaw, roll);
    return this;
  }

  /** Vertical cylinder with its BASE at (x, y, z). */
  cyl(x: number, y: number, z: number, rTop: number, rBot: number, h: number, color: number, seg = 8, rx = 0, rz = 0): this {
    const g = new THREE.CylinderGeometry(rTop, rBot, h, seg, 1);
    g.translate(0, h / 2, 0);
    this.add(g, color, x, y, z, rx, 0, rz);
    return this;
  }

  /** Horizontal cylinder along local X, centred at (x, y, z), yawed. */
  tube(x: number, y: number, z: number, r: number, len: number, color: number, yaw = 0, seg = 8): this {
    const g = new THREE.CylinderGeometry(r, r, len, seg, 1);
    g.rotateZ(Math.PI / 2);
    this.add(g, color, x, y, z, 0, yaw, 0);
    return this;
  }

  /** A beam from a to b (square section `w`). */
  beam(ax: number, ay: number, az: number, bx: number, by: number, bz: number, w: number, color: number): this {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const g = new THREE.BoxGeometry(w, L, w);
    _v.set(dx / L, dy / L, dz / L);
    _q.setFromUnitVectors(new THREE.Vector3(0, 1, 0), _v);
    _m.compose(_s.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), _q, new THREE.Vector3(1, 1, 1));
    g.applyMatrix4(_m);
    this.add(g, color, 0, 0, 0, 0, 0, 0);
    return this;
  }

  sphere(x: number, y: number, z: number, r: number, color: number, detail = 1): this {
    this.add(new THREE.IcosahedronGeometry(r, detail), color, x, y, z, 0, 0, 0);
    return this;
  }

  /** The merged geometry (the kit is emptied). */
  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    this.pos = [];
    this.nor = [];
    this.col = [];
    return g;
  }
}
