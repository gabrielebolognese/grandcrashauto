import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../game/contracts';
import { G, groups, type Physics } from './Physics';
import { compileBeforeShow } from './warm';

/**
 * Z05 · The wreck graveyard (part of ctx.physicsBudget). Owner: core (T1).
 *
 * Settled wrecks become instanced static rubble that stays for the whole session (up to the quality's `graveyard`
 * pieces; the oldest graves go first): `physicsBudget.bury(object, { owner })` copies every visible mesh of `object`
 * into an InstancedMesh pool per (owner, geometry, material) — 1 draw call per kind however many wrecks — and gives
 * the grave ONE static box collider (its oriented bounds) through `ctx.colliders` (exists only near the player).
 * The caller then drops `object` (remove it from its parent; do NOT dispose geometries / materials it shared with the
 * graveyard unless `dispose: true` was passed, then the graveyard disposes the geometries when their last piece goes).
 * A blast of radius ≥ 30 m lifts the graves in it back into flying bodies (they re-bury when they settle again).
 * Pool meshes are top-level scene children (the origin shift moves them); grave poses are LOCAL and shifted here.
 */

export interface BuryOptions {
  owner?: string;
  /** A static box collider for the grave (default true). */
  collider?: boolean;
  /** The graveyard disposes the buried geometries when their last piece goes (unique, e.g. deformed, geometries). */
  dispose?: boolean;
}

interface Pool {
  key: string;
  owner: string;
  mesh: THREE.InstancedMesh;
  geometry: THREE.BufferGeometry;
  material: THREE.Material | THREE.Material[];
  slots: Piece[];
  dispose: boolean;
  dirty: boolean;
}

interface Piece {
  pool: Pool;
  slot: number;
  /** Mesh matrix relative to the grave's root frame (root scale included). */
  local: THREE.Matrix4;
}

interface Grave {
  owner: string;
  pieces: Piece[];
  /** Root pose (LOCAL world). */
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  scale: THREE.Vector3;
  /** OBB centre in world (LOCAL) + half extents (world scale), root rotation. */
  center: THREE.Vector3;
  half: THREE.Vector3;
  /** OBB centre in the root frame, unscaled. */
  centerRoot: THREE.Vector3;
  col: number;
  alive: boolean;
  dispose: boolean;
}

interface Lifted {
  body: RAPIER.RigidBody;
  group: THREE.Group;
}

const LIFT_MIN_RADIUS = 30;
const LIFT_MAX = 48;

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _corners = Array.from({ length: 8 }, () => new THREE.Vector3());
const _rt: RAPIER.Vector = { x: 0, y: 0, z: 0 };
const _rr: RAPIER.Rotation = { x: 0, y: 0, z: 0, w: 1 };

export class Graveyard {
  ctx: GameContext | null = null;
  private readonly pools = new Map<string, Pool>();
  private graves: Grave[] = [];
  private head = 0; // oldest live grave (FIFO)
  pieces = 0;
  private liveGraves = 0;
  private readonly lifted: Lifted[] = [];
  private poolN = 0;
  private lifting = false;

  constructor(
    private physics: Physics,
    private scene: THREE.Scene,
    private cap: () => number,
    private track: (body: RAPIER.RigidBody, group: THREE.Group, bury: BuryOptions, onRemove: () => void) => void,
  ) {}

  get stats(): { graves: number; pieces: number; pools: number; lifted: number } {
    return { graves: this.liveGraves, pieces: this.pieces, pools: this.pools.size, lifted: this.lifted.length };
  }

