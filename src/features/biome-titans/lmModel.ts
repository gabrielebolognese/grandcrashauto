import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { Geo } from '../../terrain/titans/mesh';

/**
 * B16-b · One built titan landmark (bridge, stump arena, Root Gate): ONE BatchedMesh (1 draw call, the titans'
 * material and program, shadows) with one instance per PART, one fixed body at the landmark's origin, and each part's
 * colliders. Parts can later be moved as a whole (destruction: `setPartMatrix`, colliders dropped / re-added by the
 * owner). Frame: the landmark's local frame (origin = its centre at its design level, world axes); the mesh and the
 * body are top-level (core shifts both with the floating origin).
 */

export type V3 = [number, number, number];

export type ColSpec =
  | { t: 'hull'; pts: Float32Array }
  | { t: 'tri'; verts: Float32Array; idx: Uint32Array }
  | { t: 'cap'; a: V3; b: V3; r: number }
  | { t: 'box'; c: V3; h: V3; yaw: number };

export interface PartSpec {
  name: string;
  geo: Geo;
  cols: ColSpec[];
  /** Collider tag: 'wood' (trunk, walls, roots) or 'road' (decks: asphalt). */
  tag: 'wood' | 'road';
}

export interface LmPart {
  spec: PartSpec;
  id: number;
  cols: RAPIER.Collider[];
  /** Instance matrix (landmark frame), identity at rest. */
  matrix: THREE.Matrix4;
  visible: boolean;
}

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);

export class LandmarkModel {
  readonly mesh: THREE.BatchedMesh;
  readonly body: RAPIER.RigidBody;
  readonly parts: LmPart[] = [];
  private readonly white = new THREE.Color(1, 1, 1);

  /** `origin` = LOCAL scene position of the landmark's origin (ABSOLUTE − ctx.origin.offset). */
  constructor(private ctx: GameContext, material: THREE.Material, origin: THREE.Vector3, specs: PartSpec[], name: string) {
    const geos = specs.map((s) => s.geo.toGeometry());
    let nv = 0;
    let ni = 0;
    for (const g of geos) {
      nv += g.getAttribute('position').count;
      ni += g.getIndex()!.count;
    }
    const mesh = new THREE.BatchedMesh(specs.length, Math.max(3, nv), Math.max(3, ni), material);
    mesh.name = `titans.landmark.${name}`;
    mesh.userData.owner = 'titans';
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.sortObjects = false;
    mesh.position.copy(origin);
    mesh.updateMatrix();
    this.mesh = mesh;
    this.body = ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(origin.x, origin.y, origin.z));
    for (let k = 0; k < specs.length; k++) {
      const gid = mesh.addGeometry(geos[k]);
      geos[k].dispose(); // copied into the batch
      const id = mesh.addInstance(gid);
      mesh.setColorAt(id, this.white);
      this.parts.push({ spec: specs[k], id, cols: [], matrix: new THREE.Matrix4(), visible: true });
    }
    // (colliders: the owner adds them part by part, `addColliders`, spread over frames)
    ctx.engine.scene.add(mesh);
  }

  /** Bodies of moving / fallen pieces (destruction): removed with the model. */
  readonly pieceBodies: RAPIER.RigidBody[] = [];

  /** (Re)create a part's colliders from its spec (rest pose, landmark frame), on the model's fixed body or on a
   * piece's own body (whose frame is the landmark frame moved rigidly). */
  addColliders(p: LmPart, body: RAPIER.RigidBody = this.body): void {
    const w = this.ctx.physics.world;
    const grp = groups(G.WORLD, G.ALL);
    for (const c of p.spec.cols) {
      const d = colliderDesc(c);
      if (!d) continue;
      d.setCollisionGroups(grp).setFriction(p.spec.tag === 'road' ? 1.0 : 0.9).setRestitution(0.05);
      try {
        const col = w.createCollider(d, body);
        this.ctx.physics.tag(col, p.spec.tag === 'road' ? { kind: 'road', material: 'asphalt' } : { kind: 'building', material: 'wood' });
        p.cols.push(col);
      } catch {
        /* a degenerate shape: skip it */
      }
    }
  }

  /** Drop a part's colliders (it starts to move / fall). */
  removeColliders(p: LmPart): void {
    const w = this.ctx.physics.world;
    for (const c of p.cols) if (c.isValid()) w.removeCollider(c, false);
    p.cols.length = 0;
  }

  /** Move a part (landmark frame). */
  setPartMatrix(p: LmPart, m: THREE.Matrix4): void {
    p.matrix.copy(m);
    this.mesh.setMatrixAt(p.id, m);
  }

  setPartVisible(p: LmPart, on: boolean): void {
    p.visible = on;
    this.mesh.setVisibleAt(p.id, on);
  }

  part(name: string): LmPart | undefined {
    return this.parts.find((p) => p.spec.name === name);
  }

  /** A body for a piece that moves as a whole (kinematic) or lies where it fell (fixed), at the landmark origin. */
  pieceBody(kinematic: boolean): RAPIER.RigidBody {
    const o = this.mesh.position;
    const desc = kinematic ? R.RigidBodyDesc.kinematicPositionBased() : R.RigidBodyDesc.fixed();
    const b = this.ctx.physics.world.createRigidBody(desc.setTranslation(o.x, o.y, o.z));
    this.pieceBodies.push(b);
    return b;
  }

  dispose(): void {
    const w = this.ctx.physics.world;
    for (const b of this.pieceBodies) if (b.isValid()) w.removeRigidBody(b);
    this.pieceBodies.length = 0;
    if (this.body.isValid()) w.removeRigidBody(this.body);
    for (const p of this.parts) p.cols.length = 0;
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}

