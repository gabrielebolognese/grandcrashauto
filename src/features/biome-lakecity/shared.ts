import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { bulbGeometry } from './geom';
import type { LakeLayout } from './gen';
import { BULB_COLORS, type BulbKind, type ColBox } from './waterfront';

/**
 * B01 · What the marina, the harbour and the ferry share: the waterfront root (ABSOLUTE anchor; its top-level objects
 * are moved by the floating origin, so everything is stored RELATIVE to it), ONE BatchedMesh for every breakable /
 * moving piece (boats, masts, dock sections, tanks, containers, crane segments, the linkspan: one draw call), the
 * static merged mesh, the night bulbs (one InstancedMesh, brighter and bigger with distance at night), the shared
 * material and the collider helpers.
 */

export const _m4 = new THREE.Matrix4();
export const _q4 = new THREE.Quaternion();
export const _v3 = new THREE.Vector3();
export const _s3 = new THREE.Vector3(1, 1, 1);
export const _e3 = new THREE.Euler();
export const _c3 = new THREE.Color();
const ZERO_SCALE = new THREE.Matrix4().makeScale(0, 0, 0);

export class Shared {
  /** ABSOLUTE anchor of the waterfront. */
  readonly ax: number;
  readonly az: number;
  /** Positioned at the anchor (LOCAL), moved by core on origin shifts: read `.position` for root → local. */
  readonly root = new THREE.Object3D();
  readonly mat: THREE.MeshStandardMaterial;
  batch: THREE.BatchedMesh | null = null;
  private geoIds = new Map<string, number>();
  private pending: { name: string; geo: THREE.BufferGeometry }[] = [];
  bulbs: THREE.InstancedMesh | null = null;
  private bulbMat: THREE.MeshBasicMaterial;
  private bulbN = 0;
  private bulbPos: Float32Array;
  private bulbSize: Float32Array;
  private bulbCap: number;
  readonly objects: THREE.Object3D[] = [];
  readonly colliders: RAPIER_T.Collider[] = [];
  hidden = false;
  suspended = false;

