import * as THREE from 'three';

/**
 * O03 · Geometry helpers: a Painter collects flat-shaded, vertex-coloured primitives into ONE non-indexed geometry
 * (position + normal + color: the attribute set every egg batch shares), and EggBatch = up to three BatchedMeshes
 * (matte / gold / glow) whose "parts" are instances that move together (1 draw call per material).
 * Build-time only: allocations here are fine, nothing runs per frame but `EggBatch.setMatrix`.
 */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _c = new THREE.Color();
const _e = new THREE.Euler();
const _xv = new THREE.Vector3();

export type ColorFn = (x: number, y: number, z: number) => number;

export class Painter {
  pos: number[] = [];
  col: number[] = [];
  /** Extra transform applied AFTER colouring (colour functions see the primitive's own frame): sub-model placement. */
  xf: THREE.Matrix4 | null = null;

  get empty(): boolean {
    return this.pos.length === 0;
  }

  /** Append a geometry (any three primitive) with a matrix and a colour (hex or per-vertex function, world coords). */
  add(g: THREE.BufferGeometry, m: THREE.Matrix4 | null, color: number | ColorFn): this {
    const src = g.index ? g.toNonIndexed() : g;
    if (m) src.applyMatrix4(m);
    const p = src.getAttribute('position') as THREE.BufferAttribute;
    const fixed = typeof color === 'number' ? _c.setHex(color).convertSRGBToLinear() : null;
    let fr = fixed ? fixed.r : 0;
    let fg = fixed ? fixed.g : 0;
    let fb = fixed ? fixed.b : 0;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i);
      const y = p.getY(i);
      const z = p.getZ(i);
      if (this.xf) {
        _xv.set(x, y, z).applyMatrix4(this.xf);
        this.pos.push(_xv.x, _xv.y, _xv.z);
      } else this.pos.push(x, y, z);
      if (!fixed) {
        // per triangle: colour of its centroid (crisp flat facets)
        if (i % 3 === 0) {
          const k = Math.min(i + 2, p.count - 1);
          const cx = (x + p.getX(i + 1) + p.getX(k)) / 3;
          const cy = (y + p.getY(i + 1) + p.getY(k)) / 3;
          const cz = (z + p.getZ(i + 1) + p.getZ(k)) / 3;
          _c.setHex((color as ColorFn)(cx, cy, cz)).convertSRGBToLinear();
          fr = _c.r;
          fg = _c.g;
          fb = _c.b;
        }
      }
      this.col.push(fr, fg, fb);
    }
    if (src !== g) src.dispose();
    g.dispose();
    return this;
  }

  /** Raw triangles (x,y,z × 3 per tri) with one colour per triangle via fn, or a constant. */
  tris(xyz: ArrayLike<number>, color: number | ColorFn): this {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(xyz as ArrayLike<number>), 3));
    return this.add(g, null, color);
  }

  box(x: number, y: number, z: number, hx: number, hy: number, hz: number, color: number | ColorFn, ry = 0, rx = 0, rz = 0): this {
    return this.add(new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2), mat(x, y, z, rx, ry, rz), color);
  }

  /** Cylinder / cone along +Y, centred at (x, y, z). */
  cyl(x: number, y: number, z: number, rTop: number, rBot: number, h: number, seg: number, color: number | ColorFn, rx = 0, ry = 0, rz = 0): this {
    return this.add(new THREE.CylinderGeometry(rTop, rBot, h, seg, 1), mat(x, y, z, rx, ry, rz), color);
  }

  /** Ellipsoid. */
  ball(x: number, y: number, z: number, rx: number, ry: number, rz: number, w: number, h: number, color: number | ColorFn, ex = 0, ey = 0, ez = 0): this {
    const g = new THREE.SphereGeometry(1, w, h);
    _e.set(ex, ey, ez);
    _q.setFromEuler(_e);
    _m.compose(_p.set(x, y, z), _q, _s.set(rx, ry, rz));
    return this.add(g, _m, color);
  }

  torus(x: number, y: number, z: number, R: number, r: number, rs: number, ts: number, color: number | ColorFn, rx = Math.PI / 2, ry = 0, rz = 0): this {
    return this.add(new THREE.TorusGeometry(R, r, rs, ts), mat(x, y, z, rx, ry, rz), color);
  }

  /** Paint a sub-model at a transform (colours kept). */
  at(m: THREE.Matrix4, fn: (p: Painter) => void): this {
    const prev = this.xf;
    this.xf = prev ? prev.clone().multiply(m) : m;
    fn(this);
    this.xf = prev;
    return this;
  }

  /** Bake into a geometry (flat normals). `null` when empty. */
  build(): THREE.BufferGeometry | null {
    if (!this.pos.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.pos), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(this.col), 3));
    g.computeVertexNormals();
    g.computeBoundingBox();
    g.computeBoundingSphere();
    this.pos = [];
    this.col = [];
    return g;
  }
}