  /** Copy `root`'s visible meshes into the graveyard; returns how many pieces (0 = nothing buried). */
  bury(root: THREE.Object3D, o: BuryOptions = {}): number {
    const owner = o.owner || 'untracked';
    root.updateWorldMatrix(true, true);
    root.matrixWorld.decompose(_v, _q, _s);
    const g: Grave = {
      owner, pieces: [], pos: _v.clone(), quat: _q.clone(), scale: _s.clone(),
      center: new THREE.Vector3(), half: new THREE.Vector3(), centerRoot: new THREE.Vector3(), col: 0, alive: true, dispose: !!o.dispose,
    };
    _inv.copy(root.matrixWorld).invert();
    const bounds = new THREE.Box3();
    const fresh: THREE.Object3D[] = [];
    root.traverseVisible((x) => {
      const m = x as THREE.Mesh;
      if (!m.isMesh || (m as THREE.InstancedMesh).isInstancedMesh || (m as THREE.SkinnedMesh).isSkinnedMesh || (m as THREE.BatchedMesh & { isBatchedMesh?: boolean }).isBatchedMesh) return;
      const geo = m.geometry as THREE.BufferGeometry | undefined;
      if (!geo?.attributes?.position || !m.material || (geo.morphAttributes && Object.keys(geo.morphAttributes).length)) return;
      const local = new THREE.Matrix4().multiplyMatrices(_inv, m.matrixWorld);
      const pool = this.poolFor(owner, geo, m.material, m.castShadow, m.receiveShadow, !!o.dispose, fresh);
      const piece: Piece = { pool, slot: -1, local };
      this.addInstance(pool, piece, m.matrixWorld);
      g.pieces.push(piece);
      if (!geo.boundingBox) geo.computeBoundingBox();
      corners(geo.boundingBox!, local);
      for (const c of _corners) bounds.expandByPoint(c);
    });
    if (!g.pieces.length) return 0;
    for (const p of g.pieces) if (p.pool.dirty) this.flush(p.pool);
    if (fresh.length && this.ctx) compileBeforeShow(this.ctx, fresh); // instanced variants compile off-frame
    // the grave's oriented box: bounds in the root frame, then the root's scale / rotation / position
    bounds.getCenter(g.centerRoot);
    bounds.getSize(g.half).multiplyScalar(0.5);
    g.center.copy(g.centerRoot).multiply(g.scale).applyQuaternion(g.quat).add(g.pos);
    const sc = g.scale;
    g.half.set(Math.max(0.08, g.half.x * Math.abs(sc.x)), Math.max(0.08, g.half.y * Math.abs(sc.y)), Math.max(0.08, g.half.z * Math.abs(sc.z)));
    if (o.collider !== false) this.addCollider(g);
    this.graves.push(g);
    this.liveGraves++;
    this.pieces += g.pieces.length;
    this.trim();
    return g.pieces.length;
  }

  /** Every grave of `owner` (all when omitted) goes; returns how many graves. */
  clear(owner?: string): number {
    let n = 0;
    for (let i = this.head; i < this.graves.length; i++) {
      const g = this.graves[i];
      if (!g.alive || (owner && g.owner !== owner)) continue;
      this.removeGrave(g);
      n++;
    }
    if (!owner) {
      this.graves = [];
      this.head = 0;
    }
    return n;
  }

  /** A blast: graves within its radius fly again (radius ≥ 30 m). LOCAL position. */
  blast(p: THREE.Vector3, radius: number): number {
    if (radius < LIFT_MIN_RADIUS || !this.liveGraves) return 0;
    const r2 = radius * radius;
    const near: [number, Grave][] = [];
    for (let i = this.head; i < this.graves.length; i++) {
      const g = this.graves[i];
      if (!g.alive) continue;
      const d2 = g.center.distanceToSquared(p);
      if (d2 < r2) near.push([d2, g]);
    }
    if (!near.length) return 0;
    near.sort((a, b) => a[0] - b[0]);
    const n = Math.min(LIFT_MAX, near.length);
    for (let k = 0; k < n; k++) this.lift(near[k][1], p, radius, Math.sqrt(near[k][0]));
    return n;
  }

  /** After each physics step: lifted groups follow their bodies. */
  sync(): void {
    const L = this.lifted;
    for (let i = L.length - 1; i >= 0; i--) {
      const { body, group } = L[i];
      if (!this.physics.world.bodies.get(body.handle)) {
        L.splice(i, 1);
        continue;
      }
      const t = body.translation(_rt);
      const r = body.rotation(_rr);
      group.position.set(t.x, t.y, t.z);
      group.quaternion.set(r.x, r.y, r.z, r.w);
    }
  }

  /** Floating origin: grave poses are LOCAL (pool meshes are scene children: core moves them). */
  shift(dx: number, dz: number): void {
    for (let i = this.head; i < this.graves.length; i++) {
      const g = this.graves[i];
      g.pos.x -= dx;
      g.pos.z -= dz;
      g.center.x -= dx;
      g.center.z -= dz;
    }
  }

  // ─────────────────────────────── pools ───────────────────────────────
  private poolFor(owner: string, geo: THREE.BufferGeometry, mat: THREE.Material | THREE.Material[], cast: boolean, receive: boolean, dispose: boolean, fresh: THREE.Object3D[]): Pool {
    const mk = Array.isArray(mat) ? mat.map((m) => m.id).join(',') : String(mat.id);
    const key = `${owner}|${geo.id}|${mk}`;
    let p = this.pools.get(key);
    if (p) {
      if (dispose) p.dispose = true;
      return p;
    }
    const mesh = this.makeMesh(geo, mat, 8, owner);
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    this.scene.add(mesh);
    fresh.push(mesh);
    p = { key, owner, mesh, geometry: geo, material: mat, slots: [], dispose, dirty: false };
    this.pools.set(key, p);
    return p;
  }