  constructor(
    readonly ctx: GameContext,
    readonly L: LakeLayout,
    anchor: { x: number; z: number },
    bulbCap: number,
  ) {
    this.ax = anchor.x;
    this.az = anchor.z;
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.06 });
    this.mat.name = 'lakecity.mat';
    this.bulbMat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
    this.bulbMat.name = 'lakecity.bulbs';
    this.bulbCap = bulbCap;
    this.bulbPos = new Float32Array(bulbCap * 3);
    this.bulbSize = new Float32Array(bulbCap);
    const o = ctx.origin.offset;
    this.root.position.set(anchor.x - o.x, 0, anchor.z - o.z);
    this.root.name = 'lakecity.root';
    ctx.engine.scene.add(this.root); // a top-level empty: core moves it with the floating origin
  }

  /** LOCAL x / z of the root (core keeps root.position current through origin shifts). */
  get rx(): number {
    return this.root.position.x;
  }
  get rz(): number {
    return this.root.position.z;
  }

  /** Queue a geometry for the batch (before `buildBatch`). */
  addGeometry(name: string, geo: THREE.BufferGeometry): void {
    this.pending.push({ name, geo });
  }

  buildBatch(maxInstances: number): THREE.BatchedMesh {
    let verts = 0;
    for (const p of this.pending) verts += p.geo.getAttribute('position').count;
    const b = new THREE.BatchedMesh(maxInstances, verts, 0, this.mat);
    b.name = 'lakecity.batch';
    b.sortObjects = false;
    b.frustumCulled = false; // per-instance culling inside (instances fly far when cranes fall)
    for (const p of this.pending) {
      this.geoIds.set(p.name, b.addGeometry(p.geo));
      p.geo.dispose();
    }
    this.pending.length = 0;
    this.batch = b;
    this.addObject(b);
    return b;
  }

  geo(name: string): number {
    const id = this.geoIds.get(name);
    if (id === undefined) throw new Error(`[lakecity] no batch geometry ${name}`);
    return id;
  }

  /** A batch instance with a root-relative matrix. */
  instance(name: string, m: THREE.Matrix4, color?: number): number {
    const b = this.batch!;
    const id = b.addInstance(this.geo(name));
    b.setMatrixAt(id, m);
    b.setColorAt(id, _c3.set(color ?? 0xffffff));
    return id;
  }

  hide(id: number): void {
    this.batch?.setVisibleAt(id, false);
  }

  show(id: number): void {
    this.batch?.setVisibleAt(id, true);
  }

  /** Top-level object at the root position (moved by the floating origin). */
  addObject(o: THREE.Object3D): void {
    o.position.copy(this.root.position);
    o.userData.owner = 'lakecity';
    this.ctx.engine.scene.add(o);
    this.objects.push(o);
  }

  // ───────────────────────────── bulbs ─────────────────────────────
  buildBulbs(): void {
    const m = new THREE.InstancedMesh(bulbGeometry(), this.bulbMat, this.bulbCap);
    m.name = 'lakecity.bulbs';
    m.frustumCulled = false;
    m.count = 0;
    for (let i = 0; i < this.bulbCap; i++) m.setMatrixAt(i, ZERO_SCALE);
    this.bulbs = m;
    this.addObject(m);
  }

  /** Allocate a bulb (root-relative position); returns its index. */
  bulb(x: number, y: number, z: number, size: number, kind: BulbKind): number {
    if (!this.bulbs || this.bulbN >= this.bulbCap) return -1;
    const i = this.bulbN++;
    this.bulbPos[i * 3] = x;
    this.bulbPos[i * 3 + 1] = y;
    this.bulbPos[i * 3 + 2] = z;
    this.bulbSize[i] = size;
    this.bulbs.setColorAt(i, _c3.set(BULB_COLORS[kind]));
    this.bulbs.count = this.bulbN;
    return i;
  }

  /** Move a bulb (root-relative); size 0 hides it. */
  setBulb(i: number, x: number, y: number, z: number, size?: number): void {
    if (i < 0) return;
    this.bulbPos[i * 3] = x;
    this.bulbPos[i * 3 + 1] = y;
    this.bulbPos[i * 3 + 2] = z;
    if (size !== undefined) this.bulbSize[i] = size;
  }

  setBulbColor(i: number, hex: number): void {
    if (i < 0 || !this.bulbs) return;
    this.bulbs.setColorAt(i, _c3.set(hex));
    if (this.bulbs.instanceColor) this.bulbs.instanceColor.needsUpdate = true;
  }

  /** Per frame: night brightness, distance-grown glints (lights read across the water at night). */
  updateBulbs(): void {
    const b = this.bulbs;
    if (!b || this.suspended) return;
    const night = GLOBAL_UNIFORMS.uNight.value;
    this.bulbMat.color.setScalar(0.35 + 2.6 * night);
    const cam = this.ctx.engine.camera.position;
    const rx = this.rx;
    const rz = this.rz;
    const grow = 0.25 + 0.85 * night;
    for (let i = 0; i < this.bulbN; i++) {
      const s0 = this.bulbSize[i];
      const x = this.bulbPos[i * 3];
      const y = this.bulbPos[i * 3 + 1];
      const z = this.bulbPos[i * 3 + 2];
      if (s0 <= 0) {
        b.setMatrixAt(i, ZERO_SCALE);
        continue;
      }
      const dx = x + rx - cam.x;
      const dy = y - cam.y;
      const dz = z + rz - cam.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const s = s0 * (1 + Math.min(14, (d / 160) * grow));
      _m4.makeScale(s, s, s).setPosition(x, y, z);
      b.setMatrixAt(i, _m4);
    }
    b.instanceMatrix.needsUpdate = true;
    if (b.instanceColor) b.instanceColor.needsUpdate = true;
  }

  // ───────────────────────────── physics ─────────────────────────────
  /** Static collider from a root-relative ColBox. */
  staticBox(c: ColBox, tagKind?: 'building' | 'road' | 'staticProp' | 'misc', data?: unknown): RAPIER_T.Collider {
    const w = this.ctx.physics.world;
    const desc = RAPIER.ColliderDesc.cuboid(c.hx, c.hy, c.hz).setTranslation(c.cx + this.rx, c.cy, c.cz + this.rz).setCollisionGroups(groups(G.WORLD));
    if (c.rx || c.rz || c.ry) {
      _e3.set(c.rx ?? 0, c.ry ?? 0, c.rz ?? 0, 'YXZ');
      _q4.setFromEuler(_e3);
      desc.setRotation({ x: _q4.x, y: _q4.y, z: _q4.z, w: _q4.w });
    }
    const col = w.createCollider(desc);
    this.ctx.physics.tag(col, { kind: tagKind ?? c.kind, material: c.material, data });
    this.colliders.push(col);
    return col;
  }

  removeCollider(c: RAPIER_T.Collider | null): void {
    if (!c) return;
    const i = this.colliders.indexOf(c);
    if (i >= 0) this.colliders.splice(i, 1);
    this.ctx.physics.removeCollider(c);
  }

  /** Flat worlds (G07) and distance: hide / show everything; colliders off while hidden by a flat world. */
  setHidden(on: boolean, colliders: boolean, suspended = false): void {
    this.hidden = on;
    this.suspended = suspended;
    // far away the bulbs stay: the waterfront's lights read across the sea at night
    for (const o of this.objects) o.visible = o === this.bulbs ? !suspended : !on;
    if (colliders) for (const c of this.colliders) c.setEnabled(!suspended);
  }

  applyQuality(): void {
    const q = this.ctx.quality.current;
    for (const o of this.objects) {
      if (o === this.bulbs) continue;
      o.castShadow = q.shadows;
      o.receiveShadow = true;
    }
  }

  dispose(): void {
    this.root.removeFromParent();
    for (const o of this.objects) {
      o.removeFromParent();
      const mesh = o as THREE.Mesh;
      if (mesh.geometry && !(o instanceof THREE.BatchedMesh)) mesh.geometry.dispose();
      if (o instanceof THREE.BatchedMesh) o.dispose();
    }
    this.objects.length = 0;
    for (const c of this.colliders) this.ctx.physics.removeCollider(c);
    this.colliders.length = 0;
    this.mat.dispose();
    this.bulbMat.dispose();
    this.batch = null;
    this.bulbs = null;
  }
}

/** Analytic ground (LOCAL) for things far from the terrain colliders (Towers' trick). */
export function groundY(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}
