import * as THREE from 'three';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';

/**
 * B10 · A tiny instanced-structure kit (the riverboat, the bayou village): every piece is a unit cube or an 8-sided
 * cylinder instance (shared ic.flat material: 2 draw calls per structure), planned in the structure's own frame
 * (x right, y up, z front), optionally grouped in D03 segments (`write` contract of src/features/collapse/types.ts).
 * The frame = the site's LOCAL position + a rotation; meshes are top-level (core shifts them), `shift` keeps the frame.
 */

export interface KitInst {
  mesh: 0 | 1;
  id: number;
  /** Frame-space transform (position, rotation, scale = size). */
  m: THREE.Matrix4;
  seg: number;
  color: number;
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  /** Free tag for the owner (house index, plank segment…). */
  tag: number;
}

const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();

let CUBE: THREE.BoxGeometry | null = null;
let CYL: THREE.CylinderGeometry | null = null;
export const kitCube = () => (CUBE ??= new THREE.BoxGeometry(1, 1, 1));
export const kitCyl = () => (CYL ??= new THREE.CylinderGeometry(0.5, 0.5, 1, 8));

export class Kit {
  readonly insts: KitInst[] = [];
  nCube = 0;
  nCyl = 0;
  readonly segC: THREE.Vector3[] = [];
  readonly segH: THREE.Vector3[] = [];
  readonly segIds: number[][] = [];
  /** Instance matrices relative to their segment centre (frame space), or the frame-space matrix. */
  readonly local: THREE.Matrix4[] = [];
  gone: Uint8Array = new Uint8Array(0);
  cubes: THREE.InstancedMesh | null = null;
  cyls: THREE.InstancedMesh | null = null;
  /** Frame rotation (no translation) and the frame origin (LOCAL world). */
  readonly rot = new THREE.Matrix4();
  readonly rotQ = new THREE.Quaternion();
  readonly origin = new THREE.Vector3();

  constructor(
    private ctx: GameContext,
    readonly owner: string,
  ) {}

  add(mesh: 0 | 1, seg: number, x: number, y: number, z: number, sx: number, sy: number, sz: number, color: number, rx = 0, ry = 0, rz = 0, tag = -1): number {
    const m = new THREE.Matrix4();
    _q.setFromEuler(_e.set(rx, ry, rz));
    m.compose(_v.set(x, y, z), _q, _s.set(sx, sy, sz));
    const id = mesh ? this.nCyl++ : this.nCube++;
    this.insts.push({ mesh, id, m, seg, color, x, y, z, sx, sy, sz, tag });
    return this.insts.length - 1;
  }

  /** A raw frame-space matrix (wires, odd orientations). */
  addMatrix(mesh: 0 | 1, seg: number, m: THREE.Matrix4, color: number, tag = -1): number {
    const p = new THREE.Vector3();
    const s = new THREE.Vector3();
    m.decompose(p, _q, s);
    const id = mesh ? this.nCyl++ : this.nCube++;
    this.insts.push({ mesh, id, m, seg, color, x: p.x, y: p.y, z: p.z, sx: s.x, sy: s.y, sz: s.z, tag });
    return this.insts.length - 1;
  }

  segBox(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number): number {
    this.segC.push(new THREE.Vector3(cx, cy, cz));
    this.segH.push(new THREE.Vector3(hx, hy, hz));
    return this.segC.length - 1;
  }

