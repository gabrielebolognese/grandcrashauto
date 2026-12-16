import * as THREE from 'three';

/**
 * V01 · Merged-geometry builder for generated vehicles: a copy of props' GeoBuilder 'car' mode that also bakes the part
 * bit and a personality-quirk mask. Output attributes (non-indexed triangles):
 *  - position, normal, color (vec3, linear; baked colours of non-paint parts)
 *  - aVeh (vec3): x = paintMask (1 paint, 0.5 glass, 0.25 lamp lens: warm-white front / red rear / amber / blue,
 *    0 other), y = part bit index (types.ts PART), z = quirk mask (0 = always shown, else shown when the instance has
 *    one of these QUIRK bits).
 * `triColor` recolours whole triangles from their centroid + face normal (the dark "cavity" under doors / hood / trunk).
 * Also tracks per-part bounds (local) for detached-part bodies.
 */

export interface VehPartOpts {
  paint?: number;
  part: number;
  quirk?: number;
  /** Recompute flat normals after transform. */
  flat?: boolean;
  /** Per-triangle colour override: return a colour (hex) or null to keep the part colour. */
  triColor?: (cx: number, cy: number, cz: number, nx: number, ny: number, nz: number) => number | null;
  /** Ground ambient-occlusion darkening applies (default true). */
  ao?: boolean;
}

const _c = new THREE.Color();
const _base = new THREE.Color();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _n = new THREE.Vector3();

export class VehGeoBuilder {
  private pos: number[] = [];
  private nrm: number[] = [];
  private col: number[] = [];
  private veh: number[] = [];
  private tri = 0;
  /** Per part bit: min xyz, max xyz (local). */
  readonly partMin: Float32Array = new Float32Array(16 * 3).fill(Infinity);
  readonly partMax: Float32Array = new Float32Array(16 * 3).fill(-Infinity);

  constructor(private ao = 0.25, private aoStrength = 0.22) {}

  get triangles(): number {
    return this.tri;
  }

  add(geo: THREE.BufferGeometry, color: THREE.ColorRepresentation, opts: VehPartOpts, m?: THREE.Matrix4): this {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    if (m) g.applyMatrix4(m);
    const mirrored = !!m && m.determinant() < 0;
    if (opts.flat || !g.getAttribute('normal')) {
      g.deleteAttribute('normal');
      g.computeVertexNormals();
    }
    const p = g.getAttribute('position') as THREE.BufferAttribute;
    const n = g.getAttribute('normal') as THREE.BufferAttribute;
    _base.set(color);
    const paint = opts.paint ?? 0;
    const part = opts.part;
    const quirk = opts.quirk ?? 0;
    const useAo = opts.ao !== false && this.ao > 0;
    const pm = part * 3;
    for (let t = 0; t + 2 < p.count; t += 3) {
      this.tri++;
      let override: number | null = null;
      if (opts.triColor) {
        const cx = (p.getX(t) + p.getX(t + 1) + p.getX(t + 2)) / 3;
        const cy = (p.getY(t) + p.getY(t + 1) + p.getY(t + 2)) / 3;
        const cz = (p.getZ(t) + p.getZ(t + 1) + p.getZ(t + 2)) / 3;
        _a.set(p.getX(t + 1) - p.getX(t), p.getY(t + 1) - p.getY(t), p.getZ(t + 1) - p.getZ(t));
        _b.set(p.getX(t + 2) - p.getX(t), p.getY(t + 2) - p.getY(t), p.getZ(t + 2) - p.getZ(t));
        _n.crossVectors(_a, _b);
        if (mirrored) _n.negate();
        const l = _n.length() || 1;
        override = opts.triColor(cx, cy, cz, _n.x / l, _n.y / l, _n.z / l);
      }
      for (let k = 0; k < 3; k++) {
        const i = mirrored ? t + 2 - k : t + k;
        const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
        this.pos.push(x, y, z);
        this.nrm.push(n.getX(i), n.getY(i), n.getZ(i));
        if (override !== null) _c.setHex(override);
        else _c.copy(_base);
        const shade = useAo && y < this.ao ? 1 - this.aoStrength * (1 - Math.max(0, y) / this.ao) : 1;
        this.col.push(_c.r * shade, _c.g * shade, _c.b * shade);
        // a recoloured (cavity) triangle is never paint
        this.veh.push(override !== null ? 0 : paint, part, quirk);
        if (x < this.partMin[pm]) this.partMin[pm] = x;
        if (y < this.partMin[pm + 1]) this.partMin[pm + 1] = y;
        if (z < this.partMin[pm + 2]) this.partMin[pm + 2] = z;
        if (x > this.partMax[pm]) this.partMax[pm] = x;
        if (y > this.partMax[pm + 1]) this.partMax[pm + 1] = y;
        if (z > this.partMax[pm + 2]) this.partMax[pm + 2] = z;
      }
    }
    g.dispose();
    return this;
  }