/** A Rapier collider description from a spec (landmark frame = the body's frame). */
export function colliderDesc(c: ColSpec): RAPIER.ColliderDesc | null {
  if (c.t === 'hull') return R.ColliderDesc.convexHull(c.pts);
  if (c.t === 'tri') return R.ColliderDesc.trimesh(c.verts, c.idx, R.TriMeshFlags.FIX_INTERNAL_EDGES);
  if (c.t === 'box') {
    const y = c.yaw / 2;
    return R.ColliderDesc.cuboid(c.h[0], c.h[1], c.h[2]).setTranslation(c.c[0], c.c[1], c.c[2]).setRotation({ x: 0, y: Math.sin(y), z: 0, w: Math.cos(y) });
  }
  _v.set(c.b[0] - c.a[0], c.b[1] - c.a[1], c.b[2] - c.a[2]);
  const L = _v.length();
  if (!(L > 0.5) || !(c.r > 0.1)) return null;
  _q.setFromUnitVectors(UP, _v.multiplyScalar(1 / L));
  return R.ColliderDesc.capsule(Math.max(0.01, L / 2 - c.r * 0.5), c.r)
    .setTranslation((c.a[0] + c.b[0]) / 2, (c.a[1] + c.b[1]) / 2, (c.a[2] + c.b[2]) / 2)
    .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
}

/** Transform a Geo's positions + normals in place (a fallen pose baked into the geometry). */
export function transformGeo(g: Geo, m: THREE.Matrix4): void {
  const nm = new THREE.Matrix3().getNormalMatrix(m);
  const v = new THREE.Vector3();
  for (let i = 0; i < g.pos.length; i += 3) {
    v.set(g.pos[i], g.pos[i + 1], g.pos[i + 2]).applyMatrix4(m);
    g.pos[i] = v.x;
    g.pos[i + 1] = v.y;
    g.pos[i + 2] = v.z;
    v.set(g.nor[i], g.nor[i + 1], g.nor[i + 2]).applyMatrix3(nm).normalize();
    g.nor[i] = v.x;
    g.nor[i + 1] = v.y;
    g.nor[i + 2] = v.z;
  }
}

/** Points of a horizontal-ish frustum hull (12-gon rings at y0 / y1 of radius r0 / r1, titan frame) through `m`. */
export function frustumHull(y0: number, y1: number, r0: number, r1: number, m: THREE.Matrix4): Float32Array {
  const pts = new Float32Array(12 * 2 * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    v.set(Math.sin(a) * r0, y0, Math.cos(a) * r0).applyMatrix4(m);
    pts.set([v.x, v.y, v.z], i * 3);
    v.set(Math.sin(a) * r1, y1, Math.cos(a) * r1).applyMatrix4(m);
    pts.set([v.x, v.y, v.z], 36 + i * 3);
  }
  return pts;
}
