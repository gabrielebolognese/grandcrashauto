import * as THREE from 'three';
import { G, RAPIER, groups, type ColliderTag } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { DAMAGE } from './config';
import { chippedBox, cylinder, facadeBox, wedge } from './geometry';
import { createDebrisMaterial, LOOKS } from './materials';
import { createFractureFacadeMaterial } from './facadeMaterial';
import type { DebrisLook, DebrisShape, DebrisSpawn, IDebrisPool } from './types';
import type { SliderCtx } from './DamageSystem';
import { setUpdateRange } from '../../core/nogc';
import type { DebrisKind, DebrisOpts } from '../../fx/GpuDebris';

/** Z06: D01 look → GPU fragment kind (shape + default tint). */
const GPU_KIND: Partial<Record<DebrisLook, DebrisKind>> = {
  glass: 'glass', crystal: 'glass', ice: 'glass', neon: 'glass',
  wood: 'wood', foliage: 'wood',
  metal: 'metal', paint: 'metal',
};

/** Mesh indices: the four shapes + the facade-mapped box. */
const M_BOX = 0, M_SLAB = 1, M_WEDGE = 2, M_CYL = 3, M_FACADE = 4;
const SHAPE_MESH: Record<DebrisShape, number> = { box: M_BOX, slab: M_SLAB, wedge: M_WEDGE, cylinder: M_CYL };
/** Per-mesh instance capacity: the highest tier's cap + headroom (allocated once; draw cost follows `count`). */
const MESH_CAP = 4096 + 256;
const KILL_Y = -400;
const tmpM = new THREE.Matrix4();
const tmpP = new THREE.Vector3();
const tmpS = new THREE.Vector3();
const tmpQ = new THREE.Quaternion();
const tmpC = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);
/** Rapier getter targets (postStep runs per frame over every dynamic piece: no new objects). */
const _rbT = { x: 0, y: 0, z: 0 };
const _rbR = { x: 0, y: 0, z: 0, w: 1 };
const _rbV = { x: 0, y: 0, z: 0 };

const S_DYNAMIC = 0, S_SETTLED = 1, S_SHRINK = 2;

class Piece {
  id = 0;
  active = false;
  mesh = 0;
  slot = -1;
  body: PooledBody | null = null;
  state = S_DYNAMIC;
  /** full size */
  sx = 1;
  sy = 1;
  sz = 1;
  /** dynamic: previous/current LOCAL pose; settled: p1/q1 = root-local pose */
  p0 = new THREE.Vector3();
  p1 = new THREE.Vector3();
  q0 = new THREE.Quaternion();
  q1 = new THREE.Quaternion();
  born = 0;
  life = 8;
  slowT = 0;
  shrinkT = 0;
  fade = false;
  hot = 0;
  smokeT = 0;
  steamT = 0;
  settledSeq = 0;
  prevSpeed = 0;
  surface = 'concrete';
  /** owner tag (rubble pile uid) for pieces placed statically, 0 = free debris */
  owner = 0;
  stat: StaticCol | null = null;
}

/** A parentless fixed collider lent to a big settled piece (cars bump over the rubble). */
interface StaticCol {
  col: RAPIER.Collider;
  piece: Piece | null;
}

interface PooledBody {
  body: RAPIER.RigidBody;
  col: RAPIER.Collider;
  piece: Piece | null;
}

/** One InstancedMesh with swap-remove slots and dirty-range uploads. */
class DMesh {
  readonly mesh: THREE.InstancedMesh;
  readonly owners: (Piece | null)[];
  readonly look: THREE.InstancedBufferAttribute;
  readonly extras: THREE.InstancedBufferAttribute[] = [];
  count = 0;
  private lo = Infinity;
  private hi = -1;

  constructor(geo: THREE.BufferGeometry, mat: THREE.Material, facade: boolean) {
    this.look = new THREE.InstancedBufferAttribute(new Float32Array(MESH_CAP * 4), 4);
    this.look.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aLook', this.look);
    if (facade) {
      for (const [name, size] of [['aStyle', 4], ['aExtra', 4], ['aAccent', 3], ['aPiece', 4], ['aParent', 4]] as [string, number][]) {
        const a = new THREE.InstancedBufferAttribute(new Float32Array(MESH_CAP * size), size);
        a.setUsage(THREE.DynamicDrawUsage);
        geo.setAttribute(name, a);
        this.extras.push(a);
      }
    }
    this.mesh = new THREE.InstancedMesh(geo, mat, MESH_CAP);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MESH_CAP * 3), 3);
    this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = true;
    this.mesh.userData.warmup = true; // hidden while empty: opt into the boot shader pre-compile
    this.owners = new Array(MESH_CAP).fill(null);
  }

  get full(): boolean {
    return this.count >= MESH_CAP;
  }

  alloc(p: Piece): number {
    const slot = this.count++;
    this.owners[slot] = p;
    this.mesh.count = this.count;
    this.mark(slot);
    return slot;
  }

  free(slot: number): void {
    const last = this.count - 1;
    if (slot < 0 || slot > last) return;
    if (slot !== last) {
      const moved = this.owners[last]!;
      this.owners[slot] = moved;
      moved.slot = slot;
      copy(this.mesh.instanceMatrix.array as Float32Array, 16, last, slot);
      copy(this.mesh.instanceColor!.array as Float32Array, 3, last, slot);
      copy(this.look.array as Float32Array, 4, last, slot);
      for (const a of this.extras) copy(a.array as Float32Array, a.itemSize, last, slot);
      this.mark(slot);
    }
    this.owners[last] = null;
    this.count = last;
    this.mesh.count = last;
  }

  mark(slot: number): void {
    if (slot < this.lo) this.lo = slot;
    if (slot > this.hi) this.hi = slot;
  }

  markAll(): void {
    this.lo = 0;
    this.hi = Math.max(0, this.count - 1);
  }

  flush(): void {
    if (this.hi < this.lo) return;
    const lo = this.lo, n = Math.min(this.hi, MESH_CAP - 1) - lo + 1;
    this.lo = Infinity;
    this.hi = -1;
    if (n <= 0) return;
    range(this.mesh.instanceMatrix, lo, n);
    range(this.mesh.instanceColor!, lo, n);
    range(this.look, lo, n);
    for (const a of this.extras) range(a, lo, n);
  }

  setMatrix(slot: number, m: THREE.Matrix4): void {
    m.toArray(this.mesh.instanceMatrix.array as Float32Array, slot * 16);
    this.mark(slot);
  }
}

