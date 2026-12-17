import type RAPIER_T from '@dimforge/rapier3d-compat';
import { RAPIER } from '../../core/Physics';

/**
 * T2-N10 · the generic path: any Rapier body's colliders, scaled about the body origin. Captures the ORIGINAL shape +
 * offset + mass of every collider once (collider handles kept as plain numbers: Rapier handles are bit-cast f64s),
 * then `apply(s)` writes shape × s, offset × s, mass × s^massExp. Cuboid / ball / capsule / cylinder / cone (+ round
 * ones) use the in-place setters (no allocation); convex polyhedra get a new shape on a rebuild tick. Trimesh /
 * heightfield / compound / voxels = refused (capture returns null). Also answers the body's bounding radius and its
 * lowest point under the current rotation (bottom-anchored growth).
 */

const T = RAPIER.ShapeType;
const MAX_COLS = 24;

const _v = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _q = { x: 0, y: 0, z: 0, w: 1 } as RAPIER_T.Rotation;

export class GenericShape {
  readonly n: number;
  /** Collider handles (plain numbers). */
  private readonly h: number[] = [];
  private readonly type: number[] = [];
  /** Shape numbers: cuboid (hx, hy, hz); ball (r); capsule / cylinder / cone (hh, r); round radius in rr. */
  private readonly a: Float64Array;
  private readonly b: Float64Array;
  private readonly c: Float64Array;
  private readonly rr: Float64Array;
  private readonly ox: Float64Array;
  private readonly oy: Float64Array;
  private readonly oz: Float64Array;
  private readonly m0: Float64Array;
  private readonly verts: (Float32Array | null)[] = [];
  private readonly idx: (Uint32Array | null)[] = [];
  /** Scratch for convex rebuilds (one per collider, reused). */
  private readonly scratch: (Float32Array | null)[] = [];
  /** Bounding radius about the body origin at ×1 (m) and the total mass at ×1 (kg). */
  readonly radius0: number;
  readonly mass0: number;
  /** The scale the colliders carry now. */
  applied = 1;

  private constructor(cols: RAPIER_T.Collider[]) {
    const n = cols.length;
    this.n = n;
    this.a = new Float64Array(n);
    this.b = new Float64Array(n);
    this.c = new Float64Array(n);
    this.rr = new Float64Array(n);
    this.ox = new Float64Array(n);
    this.oy = new Float64Array(n);
    this.oz = new Float64Array(n);
    this.m0 = new Float64Array(n);
    let rad = 0.3;
    let mass = 0;
    for (let i = 0; i < n; i++) {
      const col = cols[i];
      const t = col.shapeType();
      this.h.push(col.handle);
      this.type.push(t);
      let br = 0;
      this.verts.push(null);
      this.idx.push(null);
      this.scratch.push(null);
      switch (t) {
        case T.Cuboid:
        case T.RoundCuboid: {
          const he = col.halfExtents(_v);
          this.a[i] = he?.x ?? 0.5;
          this.b[i] = he?.y ?? 0.5;
          this.c[i] = he?.z ?? 0.5;
          br = Math.sqrt(this.a[i] ** 2 + this.b[i] ** 2 + this.c[i] ** 2);
          break;
        }
        case T.Ball:
          this.a[i] = col.radius();
          br = this.a[i];
          break;
        case T.Capsule:
        case T.Cylinder:
        case T.Cone:
        case T.RoundCylinder:
        case T.RoundCone:
          this.a[i] = col.halfHeight();
          this.b[i] = col.radius();
          br = t === T.Capsule ? this.a[i] + this.b[i] : Math.sqrt(this.a[i] ** 2 + this.b[i] ** 2);
          break;
        case T.ConvexPolyhedron:
        case T.RoundConvexPolyhedron: {
          const v = col.vertices();
          const ix = col.indices();
          this.verts[i] = v ? new Float32Array(v) : null;
          this.idx[i] = ix ? new Uint32Array(ix) : null;
          this.scratch[i] = v ? new Float32Array(v.length) : null;
          if (v) for (let k = 0; k + 2 < v.length; k += 3) br = Math.max(br, Math.sqrt(v[k] * v[k] + v[k + 1] * v[k + 1] + v[k + 2] * v[k + 2]));
          break;
        }
        default:
          break;
      }
      if (t === T.RoundCuboid || t === T.RoundCylinder || t === T.RoundCone || t === T.RoundConvexPolyhedron) {
        this.rr[i] = col.roundRadius();
        br += this.rr[i];
      }
      const o = col.translationWrtParent(_v);
      this.ox[i] = o?.x ?? 0;
      this.oy[i] = o?.y ?? 0;
      this.oz[i] = o?.z ?? 0;
      this.m0[i] = col.mass();
      mass += this.m0[i];
      rad = Math.max(rad, Math.sqrt(this.ox[i] ** 2 + this.oy[i] ** 2 + this.oz[i] ** 2) + br);
    }
    this.radius0 = rad;
    this.mass0 = mass;
  }