function mat(x: number, y: number, z: number, rx: number, ry: number, rz: number): THREE.Matrix4 {
  _e.set(rx, ry, rz, 'YXZ');
  _q.setFromEuler(_e);
  return _m.compose(_p.set(x, y, z), _q, _s.set(1, 1, 1));
}

/** Geometry for one part, per material (any may be null). */
export interface PartGeo {
  matte?: THREE.BufferGeometry | null;
  gold?: THREE.BufferGeometry | null;
  glow?: THREE.BufferGeometry | null;
}

const KEYS = ['matte', 'gold', 'glow'] as const;
type Key = (typeof KEYS)[number];

/**
 * Up to three BatchedMeshes (one per material) at an egg's anchor; parts = instances sharing one matrix (egg-root
 * frame: LOCAL position minus the root position). The root is a top-level scene child: core shifts it on origin moves.
 */
export class EggBatch {
  readonly meshes: Partial<Record<Key, THREE.BatchedMesh>> = {};
  /** part → instance id per material (−1 = none). */
  private ids: Int32Array[] = [];
  private visible: boolean[] = [];

  constructor(
    readonly owner: string,
    parts: PartGeo[],
    mats: Record<Key, THREE.Material>,
    shadows: boolean,
  ) {
    for (const k of KEYS) {
      let verts = 0;
      let count = 0;
      for (const p of parts) {
        const g = p[k];
        if (g) {
          verts += g.getAttribute('position').count;
          count++;
        }
      }
      if (!count) continue;
      const mesh = new THREE.BatchedMesh(count, verts, 0, mats[k]);
      mesh.name = `${owner}.${k}`;
      mesh.userData.owner = 'eggs';
      mesh.sortObjects = false;
      mesh.perObjectFrustumCulled = true;
      mesh.frustumCulled = false;
      mesh.castShadow = shadows && k !== 'glow';
      mesh.receiveShadow = k !== 'glow';
      this.meshes[k] = mesh;
    }
    for (let i = 0; i < parts.length; i++) {
      const ids = new Int32Array(3).fill(-1);
      KEYS.forEach((k, j) => {
        const g = parts[i][k];
        const mesh = this.meshes[k];
        if (!g || !mesh) return;
        const geo = mesh.addGeometry(g);
        ids[j] = mesh.addInstance(geo);
        g.dispose();
      });
      this.ids.push(ids);
      this.visible.push(true);
    }
  }

  get parts(): number {
    return this.ids.length;
  }

  addTo(scene: THREE.Object3D, x: number, y: number, z: number): void {
    for (const k of KEYS) {
      const m = this.meshes[k];
      if (!m) continue;
      m.position.set(x, y, z);
      m.updateMatrixWorld(true);
      scene.add(m);
    }
  }

  /** Root position (LOCAL; all meshes share it). */
  get root(): THREE.Vector3 {
    for (const k of KEYS) {
      const m = this.meshes[k];
      if (m) return m.position;
    }
    return _p.set(0, 0, 0);
  }

  setMatrix(part: number, m: THREE.Matrix4): void {
    const ids = this.ids[part];
    if (!ids) return;
    for (let j = 0; j < 3; j++) if (ids[j] >= 0) this.meshes[KEYS[j]]!.setMatrixAt(ids[j], m);
  }

  setVisible(part: number, on: boolean): void {
    const ids = this.ids[part];
    if (!ids || this.visible[part] === on) return;
    this.visible[part] = on;
    for (let j = 0; j < 3; j++) if (ids[j] >= 0) this.meshes[KEYS[j]]!.setVisibleAt(ids[j], on);
  }

  /** Glow parts: tint (multiplies the vertex colour; > 1 = brighter for bloom). */
  setGlow(part: number, r: number, g: number, b: number): void {
    const ids = this.ids[part];
    const m = this.meshes.glow;
    if (!ids || !m || ids[2] < 0) return;
    _c.setRGB(r, g, b);
    m.setColorAt(ids[2], _c);
  }

  dispose(): void {
    for (const k of KEYS) {
      const m = this.meshes[k];
      if (!m) continue;
      m.removeFromParent();
      m.dispose(); // its own geometry copies (materials are shared)
    }
  }
}