  private makeMesh(geo: THREE.BufferGeometry, mat: THREE.Material | THREE.Material[], capacity: number, owner: string): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geo, mat, capacity);
    mesh.count = 0;
    mesh.name = `graveyard:${owner}`;
    mesh.userData.owner = `graveyard:${owner}`;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.poolN++;
    return mesh;
  }

  private addInstance(pool: Pool, piece: Piece, world: THREE.Matrix4): void {
    let mesh = pool.mesh;
    if (pool.slots.length >= mesh.instanceMatrix.count) {
      // grow ×2: a new mesh with the same geometry / material, matrices copied
      const bigger = this.makeMesh(pool.geometry, pool.material, mesh.instanceMatrix.count * 2, pool.owner);
      bigger.castShadow = mesh.castShadow;
      bigger.receiveShadow = mesh.receiveShadow;
      (bigger.instanceMatrix.array as Float32Array).set(mesh.instanceMatrix.array as Float32Array);
      bigger.position.copy(mesh.position);
      bigger.count = mesh.count;
      this.scene.add(bigger);
      this.scene.remove(mesh);
      mesh.dispose();
      pool.mesh = mesh = bigger;
    }
    const slot = pool.slots.length;
    pool.slots.push(piece);
    piece.slot = slot;
    // instance matrix relative to the pool mesh (a scene child at the origin-shifted position, no rotation)
    _m.makeTranslation(-mesh.position.x, -mesh.position.y, -mesh.position.z).multiply(world);
    mesh.setMatrixAt(slot, _m);
    mesh.count = pool.slots.length;
    pool.dirty = true;
  }

  private removeInstance(piece: Piece): void {
    const pool = piece.pool;
    const slot = piece.slot;
    if (slot < 0) return;
    const last = pool.slots.length - 1;
    const mesh = pool.mesh;
    if (slot !== last) {
      const moved = pool.slots[last];
      mesh.getMatrixAt(last, _m2);
      mesh.setMatrixAt(slot, _m2);
      pool.slots[slot] = moved;
      moved.slot = slot;
    }
    pool.slots.pop();
    piece.slot = -1;
    mesh.count = pool.slots.length;
    pool.dirty = true;
    if (!pool.slots.length) {
      this.scene.remove(mesh);
      mesh.dispose();
      if (pool.dispose && !this.lifting) pool.geometry.dispose();
      this.pools.delete(pool.key);
    }
  }

  private flush(pool: Pool): void {
    pool.dirty = false;
    if (!pool.slots.length) return;
    pool.mesh.instanceMatrix.needsUpdate = true;
    pool.mesh.computeBoundingSphere(); // culling over the instances
  }

  // ─────────────────────────────── graves ───────────────────────────────
  private addCollider(g: Grave): void {
    const st = this.physics.streamer;
    const ctx = this.ctx;
    if (!st || !ctx) return;
    const o = ctx.origin.offset;
    const r = g.half.length();
    const build = (): RAPIER.Collider[] => {
      if (!g.alive) return [];
      const d = RAPIER.ColliderDesc.cuboid(g.half.x, g.half.y, g.half.z)
        .setTranslation(g.center.x, g.center.y, g.center.z)
        .setRotation({ x: g.quat.x, y: g.quat.y, z: g.quat.z, w: g.quat.w })
        .setCollisionGroups(groups(G.WORLD, G.ALL))
        .setFriction(0.9);
      const c = this.physics.world.createCollider(d);
      this.physics.tag(c, { kind: 'wreck', material: 'metal', data: { graveyard: g.owner } });
      return [c];
    };
    g.col = st.addStatic('graveyard', { minX: g.center.x + o.x - r, minY: g.center.y - r, minZ: g.center.z + o.z - r, maxX: g.center.x + o.x + r, maxY: g.center.y + r, maxZ: g.center.z + o.z + r }, build);
  }

  private removeGrave(g: Grave): void {
    if (!g.alive) return;
    g.alive = false;
    const touched = new Set<Pool>();
    for (const p of g.pieces) {
      touched.add(p.pool);
      this.removeInstance(p);
    }
    for (const pool of touched) if (this.pools.get(pool.key) === pool) this.flush(pool);
    if (g.col) this.physics.streamer?.remove(g.col);
    g.col = 0;
    this.pieces -= g.pieces.length;
    this.liveGraves--;
  }

  /** Over the quality's graveyard cap: the oldest graves go. */
  private trim(): void {
    const cap = this.cap();
    while (this.pieces > cap && this.head < this.graves.length) {
      const g = this.graves[this.head++];
      if (g.alive) this.removeGrave(g);
    }
    if (this.head > 256 && this.head * 2 > this.graves.length) {
      this.graves = this.graves.slice(this.head);
      this.head = 0;
    }
  }

  /** A grave flies again: one dynamic box body carrying its meshes. */
  private lift(g: Grave, blast: THREE.Vector3, radius: number, dist: number): void {
    const world = this.physics.world;
    // the group's origin = the OBB centre, rotation = the root's; children = the pieces relative to it
    const group = new THREE.Group();
    group.name = `graveyard:${g.owner}:lifted`;
    group.userData.owner = `graveyard:${g.owner}`;
    group.position.copy(g.center);
    group.quaternion.copy(g.quat);
    // child = S(root scale) · T(-centre in the root frame) · local (group = T(centre) · R(root))
    _m2.makeScale(g.scale.x, g.scale.y, g.scale.z).multiply(_m.makeTranslation(-g.centerRoot.x, -g.centerRoot.y, -g.centerRoot.z));
    for (const p of g.pieces) {
      const mesh = new THREE.Mesh(p.pool.geometry, p.pool.material);
      mesh.castShadow = p.pool.mesh.castShadow;
      mesh.receiveShadow = p.pool.mesh.receiveShadow;
      _m.multiplyMatrices(_m2, p.local);
      _m.decompose(mesh.position, mesh.quaternion, mesh.scale);
      group.add(mesh);
    }
    const owner = g.owner;
    const half = g.half.clone();
    this.lifting = true; // the pieces' geometries live on in the lifted meshes: no disposal now
    this.removeGrave(g);
    this.lifting = false;
    this.scene.add(group);
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(group.position.x, group.position.y, group.position.z)
        .setRotation({ x: group.quaternion.x, y: group.quaternion.y, z: group.quaternion.z, w: group.quaternion.w })
        .setLinearDamping(0.05)
        .setAngularDamping(0.3),
    );
    const vol = 8 * half.x * half.y * half.z;
    const c = world.createCollider(
      RAPIER.ColliderDesc.cuboid(half.x, half.y, half.z)
        .setDensity(Math.min(600, 1500 / Math.max(0.5, vol)) + 120)
        .setCollisionGroups(groups(G.DEBRIS, G.ALL))
        .setFriction(0.8)
        .setRestitution(0.15),
      body,
    );
    this.physics.tag(c, { kind: 'wreck', material: 'metal', data: { graveyard: owner } });
    // the kick: away from the blast, up, tumbling
    const k = Math.max(0, 1 - dist / radius);
    _v.copy(group.position).sub(blast);
    _v.y = Math.max(0, _v.y);
    const len = _v.length() || 1;
    _v.multiplyScalar((10 + 26 * k) / len);
    _v.y += 6 + 14 * k;
    body.setLinvel({ x: _v.x, y: _v.y, z: _v.z }, true);
    _v2.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(6 * (0.4 + k));
    body.setAngvel({ x: _v2.x, y: _v2.y, z: _v2.z }, true);
    const entry: Lifted = { body, group };
    this.lifted.push(entry);
    this.track(body, group, { owner, dispose: g.dispose }, () => {
      const i = this.lifted.indexOf(entry);
      if (i >= 0) this.lifted.splice(i, 1);
      group.removeFromParent();
    });
  }
}

/** The 8 corners of `box` transformed by `m` into _corners. */
function corners(box: THREE.Box3, m: THREE.Matrix4): void {
  const { min, max } = box;
  _corners[0].set(min.x, min.y, min.z).applyMatrix4(m);
  _corners[1].set(max.x, min.y, min.z).applyMatrix4(m);
  _corners[2].set(min.x, max.y, min.z).applyMatrix4(m);
  _corners[3].set(max.x, max.y, min.z).applyMatrix4(m);
  _corners[4].set(min.x, min.y, max.z).applyMatrix4(m);
  _corners[5].set(max.x, min.y, max.z).applyMatrix4(m);
  _corners[6].set(min.x, max.y, max.z).applyMatrix4(m);
  _corners[7].set(max.x, max.y, max.z).applyMatrix4(m);
}