  /** Read a body's colliders, or null when one of them can't be scaled (trimesh, heightfield, compound…). */
  static capture(body: RAPIER_T.RigidBody): GenericShape | null {
    const n = body.numColliders();
    if (n < 1 || n > MAX_COLS) return null;
    const cols: RAPIER_T.Collider[] = [];
    for (let i = 0; i < n; i++) {
      const c = body.collider(i);
      if (!c) return null;
      const t = c.shapeType();
      const ok =
        t === T.Cuboid || t === T.RoundCuboid || t === T.Ball || t === T.Capsule || t === T.Cylinder || t === T.Cone ||
        t === T.RoundCylinder || t === T.RoundCone || t === T.ConvexPolyhedron || t === T.RoundConvexPolyhedron;
      if (!ok) return null;
      cols.push(c);
    }
    return new GenericShape(cols);
  }

  /** Are the captured colliders all still there (and on this body)? */
  valid(world: RAPIER_T.World, body: RAPIER_T.RigidBody): boolean {
    if (body.numColliders() !== this.n) return false;
    for (let i = 0; i < this.n; i++) {
      const c = world.getCollider(this.h[i]);
      if (!c) return false;
      const p = c.parent();
      if (!p || p.handle !== body.handle) return false;
    }
    return true;
  }

  /** Write the colliders at scale s (× the captured ones). Returns false when a collider went away. */
  apply(world: RAPIER_T.World, s: number, massExp: number, minMass: number): boolean {
    let ok = true;
    const mk = Math.pow(s, massExp);
    const minEach = minMass / Math.max(1, this.n);
    for (let i = 0; i < this.n; i++) {
      const col = world.getCollider(this.h[i]);
      if (!col) {
        ok = false;
        continue;
      }
      try {
        const t = this.type[i];
        switch (t) {
          case T.Cuboid:
          case T.RoundCuboid:
            _v.x = this.a[i] * s;
            _v.y = this.b[i] * s;
            _v.z = this.c[i] * s;
            col.setHalfExtents(_v);
            break;
          case T.Ball:
            col.setRadius(this.a[i] * s);
            break;
          case T.Capsule:
          case T.Cylinder:
          case T.Cone:
          case T.RoundCylinder:
          case T.RoundCone:
            col.setHalfHeight(this.a[i] * s);
            col.setRadius(this.b[i] * s);
            break;
          case T.ConvexPolyhedron:
          case T.RoundConvexPolyhedron: {
            const v = this.verts[i];
            const out = this.scratch[i];
            if (v && out) {
              for (let k = 0; k < v.length; k++) out[k] = v[k] * s;
              const shape = t === T.ConvexPolyhedron
                ? new RAPIER.ConvexPolyhedron(out, this.idx[i])
                : new RAPIER.RoundConvexPolyhedron(out, this.idx[i], this.rr[i] * s);
              col.setShape(shape);
            }
            break;
          }
          default:
            break;
        }
        if (this.rr[i] > 0 && t !== T.RoundConvexPolyhedron) col.setRoundRadius(this.rr[i] * s);
        _v.x = this.ox[i] * s;
        _v.y = this.oy[i] * s;
        _v.z = this.oz[i] * s;
        col.setTranslationWrtParent(_v);
        if (this.m0[i] > 0) col.setMass(Math.max(minEach, this.m0[i] * mk));
      } catch {
        ok = false;
      }
    }
    this.applied = s;
    return ok;
  }

  /** The originals back (shape, offset, mass). */
  restore(world: RAPIER_T.World): void {
    if (this.applied === 1) return;
    this.apply(world, 1, 1, 0);
    for (let i = 0; i < this.n; i++) {
      const col = world.getCollider(this.h[i]);
      if (col && this.m0[i] > 0) {
        try {
          col.setMass(this.m0[i]);
        } catch {
          /* gone */
        }
      }
    }
    this.applied = 1;
  }

  /** The lowest point of the colliders at ×1 relative to the body origin (≤ 0), for the body's CURRENT rotation. */
  lowest1(body: RAPIER_T.RigidBody): number {
    const q = body.rotation(_q);
    // rotation matrix row 1 (world y of the local axes)
    const x = q.x, y = q.y, z = q.z, w = q.w;
    const r10 = 2 * (x * y + w * z);
    const r11 = 1 - 2 * (x * x + z * z);
    const r12 = 2 * (y * z - w * x);
    let low = 0;
    for (let i = 0; i < this.n; i++) {
      const cy = r10 * this.ox[i] + r11 * this.oy[i] + r12 * this.oz[i];
      let ext = 0;
      switch (this.type[i]) {
        case T.Cuboid:
        case T.RoundCuboid:
          ext = Math.abs(r10) * this.a[i] + Math.abs(r11) * this.b[i] + Math.abs(r12) * this.c[i];
          break;
        case T.Ball:
          ext = this.a[i];
          break;
        case T.Capsule:
          ext = Math.abs(r11) * this.a[i] + this.b[i];
          break;
        case T.Cylinder:
        case T.Cone:
        case T.RoundCylinder:
        case T.RoundCone:
          ext = Math.abs(r11) * this.a[i] + Math.sqrt(Math.max(0, 1 - r11 * r11)) * this.b[i];
          break;
        default: {
          const v = this.verts[i];
          let m = 0;
          if (v) for (let k = 0; k + 2 < v.length; k += 3) m = Math.min(m, r10 * v[k] + r11 * v[k + 1] + r12 * v[k + 2]);
          ext = -m;
          break;
        }
      }
      low = Math.min(low, cy - ext - this.rr[i]);
    }
    return low;
  }
}