function copy(arr: Float32Array, size: number, from: number, to: number): void {
  arr.copyWithin(to * size, from * size, from * size + size);
}

function range(a: THREE.BufferAttribute, lo: number, n: number): void {
  setUpdateRange(a, n * a.itemSize, lo * a.itemSize);
  a.needsUpdate = true;
}

/**
 * Pooled physical debris: bodies are created once (disabled, reused), instances live in 5 InstancedMeshes
 * (chipped box, slab, wedge, cylinder, facade-mapped box) under one top-level group that the floating origin shifts.
 * A piece flies as a real body, glows hot for a few seconds when it came from a big blast, then settles (asleep,
 * slow for 1 s, or older than its life): the body returns to the pool and the instance stays as static rubble.
 * Over the instance cap the oldest settled pieces shrink away; over the body cap spawn() returns −1 and emits a
 * fx.debrisBurst stand-in.
 */
export class DebrisPool implements IDebrisPool {
  private root = new THREE.Group();
  private meshes: DMesh[] = [];
  private material: THREE.MeshStandardMaterial | null = null;
  private facadeMat: THREE.MeshStandardMaterial | null = null;
  private pool: PooledBody[] = [];
  private freeBodies: PooledBody[] = [];
  private pieces: Piece[] = [];
  private freePieces: Piece[] = [];
  private dynamic: Piece[] = [];
  private shrinking: Piece[] = [];
  private settledQ: Piece[] = [];
  private settledHead = 0;
  private settledSeq = 0;
  private hotList: Piece[] = [];
  private activeBodies = 0;
  private total = 0;
  private simT = 0;
  private clock = 0;
  private ready = false;
  private tags = new Map<string, ColliderTag>();
  private statics: StaticCol[] = [];
  private freeStatics: StaticCol[] = [];
  private usedStatics: StaticCol[] = [];
  private dustT = 0;
  private standInT = 0;
  /** Z06: GPU fragments written this frame (budget), and burst()'s overflow capture. */
  private gpuFrame = 0;
  private batching = false;
  private gpuOpts: DebrisOpts = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), count: 0, speed: 0, spread: 1, size: 0.3, kind: 'concrete' };
  private offs: (() => void)[] = [];
  private spawnTmp: DebrisSpawn = { position: new THREE.Vector3(), half: new THREE.Vector3(), look: 'concrete' };
  private tmpV = new THREE.Vector3();
  private tmpV2 = new THREE.Vector3();
  private tmpQ2 = new THREE.Quaternion();
  private tmpE = new THREE.Euler();

  constructor(private ctx: GameContext) {}

  get bodies(): number {
    return this.activeBodies;
  }

  get instances(): number {
    return this.total;
  }

  private get level(): string {
    return this.ctx.quality?.level ?? 'medium';
  }

  /** Z05: the physics budget's debris cap (quality × capScale); D01's own table only before the budget exists. */
  private get bodyCap(): number {
    const b = this.ctx.physicsBudget?.debrisBodies;
    return Math.max(0, Math.min(1024, typeof b === 'number' && b > 0 ? b : DAMAGE.debris.bodies[this.level] ?? 48));
  }

  private get staticCap(): number {
    return Math.max(0, Math.min(512, DAMAGE.debris.statics[this.level] ?? 64));
  }

  private get instCap(): number {
    return Math.max(16, Math.min(MESH_CAP - 64, DAMAGE.debris.instances[this.level] ?? 1500));
  }

  init(): void {
    const { ctx } = this;
    this.root.name = 'damage-debris';
    ctx.engine.scene.add(this.root);
    this.material = createDebrisMaterial();
    try {
      this.facadeMat = createFractureFacadeMaterial();
    } catch (err) {
      reportError('[damage] fracture facade material failed', err);
      this.facadeMat = new THREE.MeshStandardMaterial({ color: 0xa9a39a, roughness: 0.92 });
    }
    const geos = [chippedBox(0x51ab, 0.1, 0.34), chippedBox(0x5a1b, 0.04, 0.16, 1), wedge(), cylinder(10), facadeBox()];
    for (let i = 0; i < geos.length; i++) {
      const facade = i === M_FACADE;
      const dm = new DMesh(geos[i], facade ? this.facadeMat : this.material, facade);
      dm.mesh.name = `damage-debris-${['box', 'slab', 'wedge', 'cylinder', 'facade'][i]}`;
      this.meshes.push(dm);
      this.root.add(dm.mesh);
    }
    this.applyShadows();
    this.growPool();
    this.growStatics();
    this.ready = true;
    this.offs.push(
      ctx.events.on('qualityChanged', () => this.onQuality()),
      // Z05 'Clean up world' (cleanup command / god menu): loose debris goes; owned pile dressings stay with their piles
      ctx.events.on('physicsBudget.cleanup', (e) => {
        if (!e.owner || e.owner === 'damage') this.clearLoose();
      }),
    );
  }

  warmup(): void {
    /* meshes are visible with count 0: the scene shader pre-compile covers both materials */
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.clear();
    for (const pb of this.pool) this.ctx.physics.removeBody(pb.body);
    this.pool.length = 0;
    for (const sc of this.statics) this.ctx.physics.removeCollider(sc.col);
    this.statics.length = 0;
    this.freeStatics.length = 0;
    this.usedStatics.length = 0;
    this.freeBodies.length = 0;
    for (const m of this.meshes) {
      m.mesh.geometry.dispose();
      m.mesh.dispose();
      this.root.remove(m.mesh);
    }
    this.meshes.length = 0;
    this.material?.dispose();
    this.facadeMat?.dispose();
    this.root.removeFromParent();
    this.ready = false;
  }

  private applyShadows(): void {
    const sh = !!this.ctx.quality?.current?.shadows;
    for (const m of this.meshes) m.mesh.castShadow = sh;
  }

  private growPool(): void {
    const world = this.ctx.physics.world;
    if (!world) return;
    const cfg = DAMAGE.debris;
    const want = this.bodyCap;
    while (this.pool.length < want) {
      const body = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setEnabled(false)
          .setTranslation(0, -1000 - this.pool.length * 4, 0)
          .setLinearDamping(cfg.linearDamping)
          .setAngularDamping(cfg.angularDamping)
          .setCanSleep(true),
      );
      const col = world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.5, 0.5, 0.5)
          .setFriction(cfg.friction)
          .setRestitution(cfg.restitution)
          .setMass(100)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.DEBRIS | G.PLAYER)),
        body,
      );
      this.ctx.physics.tag(col, this.tagFor('concrete'));
      const pb: PooledBody = { body, col, piece: null };
      this.pool.push(pb);
      this.freeBodies.push(pb);
    }
  }

  /** Parentless fixed cuboids for big settled pieces (created once, disabled, lent out FIFO). */
  private growStatics(): void {
    const world = this.ctx.physics.world;
    if (!world) return;
    const want = this.staticCap;
    while (this.statics.length < want) {
      const col = world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.5, 0.5, 0.5)
          .setTranslation(0, -1000 - this.statics.length * 3, 0)
          .setFriction(0.9)
          .setCollisionGroups(groups(G.WORLD, G.ALL)),
      );
      col.setEnabled(false);
      this.ctx.physics.tag(col, this.tagFor('concrete'));
      const sc: StaticCol = { col, piece: null };
      this.statics.push(sc);
      this.freeStatics.push(sc);
    }
  }

  private attachStatic(p: Piece): void {
    const cfg = DAMAGE.debris;
    const maxD = Math.max(p.sx, p.sy, p.sz);
    if (maxD < cfg.staticMinSize || p.sx * p.sy * p.sz < cfg.staticMinVolume || this.staticCap === 0) return;
    let sc = this.freeStatics.pop() ?? null;
    if (!sc) {
      // recycle the oldest lent collider (its piece stays as a visual-only chip)
      sc = this.usedStatics.shift() ?? null;
      if (!sc) return;
      if (sc.piece) sc.piece.stat = null;
    }
    const k = p.mesh === M_WEDGE ? 0.72 : p.mesh === M_CYL ? 0.88 : 0.96;
    sc.col.setHalfExtents({ x: p.sx * 0.5 * k, y: p.sy * 0.5 * (p.mesh === M_WEDGE ? 0.7 : 0.96), z: p.sz * 0.5 * k });
    const r = this.root.position;
    sc.col.setTranslation({ x: p.p1.x + r.x, y: p.p1.y + r.y, z: p.p1.z + r.z });
    sc.col.setRotation(p.q1);
    this.ctx.physics.tag(sc.col, this.tagFor(p.surface));
    sc.col.setEnabled(true);
    sc.piece = p;
    p.stat = sc;
    this.usedStatics.push(sc);
  }

  private detachStatic(p: Piece): void {
    const sc = p.stat;
    if (!sc) return;
    p.stat = null;
    sc.piece = null;
    sc.col.setEnabled(false);
    sc.col.setTranslation({ x: 0, y: -1000, z: 0 });
    const i = this.usedStatics.indexOf(sc);
    if (i >= 0) this.usedStatics.splice(i, 1);
    this.freeStatics.push(sc);
  }

  private tagFor(surface: string): ColliderTag {
    let t = this.tags.get(surface);
    if (!t) this.tags.set(surface, (t = { kind: 'debris', material: surface as ColliderTag['material'] }));
    return t;
  }

  private onQuality(): void {
    this.applyShadows();
    this.growPool();
    this.growStatics();
    while (this.usedStatics.length > this.staticCap) {
      const sc = this.usedStatics[0];
      if (sc.piece) this.detachStatic(sc.piece);
      else this.usedStatics.shift();
    }
    // over the new body cap: freeze the oldest flying pieces
    while (this.activeBodies > this.bodyCap && this.dynamic.length) this.settle(this.dynamic[0]);
    this.trimInstances(true);
  }

  // ─────────────────────────────── spawning ───────────────────────────────
  spawn(s: DebrisSpawn): number {
    if (!this.ready || !s?.position || !s.half) return -1;
    // the budget's cap can rise live (capScale, G09 Heavy Metal): grow the pool on demand
    if (this.freeBodies.length === 0 && this.pool.length < this.bodyCap) this.growPool();
    if (this.activeBodies >= this.bodyCap || this.freeBodies.length === 0) {
      this.standIn(s);
      return -1;
    }
    const meshIdx = s.facade ? M_FACADE : s.look === 'glass' ? M_WEDGE : SHAPE_MESH[s.shape ?? 'box'] ?? M_BOX;
    const dm = this.meshes[meshIdx];
    this.makeRoom(dm);
    if (dm.full) {
      this.standIn(s);
      return -1;
    }
    const cfg = DAMAGE.debris;
    const look = LOOKS[s.look] ?? LOOKS.concrete;
    const piece = this.freePieces.pop() ?? this.newPiece();
    piece.active = true;
    piece.mesh = meshIdx;
    piece.state = S_DYNAMIC;
    const hx = Math.max(0.03, Math.abs(s.half.x)), hy = Math.max(0.03, Math.abs(s.half.y)), hz = Math.max(0.03, Math.abs(s.half.z));
    piece.sx = hx * 2;
    piece.sy = hy * 2;
    piece.sz = hz * 2;
    piece.p1.copy(s.position);
    piece.p0.copy(s.position);
    if (s.quaternion) piece.q1.copy(s.quaternion);
    else piece.q1.setFromEuler(this.tmpE.set(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28));
    piece.q0.copy(piece.q1);
    piece.born = this.simT;
    // G09 sliders: debris lifetime + bounce (read at creation)
    const sl = (this.ctx as SliderCtx).physicsSliders;
    const lifeSl = sl?.values?.debris;
    const lifeCfg = typeof lifeSl === 'number' && Number.isFinite(lifeSl) ? lifeSl : Number.isFinite(cfg.life) ? cfg.life : 8;
    piece.life = Math.max(0.5, Math.min(120, s.life ?? lifeCfg));
    piece.slowT = 0;
    piece.shrinkT = 0;
    piece.fade = s.settle === 'fade';
    piece.hot = Math.max(0, Math.min(1, s.hot ?? 0));
    piece.surface = look.surface;
    piece.owner = 0;
    piece.prevSpeed = s.velocity ? s.velocity.length() : 0;
    piece.smokeT = Math.random() * 0.1;
    piece.steamT = Math.random() * 0.4;
    // instance
    const slot = dm.alloc(piece);
    piece.slot = slot;
    this.total++;
    tmpC.setHex(s.facade ? s.facade.color : s.color ?? look.color);
    tmpC.toArray(dm.mesh.instanceColor!.array as Float32Array, slot * 3);
    const la = dm.look.array as Float32Array;
    la[slot * 4] = look.rough;
    la[slot * 4 + 1] = look.glow > 0 ? 2 + look.glow : look.metal;
    la[slot * 4 + 2] = piece.hot;
    la[slot * 4 + 3] = GLOBAL_UNIFORMS.uTime.value;
    if (s.facade && meshIdx === M_FACADE) this.writeFacade(dm, slot, s, piece);
    this.writeMatrix(dm, piece, piece.p1, piece.q1, 1);
    // body
    const pb = this.freeBodies.pop()!;
    pb.piece = piece;
    piece.body = pb;
    this.activeBodies++;
    const { body, col } = pb;
    // wedges / cylinders: a slightly smaller box keeps them from floating on their corners
    const k = meshIdx === M_WEDGE ? 0.72 : meshIdx === M_CYL ? 0.88 : 1;
    col.setHalfExtents({ x: hx * k, y: hy * (meshIdx === M_WEDGE ? 0.7 : 1), z: hz * k });
    const vol = 8 * hx * hy * hz;
    col.setMass(Math.max(2, s.mass ?? vol * cfg.density * look.density));
    col.setCollisionGroups(groups(G.DEBRIS, s.collide === 'world' ? G.WORLD : G.WORLD | G.PROP | G.PARKED | G.DEBRIS | G.PLAYER));
    this.ctx.physics.tag(col, this.tagFor(look.surface));
    const bounce = sl?.bounce ?? sl?.values?.bounce;
    col.setRestitution(typeof bounce === 'number' && bounce > 0 ? Math.min(0.95, bounce) : cfg.restitution);
    body.setTranslation(s.position, false);
    body.setRotation(piece.q1, false);
    const v = s.velocity;
    body.setLinvel(v ? { x: v.x, y: v.y, z: v.z } : { x: 0, y: 0, z: 0 }, false);
    const w = s.angular;
    body.setAngvel(w ? { x: w.x, y: w.y, z: w.z } : { x: (Math.random() - 0.5) * 4, y: (Math.random() - 0.5) * 4, z: (Math.random() - 0.5) * 4 }, false);
    const fast = v ? v.lengthSq() > 25 * 25 : false;
    body.enableCcd(fast);
    body.setEnabled(true);
    body.wakeUp();
    this.dynamic.push(piece);
    if (piece.hot > 0.05 && this.hotList.length < 48) this.hotList.push(piece);
    return piece.id;
  }

  /**
   * A settled piece with no body (rubble heap dressing): LOCAL pose, full-size half extents, tagged with `owner` so
   * the heap can take its pieces back. Counts against the instance cap like any settled piece. Returns false if full.
   */
  placeStatic(pos: THREE.Vector3, q: THREE.Quaternion, half: THREE.Vector3, shape: DebrisShape, look: DebrisLook, color: number | undefined, owner: number, hot = 0): boolean {
    if (!this.ready) return false;
    const meshIdx = look === 'glass' ? M_WEDGE : SHAPE_MESH[shape] ?? M_BOX;
    const dm = this.meshes[meshIdx];
    this.makeRoom(dm);
    if (dm.full) return false;
    const L = LOOKS[look] ?? LOOKS.concrete;
    const p = this.freePieces.pop() ?? this.newPiece();
    p.active = true;
    p.mesh = meshIdx;
    p.body = null;
    p.sx = Math.max(0.06, Math.abs(half.x) * 2);
    p.sy = Math.max(0.06, Math.abs(half.y) * 2);
    p.sz = Math.max(0.06, Math.abs(half.z) * 2);
    p.p1.copy(pos).sub(this.root.position);
    p.p0.copy(p.p1);
    p.q1.copy(q);
    p.q0.copy(q);
    p.born = this.simT;
    p.life = 0;
    p.fade = false;
    p.hot = hot;
    p.owner = owner;
    p.surface = L.surface;
    p.stat = null;
    const slot = dm.alloc(p);
    p.slot = slot;
    this.total++;
    tmpC.setHex(color ?? L.color);
    tmpC.toArray(dm.mesh.instanceColor!.array as Float32Array, slot * 3);
    const la = dm.look.array as Float32Array;
    la[slot * 4] = L.rough;
    la[slot * 4 + 1] = L.glow > 0 ? 2 + L.glow : L.metal;
    la[slot * 4 + 2] = hot;
    la[slot * 4 + 3] = GLOBAL_UNIFORMS.uTime.value;
    this.writeMatrix(dm, p, p.p1, p.q1, 1, true);
    p.state = S_SETTLED;
    p.settledSeq = ++this.settledSeq;
    this.settledQ.push(p);
    return true;
  }

  /** Shrink away every piece placed with this owner tag (a heap that goes away). */
  releaseOwned(owner: number): void {
    if (!owner) return;
    for (const p of this.pieces) {
      if (!p.active || p.owner !== owner || p.state !== S_SETTLED) continue;
      this.detachStatic(p);
      p.state = S_SHRINK;
      p.shrinkT = 0;
      this.shrinking.push(p);
    }
  }

  /** Z05 cleanup: every free (ownerless) piece goes: flying ones at once, settled ones shrink away. */
  clearLoose(): void {
    if (!this.ready) return;
    for (const p of this.pieces) {
      if (!p.active || p.owner) continue;
      if (p.state === S_DYNAMIC) this.freePiece(p);
      else if (p.state === S_SETTLED) {
        this.detachStatic(p);
        p.state = S_SHRINK;
        p.shrinkT = 0;
        this.shrinking.push(p);
      }
    }
  }

  private newPiece(): Piece {
    const p = new Piece();
    p.id = this.pieces.length;
    this.pieces.push(p);
    return p;
  }

  private writeFacade(dm: DMesh, slot: number, s: DebrisSpawn, piece: Piece): void {
    const f = s.facade!;
    const [aStyle, aExtra, aAccent, aPiece, aParent] = dm.extras;
    const st = aStyle.array as Float32Array, ex = aExtra.array as Float32Array, ac = aAccent.array as Float32Array;
    const pc = aPiece.array as Float32Array, pa = aParent.array as Float32Array;
    st[slot * 4] = f.style;
    st[slot * 4 + 1] = f.seed;
    st[slot * 4 + 2] = f.floorH;
    st[slot * 4 + 3] = f.baseOff;
    ex[slot * 4] = f.groundH;
    ex[slot * 4 + 1] = f.lit;
    ex[slot * 4 + 2] = 0;
    ex[slot * 4 + 3] = 0;
    tmpC.setHex(f.accent);
    ac[slot * 3] = tmpC.r;
    ac[slot * 3 + 1] = tmpC.g;
    ac[slot * 3 + 2] = tmpC.b;
    // geometry origin (piece centre) in the parent box frame: x/z centred, y from the parent base
    pc[slot * 4] = -f.parent.x * 0.5 + f.offset.x + piece.sx * 0.5;
    pc[slot * 4 + 1] = f.offset.y + piece.sy * 0.5;
    pc[slot * 4 + 2] = -f.parent.z * 0.5 + f.offset.z + piece.sz * 0.5;
    pc[slot * 4 + 3] = 0;
    pa[slot * 4] = f.parent.x;
    pa[slot * 4 + 1] = f.parent.y;
    pa[slot * 4 + 2] = f.parent.z;
    pa[slot * 4 + 3] = 0;
  }

  /** pos is LOCAL (dynamic) → written relative to the root; rootLocal = true for settled poses. */
  private writeMatrix(dm: DMesh, p: Piece, pos: THREE.Vector3, q: THREE.Quaternion, scale: number, rootLocal = false): void {
    if (rootLocal) tmpP.copy(pos);
    else tmpP.set(pos.x - this.root.position.x, pos.y - this.root.position.y, pos.z - this.root.position.z);
    tmpS.set(p.sx * scale, p.sy * scale, p.sz * scale);
    tmpM.compose(tmpP, q, tmpS);
    dm.setMatrix(p.slot, tmpM);
  }

  burst(center: THREE.Vector3, o: { count: number; size: number; look: DebrisLook; color?: number; velocity?: THREE.Vector3; speed?: number; hot?: number }): number {
    if (!this.ready || !center) return 0;
    const n = Math.max(0, Math.min(64, Math.round(o.count)));
    const size = Math.max(0.05, o.size);
    const speed = o.speed ?? 10;
    const s = this.spawnTmp;
    const dir = this.tmpV2;
    const vel = this.tmpV;
    let spawned = 0;
    let rest = 0;
    this.batching = true;
    try {
      for (let i = 0; i < n; i++) {
        const r = Math.random();
        s.shape = o.look === 'glass' ? 'wedge' : r < 0.45 ? 'box' : r < 0.72 ? 'slab' : r < 0.95 ? 'wedge' : 'cylinder';
        const k = 0.45 + Math.random() * 0.55;
        s.half.set(size * k * (0.6 + Math.random() * 0.6), size * k * (s.shape === 'slab' ? 0.28 : 0.5 + Math.random() * 0.5), size * k * (0.6 + Math.random() * 0.6));
        // upper hemisphere, biased up
        dir.set(Math.random() * 2 - 1, 0.25 + Math.random() * 0.9, Math.random() * 2 - 1).normalize();
        s.position.copy(center).addScaledVector(dir, size * (0.6 + Math.random()));
        vel.copy(dir).multiplyScalar(speed * (0.45 + Math.random() * 0.55));
        if (o.velocity) vel.add(o.velocity);
        s.velocity = vel;
        s.angular = undefined;
        s.quaternion = undefined;
        s.look = o.look;
        s.color = o.color;
        s.hot = o.hot;
        s.mass = undefined;
        s.life = undefined;
        s.collide = undefined;
        s.settle = undefined;
        s.facade = undefined;
        if (this.spawn(s) >= 0) spawned++;
        else {
          rest = n - i; // over the body cap: the rest fly as GPU fragments (below)
          break;
        }
      }
    } finally {
      this.batching = false;
    }
    const G = DAMAGE.debris.gpu;
    const hot = Math.min(1, Math.max(0, o.hot ?? 0));
    if (rest > 0) {
      const k = Math.max(1, Math.min(G.split, Math.round(size * 2.5)));
      if (this.gpu(center, o.velocity, rest * k, (size * 1.4) / Math.cbrt(k), o.look, o.color, speed, 0.85, hot) === 0) this.standIn(s);
    }
    // Z06 fringe: a spray of small visual-only fragments around the real pieces (every burst looks lavish)
    if (G.fringe > 0 && n > 0) this.gpu(center, o.velocity, n * G.fringe, size * 1.4 * G.fringeSize, o.look, o.color, speed * G.fringeSpeed, 0.9, hot);
    return spawned;
  }

  /**
   * Z06: visual-only GPU fragments (tumble, bounce twice, settle on the GPU: ~0 CPU, no body). LOCAL position.
   * Returns how many were written (0 = no GPU debris on this device / frame budget used up).
   */
  private gpu(pos: THREE.Vector3, vel: THREE.Vector3 | undefined, count: number, size: number, look: DebrisLook, color: number | undefined, speed: number, spread: number, hot: number): number {
    const fx = this.ctx.fx;
    if (!fx.debris) return 0;
    const ps = Math.max(0.35, this.ctx.quality.current?.particleScale ?? 1);
    const n = Math.min(Math.round(count * ps), DAMAGE.debris.gpu.frameBudget * ps - this.gpuFrame) | 0;
    if (n <= 0) return 0;
    const o = this.gpuOpts;
    o.position.copy(pos);
    if (vel) o.velocity!.copy(vel);
    else o.velocity!.set(0, 0, 0);
    o.count = n;
    o.speed = Math.max(1, speed);
    o.spread = spread;
    o.size = Math.max(0.05, Math.min(2.5, size));
    o.kind = GPU_KIND[look] ?? 'concrete';
    o.color = color ?? ((look as string) === o.kind ? undefined : (LOOKS[look] ?? LOOKS.concrete).color);
    o.heat = hot;
    o.radius = undefined;
    let w = 0;
    try {
      w = fx.debris(o);
    } catch {
      return 0;
    }
    this.gpuFrame += w;
    return w;
  }

  /** Over budget: cheap non-colliding fx fragments instead (throttled). */
  private standIn(s: DebrisSpawn): void {
    if (this.batching) return; // burst() turns the remainder into GPU fragments itself
    // Z06: the piece flies on as a handful of GPU fragments of its own size and look (no body, ~0 CPU)
    const ext = 2 * Math.max(s.half.x, s.half.y, s.half.z);
    const k = Math.max(1, Math.min(DAMAGE.debris.gpu.split, Math.round(ext * 2.5)));
    const col = s.color ?? s.facade?.color;
    if (this.gpu(s.position, s.velocity, k, ext / Math.cbrt(k), s.facade ? 'facade' : s.look, col, 2.5, 1, Math.min(1, s.hot ?? 0)) > 0) return;
    if (this.clock - this.standInT < 0.05) return;
    this.standInT = this.clock;
    const fx = this.ctx.fx;
    const size = Math.max(s.half.x, s.half.y, s.half.z);
    try {
      if (fx.debrisBurst) {
        const kind = s.look === 'metal' || s.look === 'paint' ? 'metal' : s.look === 'glass' ? 'panel' : 'panel';
        fx.debrisBurst({ position: s.position, velocity: s.velocity ?? this.tmpV.set(0, 4, 0), count: 4, size: Math.min(1.5, size), kind });
      } else fx.dust(s.position, 0.5);
    } catch {
      /* fx not ready */
    }
  }

  // ─────────────────────────────── instance budget ───────────────────────────────
  private makeRoom(target: DMesh): void {
    // hard limit: free the oldest settled / shrinking pieces at once
    let guard = 0;
    while ((this.total >= this.instCap + 64 || target.full) && guard++ < 256) {
      const p = this.popOldestSettled() ?? this.shrinking[0];
      if (!p) break;
      this.freePiece(p);
    }
    this.trimInstances(false);
  }

  /** Soft limit: start shrinking the oldest settled pieces while over the instance cap. */
  private trimInstances(all: boolean): void {
    let over = this.total + 1 - this.instCap - this.shrinking.length;
    let guard = 0;
    while (over > 0 && guard++ < (all ? 4096 : 16)) {
      const p = this.popOldestSettled();
      if (!p) break;
      this.detachStatic(p);
      p.state = S_SHRINK;
      p.shrinkT = 0;
      this.shrinking.push(p);
      over--;
    }
  }

  private popOldestSettled(): Piece | null {
    while (this.settledHead < this.settledQ.length) {
      const p = this.settledQ[this.settledHead++];
      if (p.active && p.state === S_SETTLED) {
        this.compactQueue();
        return p;
      }
    }
    this.compactQueue();
    return null;
  }

  private compactQueue(): void {
    if (this.settledHead > 512 && this.settledHead > this.settledQ.length / 2) {
      this.settledQ.splice(0, this.settledHead);
      this.settledHead = 0;
    }
  }

  // ─────────────────────────────── simulation ───────────────────────────────
  fixedUpdate(_dt: number): void {
    /* forces: none (gravity + contacts) */
  }

  postStep(): void {
    const dt = this.ctx.physics.dt;
    this.simT += dt;
    const cfg = DAMAGE.debris;
    const slow2 = cfg.settleSpeed * cfg.settleSpeed;
    for (let i = this.dynamic.length - 1; i >= 0; i--) {
      const p = this.dynamic[i];
      const pb = p.body;
      if (!pb) {
        this.dynamic.splice(i, 1);
        continue;
      }
      const b = pb.body;
      const t = b.translation(_rbT);
      const r = b.rotation(_rbR);
      p.p0.copy(p.p1);
      p.q0.copy(p.q1);
      p.p1.set(t.x, t.y, t.z);
      p.q1.set(r.x, r.y, r.z, r.w);
      if (t.y < KILL_Y || !Number.isFinite(t.y)) {
        this.freePiece(p);
        continue;
      }
      let settle = this.simT - p.born > p.life;
      if (!settle) {
        if (b.isSleeping()) settle = true;
        else {
          const v = b.linvel(_rbV);
          const sp2 = v.x * v.x + v.y * v.y + v.z * v.z;
          if (sp2 < slow2) {
            p.slowT += dt;
            if (p.slowT >= cfg.settleTime) settle = true;
          } else p.slowT = 0;
          // a heavy landing: dust (and sparks for metal) where it hit
          const sp = Math.sqrt(sp2);
          if (p.prevSpeed - sp > cfg.landDv && this.simT - this.dustT > cfg.landDustEvery && p.sx * p.sy * p.sz > 0.03) {
            this.dustT = this.simT;
            this.landing(p, p.prevSpeed - sp);
          }
          p.prevSpeed = sp;
        }
      }
      if (settle) this.settle(p);
    }
  }

  private settle(p: Piece): void {
    const pb = p.body;
    if (pb) {
      pb.body.setLinvel({ x: 0, y: 0, z: 0 }, false);
      pb.body.setAngvel({ x: 0, y: 0, z: 0 }, false);
      pb.body.setEnabled(false);
      pb.body.setTranslation({ x: 0, y: -1000, z: 0 }, false);
      pb.piece = null;
      this.freeBodies.push(pb);
      this.activeBodies--;
      p.body = null;
    }
    const i = this.dynamic.indexOf(p);
    if (i >= 0) this.dynamic.splice(i, 1);
    // freeze the final pose root-local (the root moves with the floating origin)
    p.p1.sub(this.root.position);
    p.p0.copy(p.p1);
    p.q0.copy(p.q1);
    const dm = this.meshes[p.mesh];
    this.writeMatrix(dm, p, p.p1, p.q1, 1, true);
    if (p.fade) {
      p.state = S_SHRINK;
      p.shrinkT = 0;
      this.shrinking.push(p);
    } else {
      p.state = S_SETTLED;
      p.settledSeq = ++this.settledSeq;
      this.settledQ.push(p);
      this.attachStatic(p);
    }
  }

  private landing(p: Piece, dv: number): void {
    const fx = this.ctx.fx;
    const k = Math.min(1, dv / 18) * Math.min(1, 0.4 + Math.max(p.sx, p.sz) * 0.4);
    try {
      if (p.surface === 'metal') fx.sparks(p.p1, UP, Math.min(1, 0.3 + k));
      fx.dust(p.p1, 0.25 + 0.6 * k);
    } catch {
      /* fx not ready */
    }
  }

  private freePiece(p: Piece): void {
    if (!p.active) return;
    this.detachStatic(p);
    if (p.body) {
      const pb = p.body;
      pb.body.setEnabled(false);
      pb.body.setTranslation({ x: 0, y: -1000, z: 0 }, false);
      pb.piece = null;
      this.freeBodies.push(pb);
      this.activeBodies--;
      p.body = null;
      const i = this.dynamic.indexOf(p);
      if (i >= 0) this.dynamic.splice(i, 1);
    }
    if (p.state === S_SHRINK) {
      const i = this.shrinking.indexOf(p);
      if (i >= 0) this.shrinking.splice(i, 1);
    }
    const hi = this.hotList.indexOf(p);
    if (hi >= 0) this.hotList.splice(hi, 1);
    this.meshes[p.mesh].free(p.slot);
    this.total--;
    p.slot = -1;
    p.active = false;
    p.state = S_SETTLED;
    this.freePieces.push(p);
  }

  update(dt: number, alpha: number): void {
    if (!this.ready) return;
    this.clock += dt;
    this.gpuFrame = 0;
    // dynamic pieces: interpolated pose
    for (let i = 0; i < this.dynamic.length; i++) {
      const p = this.dynamic[i];
      this.tmpV.lerpVectors(p.p0, p.p1, alpha);
      this.tmpQ2.slerpQuaternions(p.q0, p.q1, alpha);
      this.writeMatrix(this.meshes[p.mesh], p, this.tmpV, this.tmpQ2, 1);
    }
    // shrinking pieces
    const shrinkTime = Math.max(0.05, DAMAGE.debris.shrinkTime);
    for (let i = this.shrinking.length - 1; i >= 0; i--) {
      const p = this.shrinking[i];
      p.shrinkT += dt;
      const k = 1 - p.shrinkT / shrinkTime;
      if (k <= 0) {
        this.freePiece(p);
        continue;
      }
      this.writeMatrix(this.meshes[p.mesh], p, p.p1, p.q1, k * k * (3 - 2 * k), true);
    }
    this.hotTrails(dt);
    let total = 0;
    for (const m of this.meshes) {
      m.flush();
      m.mesh.visible = m.count > 0; // no draw call (or shadow pass) for an empty mesh
      total += m.count;
    }
    this.total = total;
  }

  /** Hot chunks trail smoke for a few seconds and hiss (steam) in the rain. */
  private hotTrails(dt: number): void {
    if (this.hotList.length === 0) return;
    const cfg = DAMAGE.debris;
    const fx = this.ctx.fx;
    const rain = this.ctx.env?.weather?.rain ?? GLOBAL_UNIFORMS.uRain.value ?? 0;
    const steam = rain > cfg.steamRain && !!fx.steam;
    let smoking = 0;
    for (let i = this.hotList.length - 1; i >= 0; i--) {
      const p = this.hotList[i];
      const age = this.simT - p.born;
      const heat = p.hot * Math.pow(Math.max(0, 1 - age / Math.max(0.1, cfg.hotTime)), 1.6);
      if (!p.active || heat < 0.02) {
        this.hotList.splice(i, 1);
        continue;
      }
      const pos = this.tmpV2;
      if (p.state === S_DYNAMIC) pos.copy(p.p1);
      else pos.copy(p.p1).add(this.root.position);
      if (age < cfg.hotSmoke && smoking < cfg.hotSmokeMax) {
        smoking++;
        p.smokeT -= dt;
        if (p.smokeT <= 0) {
          p.smokeT = cfg.hotSmokeEvery * (1 + this.hotList.length / 12);
          try {
            fx.smoke(pos, 0.1 + 0.25 * heat);
          } catch {
            /* fx not ready */
          }
        }
      }
      if (steam && heat > 0.15) {
        p.steamT -= dt;
        if (p.steamT <= 0) {
          p.steamT = 0.45;
          try {
            fx.steam!(pos, Math.max(0.6, Math.max(p.sx, p.sz)));
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  onOriginShift(): void {
    const d = this.ctx.origin.delta;
    // flying pieces keep their LOCAL samples in sync with their shifted bodies
    for (const p of this.dynamic) {
      p.p0.x -= d.x;
      p.p0.z -= d.z;
      p.p1.x -= d.x;
      p.p1.z -= d.z;
    }
    // keep the root (shifted by core) near the scene origin: re-base the settled instances once it drifts far
    const r = this.root.position;
    if (Math.abs(r.x) > 4096 || Math.abs(r.z) > 4096) {
      const rx = r.x, rz = r.z;
      for (const m of this.meshes) {
        const a = m.mesh.instanceMatrix.array as Float32Array;
        for (let s = 0; s < m.count; s++) {
          const p = m.owners[s];
          if (!p || p.state === S_DYNAMIC) continue;
          a[s * 16 + 12] += rx;
          a[s * 16 + 14] += rz;
          p.p1.x += rx;
          p.p1.z += rz;
          p.p0.copy(p.p1);
        }
        m.markAll();
      }
      r.x = 0;
      r.z = 0;
    }
  }

  clear(): void {
    for (const p of this.pieces) if (p.active) this.freePiece(p);
    this.dynamic.length = 0;
    this.shrinking.length = 0;
    this.settledQ.length = 0;
    this.settledHead = 0;
    this.hotList.length = 0;
    for (const m of this.meshes) {
      m.count = 0;
      m.mesh.count = 0;
      m.owners.fill(null);
    }
    this.total = 0;
    this.activeBodies = 0;
    this.freeBodies.length = 0;
    for (const pb of this.pool) {
      if (pb.body.isEnabled()) pb.body.setEnabled(false);
      pb.piece = null;
      this.freeBodies.push(pb);
    }
    for (const sc of [...this.usedStatics]) if (sc.piece) this.detachStatic(sc.piece);
    for (const sc of this.statics) {
      if (sc.piece) sc.piece.stat = null;
      sc.piece = null;
      sc.col.setEnabled(false);
    }
    this.usedStatics.length = 0;
    this.freeStatics.length = 0;
    for (const sc of this.statics) this.freeStatics.push(sc);
    this.root.position.set(0, 0, 0);
  }
}