  /** Frame → LOCAL world point. */
  toWorld(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x, y, z).applyMatrix4(this.rot).add(this.origin);
  }

  /** LOCAL world → frame point. */
  toFrame(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    out.copy(p).sub(this.origin);
    _q.copy(this.rotQ).invert();
    return out.applyQuaternion(_q);
  }

  /** Create the two instanced meshes (after planning) and add them to the scene. */
  build(castShadow = true): void {
    const ctx = this.ctx;
    const nSeg = this.segC.length;
    for (let s = this.segIds.length; s < nSeg; s++) this.segIds.push([]);
    for (let i = 0; i < this.insts.length; i++) {
      const it = this.insts[i];
      if (it.seg >= 0) {
        this.segIds[it.seg].push(i);
        const c = this.segC[it.seg];
        this.local.push(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z).multiply(it.m));
      } else this.local.push(it.m);
    }
    this.gone = new Uint8Array(this.insts.length);
    const mk = (geo: THREE.BufferGeometry, n: number): THREE.InstancedMesh => {
      const m = new THREE.InstancedMesh(geo, libMaterial('ic.flat', ctx), Math.max(1, n));
      m.userData.owner = this.owner;
      m.castShadow = castShadow;
      m.receiveShadow = true;
      m.count = n;
      m.position.copy(this.origin);
      return m;
    };
    this.cubes = mk(kitCube(), this.nCube);
    this.cyls = mk(kitCyl(), this.nCyl);
    for (const it of this.insts) {
      const mesh = it.mesh ? this.cyls : this.cubes;
      _m.multiplyMatrices(this.rot, it.m);
      mesh.setMatrixAt(it.id, _m);
      mesh.setColorAt(it.id, _c.setHex(it.color));
    }
    for (const mesh of [this.cubes, this.cyls]) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      ctx.engine.scene.add(mesh);
    }
  }

  /** D03 write contract: m = the segment frame in LOCAL world (null = hide). */
  writeSeg(i: number, m: THREE.Matrix4 | null): void {
    const ids = this.segIds[i];
    if (!ids || !this.cubes || !this.cyls) return;
    const P = this.cubes.position;
    for (const k of ids) {
      const it = this.insts[k];
      const mesh = it.mesh ? this.cyls : this.cubes;
      if (!m || this.gone[k]) {
        mesh.setMatrixAt(it.id, ZERO);
        continue;
      }
      _m.multiplyMatrices(m, this.local[k]);
      _m.elements[12] -= P.x;
      _m.elements[13] -= P.y;
      _m.elements[14] -= P.z;
      mesh.setMatrixAt(it.id, _m);
    }
    this.cubes.instanceMatrix.needsUpdate = true;
    this.cyls.instanceMatrix.needsUpdate = true;
    // a falling piece leaves the bounding sphere: never cull a moving structure
    this.cubes.frustumCulled = false;
    this.cyls.frustumCulled = false;
  }

  /** Hide one instance for good (until restore). */
  hide(k: number): void {
    const it = this.insts[k];
    if (!it || !this.cubes || !this.cyls) return;
    this.gone[k] = 1;
    const mesh = it.mesh ? this.cyls : this.cubes;
    mesh.setMatrixAt(it.id, ZERO);
    mesh.instanceMatrix.needsUpdate = true;
  }

  /** Place one instance with a LOCAL-world matrix (planks thrown by the owner). */
  setWorld(k: number, m: THREE.Matrix4): void {
    const it = this.insts[k];
    if (!it || !this.cubes || !this.cyls) return;
    const mesh = it.mesh ? this.cyls : this.cubes;
    _m.copy(m);
    _m.elements[12] -= mesh.position.x;
    _m.elements[13] -= mesh.position.y;
    _m.elements[14] -= mesh.position.z;
    mesh.setMatrixAt(it.id, _m);
    mesh.instanceMatrix.needsUpdate = true;
  }

  /** An instance's LOCAL world matrix at rest. */
  restMatrix(k: number, out: THREE.Matrix4): THREE.Matrix4 {
    out.multiplyMatrices(this.rot, this.insts[k].m);
    out.elements[12] += this.origin.x;
    out.elements[13] += this.origin.y;
    out.elements[14] += this.origin.z;
    return out;
  }

  /** Everything back at rest. */
  restoreAll(): void {
    if (!this.cubes || !this.cyls) return;
    this.gone.fill(0);
    for (const it of this.insts) {
      const mesh = it.mesh ? this.cyls : this.cubes;
      _m.multiplyMatrices(this.rot, it.m);
      mesh.setMatrixAt(it.id, _m);
    }
    this.cubes.instanceMatrix.needsUpdate = true;
    this.cyls.instanceMatrix.needsUpdate = true;
    this.cubes.frustumCulled = true;
    this.cyls.frustumCulled = true;
  }

  /** Floating origin: meshes are top-level (core shifted them); the frame origin is ours. */
  shift(dx: number, dz: number): void {
    this.origin.x -= dx;
    this.origin.z -= dz;
  }

  setHidden(on: boolean): void {
    if (this.cubes) this.cubes.visible = !on;
    if (this.cyls) this.cyls.visible = !on;
  }

  dispose(): void {
    for (const m of [this.cubes, this.cyls]) {
      if (!m) continue;
      m.removeFromParent();
      m.dispose();
    }
    this.cubes = null;
    this.cyls = null;
  }
}
