import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { BRIDGES } from './config';

const _m = new THREE.Matrix4();

/**
 * S08 · the falling / fallen bridge pieces: ONE BatchedMesh (a single multi-draw call) holding the real geometry of
 * every piece that left its chunk mesh (pavement, markings, parapets, fascia, piers: copied out of the chunk, in the
 * piece's own D03 frame), placed with D03's segment matrices. The root is a top-level group (core shifts it with the
 * floating origin; instance matrices are root-relative, rebased beyond 4 km). Hidden while nothing has fallen; one
 * hidden dummy instance keeps the program warm (`userData.warmup`: compiled in the boot warm frames).
 */
export class StandIns {
  readonly root = new THREE.Group();
  private batch: THREE.BatchedMesh | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private dummy = -1;
  /** live instance ids (rebase) */
  private live = new Set<number>();
  private maxVerts = 0;
  private maxInst = 0;

  constructor(private ctx: GameContext) {}

  get count(): number {
    return this.live.size;
  }

  init(): void {
    this.root.name = 'bridge-pieces';
    this.root.userData.perfOwner = 'bridges';
    this.ctx.engine.scene.add(this.root);
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.86, metalness: 0 });
    mat.name = 'bridge-pieces';
    this.mat = mat;
    this.maxVerts = Math.max(3000, BRIDGES.batchVerts | 0);
    this.maxInst = Math.max(16, BRIDGES.batchInstances | 0);
    const b = new THREE.BatchedMesh(this.maxInst, this.maxVerts, 0, mat);
    b.name = 'bridge-pieces';
    b.frustumCulled = false;
    b.perObjectFrustumCulled = true;
    b.sortObjects = false;
    b.castShadow = true;
    b.receiveShadow = true;
    b.userData.warmup = true;
    b.userData.perfOwner = 'bridges';
    // a degenerate dummy (same attribute set as the pieces) far below: the program exists before the first fall
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0.01, 0, 0, 0, 0, 0.01]), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9).fill(1), 3));
    const gid = b.addGeometry(g);
    g.dispose();
    this.dummy = b.addInstance(gid);
    b.setMatrixAt(this.dummy, _m.makeTranslation(0, -900, 0));
    b.visible = false;
    this.root.add(b);
    this.batch = b;
  }

  /** A piece's geometry (non-indexed position / normal / color, in its segment frame) → an instance (null = full). */
  add(geo: THREE.BufferGeometry): { geoId: number; inst: number } | null {
    const b = this.batch;
    if (!b) return null;
    const nv = geo.getAttribute('position').count;
    let geoId = -1;
    for (let attempt = 0; attempt < 3 && geoId < 0; attempt++) {
      try {
        geoId = b.addGeometry(geo);
      } catch {
        // full: repack the freed ranges first, then grow
        if (attempt === 0) b.optimize();
        else {
          try {
            this.maxVerts = Math.max(this.maxVerts * 2, this.maxVerts + nv * 2);
            b.setGeometrySize(this.maxVerts, 0);
          } catch (err) {
            reportError('[bridges] piece batch grow failed', err);
            return null;
          }
        }
      }
    }
    if (geoId < 0) return null;
    let inst = -1;
    try {
      inst = b.addInstance(geoId);
    } catch {
      try {
        this.maxInst *= 2;
        b.setInstanceCount(this.maxInst);
        inst = b.addInstance(geoId);
      } catch (err) {
        reportError('[bridges] piece batch instances failed', err);
        b.deleteGeometry(geoId);
        return null;
      }
    }
    this.live.add(inst);
    b.visible = true;
    return { geoId, inst };
  }

  /** Instance pose = D03's LOCAL segment frame (root-relative). */
  setMatrix(inst: number, m: THREE.Matrix4): void {
    const b = this.batch;
    if (!b || inst < 0) return;
    _m.copy(m);
    const rp = this.root.position;
    _m.elements[12] -= rp.x;
    _m.elements[13] -= rp.y;
    _m.elements[14] -= rp.z;
    b.setMatrixAt(inst, _m);
  }

  remove(geoId: number, inst: number): void {
    const b = this.batch;
    if (!b) return;
    try {
      if (inst >= 0) {
        b.deleteInstance(inst);
        this.live.delete(inst);
      }
      if (geoId >= 0) b.deleteGeometry(geoId);
    } catch (err) {
      reportError('[bridges] piece remove failed', err);
    }
    if (this.live.size === 0) b.visible = false;
  }

  /** Floating origin: the root drifts with every shift; past 4 km fold its offset into the instances. */
  update(): void {
    const b = this.batch;
    const rp = this.root.position;
    if (!b || (Math.abs(rp.x) < 4000 && Math.abs(rp.z) < 4000)) return;
    for (const id of this.live) this.rebase(b, id, rp);
    this.rebase(b, this.dummy, rp);
    rp.set(0, 0, 0);
  }

  private rebase(b: THREE.BatchedMesh, id: number, rp: THREE.Vector3): void {
    if (id < 0) return;
    b.getMatrixAt(id, _m);
    _m.elements[12] += rp.x;
    _m.elements[13] += rp.y;
    _m.elements[14] += rp.z;
    b.setMatrixAt(id, _m);
  }

  dispose(): void {
    this.batch?.dispose();
    this.batch?.removeFromParent();
    this.batch = null;
    this.mat?.dispose();
    this.mat = null;
    this.live.clear();
    this.root.removeFromParent();
  }
}