  /** V03: like add() but the colours come from the geometry's own `color` attribute (striped mixer drum). */
  addColored(geo: THREE.BufferGeometry, opts: VehPartOpts, m?: THREE.Matrix4): this {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    if (m) g.applyMatrix4(m);
    const mirrored = !!m && m.determinant() < 0;
    if (opts.flat || !g.getAttribute('normal')) {
      g.deleteAttribute('normal');
      g.computeVertexNormals();
    }
    const p = g.getAttribute('position') as THREE.BufferAttribute;
    const n = g.getAttribute('normal') as THREE.BufferAttribute;
    const c = g.getAttribute('color') as THREE.BufferAttribute | undefined;
    const paint = opts.paint ?? 0;
    const pm = opts.part * 3;
    for (let t = 0; t + 2 < p.count; t += 3) {
      this.tri++;
      for (let k = 0; k < 3; k++) {
        const i = mirrored ? t + 2 - k : t + k;
        const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
        this.pos.push(x, y, z);
        this.nrm.push(n.getX(i), n.getY(i), n.getZ(i));
        if (c) this.col.push(c.getX(i), c.getY(i), c.getZ(i));
        else this.col.push(1, 1, 1);
        this.veh.push(paint, opts.part, opts.quirk ?? 0);
        this.bound(pm, x, y, z);
      }
    }
    g.dispose();
    return this;
  }

  /** V03: append a geometry already in this layout (position, normal, color, aVeh; non-indexed). */
  addRaw(g: THREE.BufferGeometry): this {
    const p = g.getAttribute('position') as THREE.BufferAttribute;
    const n = g.getAttribute('normal') as THREE.BufferAttribute;
    const c = g.getAttribute('color') as THREE.BufferAttribute;
    const v = g.getAttribute('aVeh') as THREE.BufferAttribute;
    if (!p || !n || !c || !v) return this;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      this.pos.push(x, y, z);
      this.nrm.push(n.getX(i), n.getY(i), n.getZ(i));
      this.col.push(c.getX(i), c.getY(i), c.getZ(i));
      this.veh.push(v.getX(i), v.getY(i), v.getZ(i));
      this.bound(Math.round(v.getY(i)) * 3, x, y, z);
    }
    this.tri += Math.floor(p.count / 3);
    return this;
  }

  private bound(pm: number, x: number, y: number, z: number): void {
    if (x < this.partMin[pm]) this.partMin[pm] = x;
    if (y < this.partMin[pm + 1]) this.partMin[pm + 1] = y;
    if (z < this.partMin[pm + 2]) this.partMin[pm + 2] = z;
    if (x > this.partMax[pm]) this.partMax[pm] = x;
    if (y > this.partMax[pm + 1]) this.partMax[pm + 1] = y;
    if (z > this.partMax[pm + 2]) this.partMax[pm + 2] = z;
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aVeh', new THREE.Float32BufferAttribute(this.veh, 3));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}

/** Matrix from translation, Euler (XYZ) and scale (NEW matrix: build-time only). */
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
export function M(x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1): THREE.Matrix4 {
  _e.set(rx, ry, rz, 'XYZ');
  _q.setFromEuler(_e);
  return new THREE.Matrix4().compose(_v.set(x, y, z), _q, _s.set(sx, sy, sz));
}

/** Matrix mapping a unit +Y part (height 1, centred) onto the segment a→b, `thick` scaling X/Z. */
const _up = new THREE.Vector3(0, 1, 0);
export function seg(ax: number, ay: number, az: number, bx: number, by: number, bz: number, tx = 1, tz = tx): THREE.Matrix4 {
  const d = _v.set(bx - ax, by - ay, bz - az);
  const len = d.length() || 1e-4;
  d.multiplyScalar(1 / len);
  _q.setFromUnitVectors(_up, d);
  return new THREE.Matrix4().compose(new THREE.Vector3((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), _q, _s.set(tx, len, tz));
}
