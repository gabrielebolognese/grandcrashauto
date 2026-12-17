import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { RAPIER as R, G, groups } from '../../core/Physics';
import { Rng } from '../../core/rng';
import type { DamageHit, DestructibleHandle, DestructiblePart } from '../damage/types';
import { applyBuoyancy } from '../water/buoyancy';
import { ICECFG, range } from './config';
import { blockGeo, cellGeo, eggGeo, shellGeo } from './geometry';
import { shelfCells, type CellDef, type FrontDef } from './gen';

/**
 * E06 · one live glacier front: ONE BatchedMesh (serac columns, tongue, shelf cells, the frozen secret; moving a piece
 * = its instance matrix) + ONE crack-ribbon mesh (+ the clear-ice block while a secret floats). Static colliders
 * while intact; a calving column becomes a kinematic body pivoting about its sea-side base edge (α = 1.5·g·sinθ/h),
 * then a free Rapier iceberg (buoyancy through O01's applyBuoyancy); shelf cells crack along the Voronoi graph and
 * float off (the nearest few physical, the rest kinematic floes that drift, tilt and bob).
 * Every pose is kept in MESH space (relative to mesh.position, which the floating origin moves with the scene), so
 * nothing here needs an originShift handler: bodies are shifted by core.
 */

export const enum PS {
  Intact,
  Crack,
  Topple,
  Berg,
  Float,
  Sink,
  Gone,
  Hidden,
  Rise,
}
export const enum PK {
  Serac,
  Tongue,
  Cell,
  Egg,
}

export interface FrontHost {
  readonly ctx: GameContext;
  readonly material: THREE.Material;
  readonly crackMaterial: THREE.ShaderMaterial;
  readonly clearMaterial: THREE.Material;
  mem(id: string): FrontMem;
  onCalve(f: Front, p: Piece, phase: 'crack' | 'fall'): void;
  onBerg(f: Front, p: Piece): void;
  onCollapse(f: Front, at: THREE.Vector3): void;
  onSecret(f: Front, p: Piece): void;
  cellsWanted(): number;
  physCellsWanted(): number;
  playerLocal(out: THREE.Vector3): THREE.Vector3;
}

export interface FrontMem {
  calved: Set<number>;
  shelfGone: boolean;
  secretFound: boolean;
  secretAbs: { x: number; z: number } | null;
}

const GRAV = 9.81;
const MOVING = groups(G.WORLD | G.DEBRIS, G.ALL & ~G.WORLD);
const SERAC_SEGS = 96;
const ONE = new THREE.Vector3(1, 1, 1);
const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _c4 = new THREE.Vector4();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };

export class Piece {
  inst = -1;
  part = -1;
  state = PS.Intact;
  t = 0;
  dur = 0;
  theta = 0;
  omega = 0;
  glow = 0;
  vol = 1;
  readonly half = new THREE.Vector3();
  readonly rest = new THREE.Vector3();
  readonly restQ = new THREE.Quaternion();
  readonly pos = new THREE.Vector3();
  readonly q = new THREE.Quaternion();
  readonly pivot = new THREE.Vector3();
  readonly axis = new THREE.Vector3();
  col: RAPIER.Collider | null = null;
  body: RAPIER.RigidBody | null = null;
  dynamic = false;
  hull: Float32Array | null = null;
  points: THREE.Vector3[] | null = null;
  born = 0;
  // floats
  dvx = 0;
  dvz = 0;
  tilt = 0;
  tiltT = 0;
  readonly tAxis = new THREE.Vector3(1, 0, 0);
  readonly q0 = new THREE.Quaternion();
  ph = 0;
  yEq = 0;
  spin = 0;
  push = 0;
  readonly pushDir = new THREE.Vector3();
  constructor(
    readonly kind: PK,
    /** index in def.seracs (serac/tongue) or cells */
    readonly idx: number,
  ) {}
}

export class Front {
  readonly ctx: GameContext;
  mesh: THREE.BatchedMesh | null = null;
  cracks: THREE.Mesh | null = null;
  shell: THREE.Mesh | null = null;
  pieces: Piece[] = [];
  cells: CellDef[] = [];
  /** serac grid: index = col * 4 + row → piece index (−1 none) */
  grid: Int32Array = new Int32Array(0);
  dFront: DestructibleHandle | null = null;
  dShelf: DestructibleHandle | null = null;
  built = false;
  job: Generator<void, void> | null = null;
  clock = 0;
  calveTimes: number[] = [];
  queue: { p: Piece; at: number }[] = [];
  collapsing = false;
  collapseT = 0;
  collapseFade = 0;
  cellT: Float32Array = new Float32Array(0);
  cellSep: Float32Array = new Float32Array(0);
  cellPhys: Uint8Array = new Uint8Array(0);
  egg: Piece | null = null;
  eggAt = -1;
  shelfAcc = 0;
  private crackPos: Float32Array = new Float32Array(0);
  private crackT: Float32Array = new Float32Array(0);
  private crackL: Float32Array = new Float32Array(0);
  private crackNext = 0;
  private crackCap = 0;
  private movers: Piece[] = [];
  private glowing: Piece[] = [];
  private readonly rng: Rng;
  private shellHalf = new THREE.Vector3();

  constructor(
    readonly def: FrontDef,
    readonly host: FrontHost,
  ) {
    this.ctx = host.ctx;
    this.rng = Rng.from(def.hash, 61);
  }

  get mem(): FrontMem {
    return this.host.mem(this.def.id);
  }

  /** Front frame (u along, v seaward, y absolute) → mesh space. */
  frameToMesh(u: number, y: number, v: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.def.yaw);
    const s = Math.sin(this.def.yaw);
    return out.set(u * c + v * s, y - this.def.level, -u * s + v * c);
  }

  /** Mesh space → front frame (u, y, v) */
  meshToFrame(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.def.yaw);
    const s = Math.sin(this.def.yaw);
    return out.set(p.x * c - p.z * s, p.y + this.def.level, p.x * s + p.z * c);
  }

  /** World (LOCAL) → mesh space */
  toMesh(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const m = this.mesh!.position;
    return out.set(p.x - m.x, p.y - m.y, p.z - m.z);
  }

  toWorld(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const m = this.mesh!.position;
    return out.set(p.x + m.x, p.y + m.y, p.z + m.z);
  }

  // ─────────────────────────────── build ───────────────────────────────

  start(): void {
    if (!this.job && !this.built) this.job = this.buildJob();
  }

  /** One slice; true when built (or failed). */
  step(): boolean {
    if (this.built) return true;
    if (!this.job) this.start();
    const r = this.job!.next();
    if (r.done) {
      this.job = null;
      return true;
    }
    return false;
  }

  drain(): void {
    while (!this.step()) {
      /* sync (commands / arrivals) */
    }
  }

  private *buildJob(): Generator<void, void> {
    const geos: THREE.BufferGeometry[] = [];
    try {
      yield* this.buildSteps(geos);
    } finally {
      // an abandoned build (dropped / restored mid-way) leaves no geometry behind
      for (const g of geos) g.dispose();
      geos.length = 0;
    }
  }

  private *buildSteps(geos: THREE.BufferGeometry[]): Generator<void, void> {
    const ctx = this.ctx;
    const d = this.def;
    const mem = this.mem;
    const yawQ = new THREE.Quaternion().setFromAxisAngle(UP, d.yaw);
    // seracs + tongue
    let cols = 0;
    for (const s of d.seracs) cols = Math.max(cols, s.col + 1);
    this.grid = new Int32Array(cols * 4).fill(-1);
    for (let i = 0; i < d.seracs.length; i++) {
      const s = d.seracs[i];
      const key = s.col * 4 + s.row;
      if (mem.calved.has(key)) continue;
      const p = new Piece(s.row === 3 ? PK.Tongue : PK.Serac, i);
      const w = s.w - 0.4;
      const dd = s.v1 - s.v0;
      const h = s.y1 - s.y0;
      p.half.set(w / 2, h / 2, dd / 2);
      p.vol = w * dd * h;
      this.frameToMesh(s.u, (s.y0 + s.y1) / 2, (s.v0 + s.v1) / 2, p.rest);
      p.restQ.copy(yawQ);
      geos.push(p.kind === PK.Tongue ? blockGeo(w, dd, h, s.seed, 0.015, s.y1 - s.yBack) : blockGeo(w, dd, h, s.seed, 0.12));
      if (p.kind === PK.Tongue) {
        const hw = w / 2;
        const hd = dd / 2;
        const hh = h / 2;
        const tb = hh - (s.y1 - s.yBack);
        p.hull = new Float32Array([-hw, -hh, -hd, hw, -hh, -hd, -hw, -hh, hd, hw, -hh, hd, -hw, tb, -hd, hw, tb, -hd, -hw, hh, hd, hw, hh, hd]);
      }
      this.grid[key] = this.pieces.length;
      this.pieces.push(p);
      if (this.pieces.length % 6 === 0) yield;
    }
    // shelf cells
    if (d.shelf && !mem.shelfGone) {
      this.cells = shelfCells(d, Math.round(this.host.cellsWanted() * 1.25)) // +25 %: the ragged edge drops ~1 in 5;
      yield;
      const sh = d.shelf;
      const h = sh.y1 - sh.y0;
      for (let i = 0; i < this.cells.length; i++) {
        const c = this.cells[i];
        const p = new Piece(PK.Cell, i);
        const rel: number[] = [];
        let mx = 0;
        let mz = 0;
        for (let k = 0; k < c.poly.length; k += 2) {
          const x = c.poly[k] - c.cu;
          const z = c.poly[k + 1] - c.cv;
          rel.push(x, z);
          mx = Math.max(mx, Math.abs(x));
          mz = Math.max(mz, Math.abs(z));
        }
        p.half.set(mx, h / 2, mz);
        p.vol = c.area * h;
        this.frameToMesh(c.cu, (sh.y0 + sh.y1) / 2, c.cv, p.rest);
        p.restQ.copy(yawQ);
        geos.push(cellGeo(rel, h, (d.hash ^ (i * 7919)) >>> 0));
        const n = rel.length / 2;
        const hull = new Float32Array(n * 6);
        for (let k = 0; k < n; k++) {
          hull.set([rel[k * 2], -h / 2, rel[k * 2 + 1]], k * 6);
          hull.set([rel[k * 2], h / 2, rel[k * 2 + 1]], k * 6 + 3);
        }
        p.hull = hull;
        this.pieces.push(p);
        if (i % 8 === 7) yield;
      }
      if (d.egg && !mem.secretFound) {
        const p = new Piece(PK.Egg, 0);
        geos.push(eggGeo(d.egg, this.shellHalf));
        p.half.copy(this.shellHalf).multiplyScalar(1.25);
        p.vol = p.half.x * p.half.y * p.half.z * 8;
        this.frameToMesh(0, sh.y0 - p.half.y - 20, (sh.v0 + sh.v1) / 2, p.rest);
        p.restQ.copy(yawQ);
        p.state = PS.Hidden;
        this.egg = p;
        this.pieces.push(p);
      }
    }
    yield;
    // the batch
    let verts = 0;
    for (const g of geos) verts += g.getAttribute('position').count;
    const mesh = new THREE.BatchedMesh(this.pieces.length, verts, 0, this.host.material);
    mesh.name = `ice.front.${d.id}`;
    mesh.userData.owner = 'ice';
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const off = ctx.origin.offset;
    mesh.position.set(d.ax - off.x, d.level, d.az - off.z);
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      const gid = mesh.addGeometry(geos[i]);
      geos[i].dispose();
      p.inst = mesh.addInstance(gid);
      p.pos.copy(p.rest);
      p.q.copy(p.restQ);
      mesh.setMatrixAt(p.inst, _m.compose(p.pos, p.q, ONE));
      const tint = 0.96 + 0.08 * this.rng.next();
      mesh.setColorAt(p.inst, _c4.set(tint, 1, 1, 1));
      if (p.state === PS.Hidden) mesh.setVisibleAt(p.inst, false);
    }
    geos.length = 0;
    ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    yield;
    // crack ribbons
    let edges = 0;
    for (let i = 0; i < this.cells.length; i++) for (const j of this.cells[i].lab) if (j > i || j === -2) edges++;
    this.crackCap = SERAC_SEGS + edges * 3;
    this.crackPos = new Float32Array(this.crackCap * 18);
    this.crackT = new Float32Array(this.crackCap * 6).fill(1e9);
    this.crackL = new Float32Array(this.crackCap * 6).fill(1);
    const cg = new THREE.BufferGeometry();
    cg.setAttribute('position', new THREE.BufferAttribute(this.crackPos, 3));
    cg.setAttribute('aT', new THREE.BufferAttribute(this.crackT, 1));
    cg.setAttribute('aL', new THREE.BufferAttribute(this.crackL, 1));
    const cracks = new THREE.Mesh(cg, this.host.crackMaterial.clone());
    cracks.name = `ice.cracks.${d.id}`;
    cracks.userData.owner = 'ice';
    cracks.frustumCulled = false;
    cracks.visible = false;
    cracks.renderOrder = 5;
    mesh.add(cracks);
    this.cracks = cracks;
    // colliders
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      if (p.state === PS.Intact) p.col = this.staticCollider(p);
      if (i % 10 === 9) yield;
    }
    this.registerD01();
    this.built = true;
  }

  private colDesc(p: Piece, moving = false): RAPIER.ColliderDesc | null {
    const desc = p.hull ? R.ColliderDesc.convexHull(p.hull) : R.ColliderDesc.cuboid(p.half.x, p.half.y, p.half.z);
    if (!desc) return null;
    // moving ice never touches the static world (terrain heightfields, the glacier it left: a column pivoting about a
    // buried base edge would be shot out of the seabed) but carries cars / planes / people and hits other bergs
    desc.setCollisionGroups(moving ? MOVING : groups(G.WORLD)).setFriction(p.kind === PK.Cell ? ICECFG.iceFriction : 0.35).setDensity(ICECFG.density);
    return desc;
  }

  private staticCollider(p: Piece): RAPIER.Collider | null {
    const desc = this.colDesc(p);
    if (!desc) return null;
    this.toWorld(p.rest, _v);
    desc.setTranslation(_v.x, _v.y, _v.z).setRotation({ x: p.restQ.x, y: p.restQ.y, z: p.restQ.z, w: p.restQ.w });
    const col = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(col, { kind: p.kind === PK.Cell ? 'ground' : 'building', material: 'snow' });
    return col;
  }

  private dropStatic(p: Piece): void {
    if (p.col) {
      const w = this.ctx.physics.world;
      if (w.getCollider(p.col.handle)) w.removeCollider(p.col, false);
      p.col = null;
    }
  }

  private makeBody(p: Piece, dynamic: boolean): void {
    const world = this.ctx.physics.world;
    this.toWorld(p.pos, _v);
    const bd = (dynamic ? R.RigidBodyDesc.dynamic() : R.RigidBodyDesc.kinematicPositionBased())
      .setTranslation(_v.x, _v.y, _v.z)
      .setRotation({ x: p.q.x, y: p.q.y, z: p.q.z, w: p.q.w });
    if (dynamic) bd.setLinearDamping(0.05).setAngularDamping(0.15);
    const body = world.createRigidBody(bd);
    const desc = this.colDesc(p, true);
    if (desc) {
      const col = world.createCollider(desc, body);
      this.ctx.physics.tag(col, { kind: p.kind === PK.Cell ? 'ground' : 'building', material: 'snow' });
    } else if (dynamic) body.setAdditionalMass(p.vol * ICECFG.density, true);
    p.body = body;
    p.dynamic = dynamic;
    if (dynamic) {
      this.ctx.physicsBudget?.track(body, { owner: 'ice', priority: 6, onFreeze: () => false });
      if (!p.points) p.points = gridPoints(p.half);
    }
  }

  private dropBody(p: Piece): void {
    if (p.body) {
      const w = this.ctx.physics.world;
      if (w.getRigidBody(p.body.handle)) w.removeRigidBody(p.body);
      p.body = null;
    }
    p.dynamic = false;
  }

  private registerD01(): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const d = this.def;
    // the front: parts = serac columns + tongue blocks (frame-aligned boxes)
    let u0 = Infinity;
    let u1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    const fr = new THREE.Vector3();
    const partPieces: Piece[] = [];
    for (const p of this.pieces) {
      if (p.kind !== PK.Serac && p.kind !== PK.Tongue) continue;
      const s = d.seracs[p.idx];
      u0 = Math.min(u0, s.u - s.w / 2);
      u1 = Math.max(u1, s.u + s.w / 2);
      v0 = Math.min(v0, s.v0);
      v1 = Math.max(v1, s.v1);
      y0 = Math.min(y0, s.y0);
      y1 = Math.max(y1, s.y1);
      partPieces.push(p);
    }
    if (partPieces.length) {
      const cu = (u0 + u1) / 2;
      const cv = (v0 + v1) / 2;
      const cy = (y0 + y1) / 2;
      this.frameToMesh(cu, cy, cv, fr);
      const center = this.toWorld(fr, new THREE.Vector3());
      const parts: DestructiblePart[] = [];
      const cols: number[] = [];
      for (let k = 0; k < partPieces.length; k++) {
        const p = partPieces[k];
        const s = d.seracs[p.idx];
        p.part = k;
        parts.push({ offset: new THREE.Vector3(s.u - cu, (s.y0 + s.y1) / 2 - cy, (s.v0 + s.v1) / 2 - cv), half: p.half.clone(), hp: p.kind === PK.Tongue ? Infinity : ICECFG.seracHp });
        if (p.col) cols.push(p.col.handle);
      }
      this.dFront = dmg.register({
        kind: 'structure',
        material: 'ice',
        center,
        half: new THREE.Vector3((u1 - u0) / 2, (y1 - y0) / 2, (v1 - v0) / 2),
        yaw: d.yaw,
        hp: Infinity,
        parts,
        colliders: cols,
        owner: this,
        height: y1 - d.level,
        onHit: (_h, hit) => this.onFrontHit(hit),
        onPartDestroyed: (h, part) => this.onPartDestroyed(h, part, partPieces[part]),
      });
    }
    // the shelf: parts = cells (hp ∞: a big blast / accumulated damage collapses it as a whole)
    if (this.cells.length && d.shelf) {
      const sh = d.shelf;
      const cu = (sh.u0 + sh.u1) / 2;
      const cv = (sh.v0 + sh.v1) / 2;
      const cy = (sh.y0 + sh.y1) / 2;
      this.frameToMesh(cu, cy, cv, fr);
      const center = this.toWorld(fr, new THREE.Vector3());
      const parts: DestructiblePart[] = [];
      const cols: number[] = [];
      for (const p of this.pieces) {
        if (p.kind !== PK.Cell) continue;
        const c = this.cells[p.idx];
        p.part = parts.length;
        parts.push({ offset: new THREE.Vector3(c.cu - cu, 0, c.cv - cv), half: p.half.clone(), hp: Infinity });
        if (p.col) cols.push(p.col.handle);
      }
      this.dShelf = dmg.register({
        kind: 'structure',
        material: 'ice',
        center,
        half: new THREE.Vector3((sh.u1 - sh.u0) / 2, (sh.y1 - sh.y0) / 2, (sh.v1 - sh.v0) / 2),
        yaw: d.yaw,
        hp: Infinity,
        parts,
        colliders: cols,
        owner: this,
        height: sh.y1 - d.level,
        onHit: (_h, hit) => this.onShelfHit(hit),
      });
    }
  }

  // ─────────────────────────────── damage ───────────────────────────────

  private chipT = 0;
  private onFrontHit(hit: DamageHit): void {
    if (hit.amount < 30 || this.clock - this.chipT < 0.15) return;
    this.chipT = this.clock;
    const ctx = this.ctx;
    ctx.fx.dust(hit.point, Math.min(1.5, hit.amount / 120), 0xeaf6ff);
    ctx.damage?.debris.burst(hit.point, { count: Math.min(8, 2 + Math.round(hit.amount / 60)), size: 1.4, look: 'ice', speed: 9 });
  }

  private onPartDestroyed(h: DestructibleHandle, part: number, p: Piece | undefined): void {
    if (!p || p.kind !== PK.Serac) return;
    // a column behind a standing one: the one in front goes instead (the sea face calves first)
    const s = this.def.seracs[p.idx];
    let target = p;
    for (let row = s.row - 1; row >= 0; row--) {
      const k = this.grid[s.col * 4 + row];
      const q = k >= 0 ? this.pieces[k] : null;
      if (q && (q.state === PS.Intact || q.state === PS.Crack)) target = q;
    }
    if (target !== p) {
      if (h.partHp) h.partHp[part] = ICECFG.seracHp;
      if (h.partHp && target.part >= 0) h.partHp[target.part] = 0;
    }
    this.requestCalve(target, -1);
  }

  private onShelfHit(hit: DamageHit): void {
    if (this.collapsing) return;
    const inp = hit.input;
    const big = (inp.kind === 'explosion' && inp.radius >= ICECFG.collapseRadius) || /nuke/i.test(inp.source ?? '');
    this.shelfAcc += hit.amount;
    if (big || this.shelfAcc >= ICECFG.collapseDamage) {
      const at = new THREE.Vector3().copy(hit.point);
      queueMicrotask(() => this.collapse(at));
    } else if (hit.amount > 40) this.onFrontHit(hit);
  }

  /** Queue a calving (delay < 0 = staggered after the ones already queued this moment). */
  requestCalve(p: Piece, delay: number): boolean {
    if (p.kind !== PK.Serac || p.state !== PS.Intact) return false;
    for (const q of this.queue) if (q.p === p) return false;
    let at = this.clock + Math.max(0, delay);
    if (delay < 0) {
      let last = this.clock - 1;
      for (const q of this.queue) last = Math.max(last, q.at);
      at = Math.max(this.clock, last + range(ICECFG.stagger, this.rng.next()));
    }
    this.queue.push({ p, at });
    return true;
  }

  /** Intact sea-face columns (row 0, or the row now exposed). */
  faceColumns(out: Piece[]): Piece[] {
    out.length = 0;
    const cols = this.grid.length / 4;
    for (let c = 0; c < cols; c++) {
      for (let row = 0; row < 3; row++) {
        const k = this.grid[c * 4 + row];
        const p = k >= 0 ? this.pieces[k] : null;
        if (!p || (p.state !== PS.Intact && p.state !== PS.Crack)) continue; // gone: the row behind is the face now
        let queued = false;
        for (const q of this.queue) if (q.p === p) queued = true;
        if (p.state === PS.Intact && !queued) out.push(p);
        break;
      }
    }
    return out;
  }

  private beginCrack(p: Piece): void {
    const s = this.def.seracs[p.idx];
    p.state = PS.Crack;
    p.t = 0;
    p.dur = range(ICECFG.crackS, this.rng.next());
    p.glow = 1.2;
    this.glowing.push(p);
    this.mem.calved.add(s.col * 4 + s.row);
    if (this.dFront?.partHp && p.part >= 0) this.dFront.partHp[p.part] = 0;
    // the crack: down the landward face (it stays on the ice behind, glowing), across the top
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const side = new THREE.Vector3();
    const c = Math.cos(this.def.yaw);
    const sn = Math.sin(this.def.yaw);
    side.set(c, 0, -sn).multiplyScalar(1.6);
    let prevU = s.u + (this.rng.next() - 0.5) * s.w * 0.3;
    let prevY = s.y1;
    const n = 5;
    for (let k = 1; k <= n; k++) {
      const y = s.y1 - ((s.y1 - this.def.level) * k) / n;
      const u = s.u + (this.rng.next() - 0.5) * s.w * 0.5;
      this.frameToMesh(prevU, prevY, s.v0 - 0.4, a);
      this.frameToMesh(u, y, s.v0 - 0.4, b);
      this.addCrack(a, b, side, this.clock + (k - 1) * 0.06, 14);
      prevU = u;
      prevY = y;
    }
    // across the top, along the back edge
    const fw = new THREE.Vector3(sn, 0, c).multiplyScalar(1.4);
    this.frameToMesh(s.u - s.w / 2, s.y1 + 0.3, s.v0 + 0.5, a);
    this.frameToMesh(s.u + s.w / 2, s.y1 + 0.3, s.v0 + 0.5, b);
    this.addCrack(a, b, fw, this.clock, 10);
    this.host.onCalve(this, p, 'crack');
  }

  private beginTopple(p: Piece): void {
    const s = this.def.seracs[p.idx];
    p.state = PS.Topple;
    p.t = 0;
    p.theta = ICECFG.theta0;
    p.omega = ICECFG.omega0;
    this.dropStatic(p);
    // pivot: the sea-side bottom edge; axis: along the front (+u), a +θ turn sends the top seaward
    this.frameToMesh(s.u, s.y0, s.v1, p.pivot);
    const c = Math.cos(this.def.yaw);
    const sn = Math.sin(this.def.yaw);
    p.axis.set(c, 0, -sn);
    this.poseTopple(p);
    this.makeBody(p, false);
    this.movers.push(p);
  }

  private poseTopple(p: Piece): void {
    _q.setFromAxisAngle(p.axis, p.theta);
    p.pos.copy(p.rest).sub(p.pivot).applyQuaternion(_q).add(p.pivot);
    p.q.copy(_q).multiply(p.restQ);
  }

  private toBerg(p: Piece): void {
    // velocity of the COM about the pivot at the hand-off
    _w.copy(p.axis).multiplyScalar(p.omega);
    _v.copy(p.pos).sub(p.pivot);
    const lin = new THREE.Vector3().crossVectors(_w, _v);
    this.dropBody(p);
    this.makeBody(p, true);
    const b = p.body!;
    b.setLinvel({ x: lin.x, y: lin.y, z: lin.z }, true);
    b.setAngvel({ x: _w.x, y: _w.y, z: _w.z }, true);
    p.state = PS.Berg;
    p.born = this.clock;
    p.yEq = p.pos.y;
    this.host.onCalve(this, p, 'fall');
    this.host.onBerg(this, p);
  }

  /** Physical berg → kinematic floe that bobs and drifts (the tier cap). */
  demote(p: Piece): void {
    if (p.state !== PS.Berg && !(p.state === PS.Float && p.dynamic)) return;
    const b = p.body;
    if (b && this.ctx.physics.world.getRigidBody(b.handle)) {
      const t = b.translation(_t as RAPIER.Vector);
      const r = b.rotation(_r as RAPIER.Rotation);
      this.toMesh(_v.set(t.x, t.y, t.z), p.pos);
      p.q.set(r.x, r.y, r.z, r.w);
      const lv = b.linvel(_t as RAPIER.Vector);
      p.dvx = lv.x;
      p.dvz = lv.z;
    }
    this.dropBody(p);
    p.q0.copy(p.q);
    p.state = PS.Float;
    p.t = 0;
    p.tilt = 0;
    p.tiltT = 0;
    p.ph = this.rng.next() * 6.28;
    p.spin = (this.rng.next() - 0.5) * 0.01;
    p.yEq = Math.min(p.pos.y, p.yEq);
    this.makeBody(p, false);
  }

  /** Floating berg → sinks away (the total cap). */
  sink(p: Piece): void {
    if (p.state === PS.Berg) this.demote(p);
    if (p.state !== PS.Float) return;
    p.state = PS.Sink;
    p.t = 0;
  }

  // ─────────────────────────────── shelf collapse ───────────────────────────────

  collapse(atWorld: THREE.Vector3 | null): boolean {
    if (this.collapsing || !this.built || !this.cells.length) return false;
    const d = this.def;
    const sh = d.shelf!;
    // impact → front frame → nearest cell
    const fr = new THREE.Vector3();
    if (atWorld) this.meshToFrame(this.toMesh(atWorld, _v), fr);
    else fr.set((sh.u0 + sh.u1) / 2, sh.y1, sh.v0 + (sh.v1 - sh.v0) * 0.35);
    let start = 0;
    let best = Infinity;
    for (let i = 0; i < this.cells.length; i++) {
      const c = this.cells[i];
      const dd = (c.cu - fr.x) ** 2 + (c.cv - fr.z) ** 2;
      if (dd < best) {
        best = dd;
        start = i;
      }
    }
    // Dijkstra on the cell graph (crack fronts at crackSpeed)
    const n = this.cells.length;
    const T = new Float32Array(n).fill(Infinity);
    const done = new Uint8Array(n);
    T[start] = Math.sqrt(best) / ICECFG.crackSpeed;
    for (let it = 0; it < n; it++) {
      let k = -1;
      for (let i = 0; i < n; i++) if (!done[i] && (k < 0 || T[i] < T[k])) k = i;
      if (k < 0 || T[k] === Infinity) break;
      done[k] = 1;
      const ck = this.cells[k];
      for (const j of ck.lab) {
        if (j < 0 || done[j]) continue;
        const cj = this.cells[j];
        const t = T[k] + Math.sqrt((cj.cu - ck.cu) ** 2 + (cj.cv - ck.cv) ** 2) / ICECFG.crackSpeed;
        if (t < T[j]) T[j] = t;
      }
    }
    for (let i = 0; i < n; i++) if (T[i] === Infinity) T[i] = 3;
    this.cellT = T;
    // the cells nearest the player go physical (they carry you and tip you off); the rest are kinematic floes
    this.cellPhys = new Uint8Array(n);
    const pl = this.host.playerLocal(new THREE.Vector3());
    const order: number[] = [];
    const dist = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const p = this.cellPiece(i);
      if (!p) continue;
      this.toWorld(p.pos, _v);
      dist[i] = _v.distanceToSquared(pl);
      order.push(i);
    }
    order.sort((a2, b2) => dist[a2] - dist[b2]);
    const nPhys = this.host.physCellsWanted();
    for (let k = 0; k < order.length && k < nPhys; k++) if (dist[order[k]] < 1500 * 1500) this.cellPhys[order[k]] = 1;
    this.cellSep = new Float32Array(n);
    for (let i = 0; i < n; i++) this.cellSep[i] = T[i] + 1.2 + this.rng.next() * 0.8;
    // the crack ribbons along every inner edge + the landward edge
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const m0 = new THREE.Vector3();
    const side = new THREE.Vector3();
    const y = sh.y1 + 0.35;
    const now = this.clock;
    for (let i = 0; i < n; i++) {
      const c = this.cells[i];
      const np = c.poly.length / 2;
      for (let k = 0; k < np; k++) {
        const j = c.lab[k];
        if (!(j > i || j === -2)) continue;
        const k1 = (k + 1) % np;
        const ax = c.poly[k * 2];
        const az = c.poly[k * 2 + 1];
        const bx = c.poly[k1 * 2];
        const bz = c.poly[k1 * 2 + 1];
        const t0 = Math.min(T[i], j >= 0 ? T[j] : T[i]);
        const len = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2);
        // grow from the end nearer the earlier cell's centre
        const ci = j >= 0 && T[j] < T[i] ? this.cells[j] : c;
        const fromA = (ax - ci.cu) ** 2 + (az - ci.cv) ** 2 <= (bx - ci.cu) ** 2 + (bz - ci.cv) ** 2;
        const sx = fromA ? ax : bx;
        const sz = fromA ? az : bz;
        const ex = fromA ? bx : ax;
        const ez = fromA ? bz : az;
        // 3 jagged sub-segments
        const nx = -(ez - sz) / (len || 1);
        const nz = (ex - sx) / (len || 1);
        let px = sx;
        let pz = sz;
        for (let s = 1; s <= 3; s++) {
          const f = s / 3;
          const jit = s < 3 ? (this.rng.next() - 0.5) * Math.min(10, len * 0.15) : 0;
          const qx = sx + (ex - sx) * f + nx * jit;
          const qz = sz + (ez - sz) * f + nz * jit;
          this.frameToMesh(px, y, pz, a);
          this.frameToMesh(qx, y, qz, b);
          m0.subVectors(b, a);
          side.set(-m0.z, 0, m0.x).normalize().multiplyScalar(j === -2 ? 3.2 : 2.4);
          this.addCrack(a, b, side, now + t0 + ((s - 1) / 3) * (len / ICECFG.crackSpeed), 9 + this.rng.next() * 3, true);
          px = qx;
          pz = qz;
        }
      }
    }
    this.collapsing = true;
    this.collapseT = 0;
    this.collapseFade = 1;
    for (const p of this.pieces) if (p.kind === PK.Cell && p.state === PS.Intact) p.state = PS.Crack;
    this.dShelf?.unregister();
    this.dShelf = null;
    this.mem.shelfGone = true;
    if (this.egg) this.eggAt = 3;
    this.frameToMesh(this.cells[start].cu, sh.y1, this.cells[start].cv, a);
    this.host.onCollapse(this, this.toWorld(a, new THREE.Vector3()));
    return true;
  }

  private separate(p: Piece, dynamic: boolean): void {
    const d = this.def;
    const c = this.cells[p.idx];
    this.dropStatic(p);
    // outward: from the first cracked cell (the impact) to this one, in mesh space
    let k0 = 0;
    for (let i = 1; i < this.cellT.length; i++) if (this.cellT[i] < this.cellT[k0]) k0 = i;
    const c0 = this.cells[k0];
    let du = c.cu - c0.cu;
    let dv = c.cv - c0.cv + 30; // a bias out to sea (the shelf leaves its front)
    const l = Math.sqrt(du * du + dv * dv) || 1;
    du /= l;
    dv /= l;
    const cy = Math.cos(d.yaw);
    const sy = Math.sin(d.yaw);
    const dx = du * cy + dv * sy;
    const dz = -du * sy + dv * cy;
    const sp = range(ICECFG.driftSpeed, this.rng.next());
    p.dvx = dx * sp;
    p.dvz = dz * sp;
    p.tAxis.set(dz, 0, -dx).normalize(); // up × drift: the outward side dips
    p.tiltT = ((5 + this.rng.next() * (ICECFG.tiltMax - 5)) * Math.PI) / 180;
    p.tilt = 0;
    p.ph = this.rng.next() * 6.28;
    p.spin = (this.rng.next() - 0.5) * 0.012;
    p.q0.copy(p.q);
    p.yEq = p.rest.y;
    p.t = 0;
    p.state = PS.Float;
    p.pushDir.set(dx, 0, dz);
    p.push = dynamic ? 6 : 0;
    this.makeBody(p, dynamic);
    if (dynamic && p.body) p.body.setLinvel({ x: p.dvx, y: 0, z: p.dvz }, true);
    this.movers.push(p);
  }

  // ─────────────────────────────── per step ───────────────────────────────

  fixedUpdate(dt: number): void {
    if (!this.built) return;
    const world = this.ctx.physics.world;
    for (let i = 0; i < this.movers.length; i++) {
      const p = this.movers[i];
      switch (p.state) {
        case PS.Topple: {
          const h = p.half.y * 2;
          const alpha = (1.5 * GRAV * Math.sin(p.theta)) / h;
          p.omega += alpha * dt;
          p.theta += p.omega * dt;
          this.poseTopple(p);
          this.kinematic(p);
          if (p.theta >= ICECFG.handoff) this.toBerg(p);
          break;
        }
        case PS.Berg: {
          const b = p.body;
          if (!b || !world.getRigidBody(b.handle)) break;
          if (b.isSleeping()) break;
          applyBuoyancy(b, p.points!, p.vol, dt, { drag: ICECFG.drag, angDrag: ICECFG.angDrag, density: 1000 });
          const t = b.translation(_t as RAPIER.Vector);
          const yy = t.y - this.mesh!.position.y;
          p.yEq += (yy - p.yEq) * Math.min(1, dt * 0.5);
          if (yy < -(p.half.y * 2 + 80)) {
            // came down on dry land (no water to hold it, no terrain contact for moving ice): gone
            this.dropBody(p);
            p.state = PS.Gone;
            this.mesh!.setVisibleAt(p.inst, false);
          }
          break;
        }
        case PS.Float: {
          if (p.dynamic) {
            const b = p.body;
            if (!b || !world.getRigidBody(b.handle)) break;
            applyBuoyancy(b, p.points!, p.vol, dt, { drag: ICECFG.drag, angDrag: ICECFG.angDrag });
            if (p.push > 0) {
              // the unsupported side dips: a downward push on the outward edge for the first seconds
              p.push -= dt;
              const t = b.translation(_t as RAPIER.Vector);
              const f = 0.22 * b.mass() * GRAV * dt;
              b.applyImpulseAtPoint({ x: 0, y: -f, z: 0 }, { x: t.x + p.pushDir.x * p.half.x * 0.85, y: t.y, z: t.z + p.pushDir.z * p.half.z * 0.85 }, true);
            }
            break;
          }
          p.t += dt;
          const decay = Math.exp(-dt / 60);
          p.dvx *= decay;
          p.dvz *= decay;
          p.pos.x += p.dvx * dt;
          p.pos.z += p.dvz * dt;
          if (p.tiltT > 0) p.tilt = p.tiltT * (1 - Math.exp(-p.t / 3));
          const bob = Math.sin(p.t * 0.55 + p.ph) * ICECFG.bob;
          p.pos.y = p.yEq - Math.sin(p.tilt) * Math.min(p.half.x, p.half.z) * 0.35 + bob;
          _q.setFromAxisAngle(p.tAxis, p.tilt + Math.sin(p.t * 0.4 + p.ph) * 0.015);
          _q2.setFromAxisAngle(UP, p.spin * p.t);
          p.q.copy(_q).multiply(_q2).multiply(p.q0);
          this.kinematic(p);
          break;
        }
        case PS.Sink: {
          p.t += dt;
          p.pos.y -= dt * (1 + p.t * 0.15);
          this.kinematic(p);
          if (p.t > 30) {
            this.dropBody(p);
            p.state = PS.Gone;
            this.mesh!.setVisibleAt(p.inst, false);
          }
          break;
        }
        case PS.Rise: {
          p.t += dt;
          const k = Math.min(1, p.t / 10);
          const e = 1 - (1 - k) * (1 - k) * (1 - k);
          p.pos.y = p.rest.y + (p.yEq - p.rest.y) * e + Math.sin(p.t * 0.8) * 0.4 * k;
          _q.setFromAxisAngle(UP, p.t * 0.02);
          p.q.copy(_q).multiply(p.restQ);
          this.kinematic(p);
          if (k >= 1) {
            p.state = PS.Float;
            p.t = 0;
            p.q0.copy(p.q);
            p.tiltT = 0;
            p.spin = 0.01;
            p.dvx = p.dvz = 0;
          }
          break;
        }
        default:
          break;
      }
    }
  }

  private kinematic(p: Piece): void {
    const b = p.body;
    if (!b || p.dynamic) return;
    this.toWorld(p.pos, _v);
    _t.x = _v.x;
    _t.y = _v.y;
    _t.z = _v.z;
    b.setNextKinematicTranslation(_t);
    _r.x = p.q.x;
    _r.y = p.q.y;
    _r.z = p.q.z;
    _r.w = p.q.w;
    b.setNextKinematicRotation(_r);
  }

  update(dt: number): void {
    if (!this.built || !this.mesh) return;
    this.clock += dt;
    const mesh = this.mesh;
    const world = this.ctx.physics.world;
    // queued calvings
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const q = this.queue[i];
      if (q.at > this.clock) continue;
      this.queue.splice(i, 1);
      if (q.p.state === PS.Intact) this.beginCrack(q.p);
    }
    // cracks → topple (in pieces' own clocks)
    for (const p of this.glowing) {
      if (p.state === PS.Crack && p.kind === PK.Serac) {
        p.t += dt;
        // a shudder before the lean
        _q.setFromAxisAngle(this.tmpAxis(p), Math.sin(p.t * 40) * 0.0015);
        p.q.copy(_q).multiply(p.restQ);
        mesh.setMatrixAt(p.inst, _m.compose(p.pos, p.q, ONE));
        if (p.t >= p.dur) this.beginTopple(p);
      }
    }
    // shelf collapse clock
    if (this.collapsing) {
      this.collapseT += dt;
      const tC = this.collapseT;
      for (const p of this.pieces) {
        if (p.kind !== PK.Cell || p.state !== PS.Crack) continue;
        const ti = this.cellT[p.idx];
        if (tC >= ti && p.glow <= 0) {
          p.glow = 1.4;
          this.glowing.push(p);
        }
        if (tC >= this.cellSep[p.idx]) this.separate(p, this.cellPhys[p.idx] === 1);
      }
      if (tC > 8) this.collapseFade = Math.max(0, this.collapseFade - dt / 6);
      if (this.egg && this.eggAt >= 0 && tC >= this.eggAt) {
        this.eggAt = -1;
        this.reveal(this.egg);
      }
    }
    // glow
    for (let i = this.glowing.length - 1; i >= 0; i--) {
      const p = this.glowing[i];
      p.glow = Math.max(0, p.glow - dt * (p.kind === PK.Cell ? 0.25 : 0.5));
      mesh.getColorAt(p.inst, _c4);
      _c4.w = 1 + p.glow;
      mesh.setColorAt(p.inst, _c4);
      if (p.glow <= 0 && p.state !== PS.Crack) this.glowing.splice(i, 1);
      else if (p.glow <= 0 && p.kind === PK.Cell) this.glowing.splice(i, 1);
    }
    // moving pieces → instance matrices (dynamic: straight from the body)
    for (let i = this.movers.length - 1; i >= 0; i--) {
      const p = this.movers[i];
      if (p.state === PS.Gone) {
        this.movers.splice(i, 1);
        continue;
      }
      if (p.dynamic && p.body && world.getRigidBody(p.body.handle)) {
        const t = p.body.translation(_t as RAPIER.Vector);
        const r = p.body.rotation(_r as RAPIER.Rotation);
        this.toMesh(_v.set(t.x, t.y, t.z), p.pos);
        p.q.set(r.x, r.y, r.z, r.w);
      }
      mesh.setMatrixAt(p.inst, _m.compose(p.pos, p.q, ONE));
    }
    // the secret's clear block follows its piece
    const egg = this.egg;
    if (egg && this.shell && egg.state !== PS.Hidden) {
      this.toWorld(egg.pos, this.shell.position);
      this.shell.quaternion.copy(egg.q);
      _c4.set(1, 1, 1, 1.5 + Math.sin(this.clock * 2.2) * 0.35);
      mesh.setColorAt(egg.inst, _c4);
    }
    const cm = this.cracks!.material as THREE.ShaderMaterial;
    cm.uniforms.uTime.value = this.clock;
    cm.uniforms.uFade.value = this.collapsing ? this.collapseFade : 1;
  }

  private _ax = new THREE.Vector3();
  private tmpAxis(_p: Piece): THREE.Vector3 {
    return this._ax.set(Math.cos(this.def.yaw), 0, -Math.sin(this.def.yaw));
  }

  private cellPiece(i: number): Piece | null {
    for (const p of this.pieces) if (p.kind === PK.Cell && p.idx === i) return p;
    return null;
  }

  private reveal(p: Piece): void {
    if (!this.mesh) return;
    const d = this.def;
    p.state = PS.Rise;
    p.t = 0;
    p.yEq = p.half.y * 0.25; // ~ 12 % of the block above the water (mesh y 0 = sea level)
    p.pos.copy(p.rest);
    this.mesh.setVisibleAt(p.inst, true);
    const g = shellGeo(this.shellHalf, d.hash);
    const shell = new THREE.Mesh(g, this.host.clearMaterial);
    shell.name = `ice.secret.${d.id}`;
    shell.userData.owner = 'ice';
    shell.userData.noOriginShift = true; // positioned from the batch every frame
    shell.renderOrder = 4;
    this.ctx.engine.scene.add(shell);
    this.shell = shell;
    this.toWorld(p.pos, shell.position);
    this.makeBody(p, false);
    this.movers.push(p);
    this.glowing.push(p);
    p.glow = 1;
    this.host.onSecret(this, p);
  }

  private addCrack(a: THREE.Vector3, b: THREE.Vector3, side: THREE.Vector3, t: number, life: number, shelf = false): void {
    if (!this.cracks || this.crackCap === 0) return;
    let seg: number;
    if (shelf) {
      // shelf cracks fill the space after the serac ring (written once per collapse)
      seg = SERAC_SEGS + this.shelfSeg++;
      if (seg >= this.crackCap) return;
    } else {
      seg = this.crackNext;
      this.crackNext = (this.crackNext + 1) % SERAC_SEGS;
    }
    const P = this.crackPos;
    const o = seg * 18;
    const hx = side.x * 0.5;
    const hy = side.y * 0.5;
    const hz = side.z * 0.5;
    const ax0 = a.x - hx, ay0 = a.y - hy, az0 = a.z - hz;
    const ax1 = a.x + hx, ay1 = a.y + hy, az1 = a.z + hz;
    const bx0 = b.x - hx * 0.5, by0 = b.y - hy * 0.5, bz0 = b.z - hz * 0.5;
    const bx1 = b.x + hx * 0.5, by1 = b.y + hy * 0.5, bz1 = b.z + hz * 0.5;
    P.set([ax0, ay0, az0, bx0, by0, bz0, bx1, by1, bz1, ax0, ay0, az0, bx1, by1, bz1, ax1, ay1, az1], o);
    const tb = t + a.distanceTo(b) / ICECFG.crackSpeed;
    const T = this.crackT;
    const L = this.crackL;
    const v = seg * 6;
    T[v] = t;
    T[v + 1] = tb;
    T[v + 2] = tb;
    T[v + 3] = t;
    T[v + 4] = tb;
    T[v + 5] = t;
    for (let k = 0; k < 6; k++) L[v + k] = life;
    const g = this.cracks.geometry;
    (g.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (g.getAttribute('aT') as THREE.BufferAttribute).needsUpdate = true;
    (g.getAttribute('aL') as THREE.BufferAttribute).needsUpdate = true;
    this.cracks.visible = true;
  }
  private shelfSeg = 0;

  // ─────────────────────────────── queries ───────────────────────────────

  counts(out: { bergs: number; phys: number; floes: number }): void {
    for (const p of this.pieces) {
      if (p.kind === PK.Serac && (p.state === PS.Berg || p.state === PS.Float || p.state === PS.Sink)) {
        out.bergs++;
        if (p.dynamic) out.phys++;
      }
      if (p.kind === PK.Cell && p.state === PS.Float) out.floes++;
    }
  }

  /** ABSOLUTE centre of the sea face (u 0, v = the face) */
  faceAbs(out: { x: number; z: number; y: number }): { x: number; z: number; y: number } {
    let v = 0;
    for (const s of this.def.seracs) if (s.row === 0) v = Math.max(v, s.v1);
    const c = Math.cos(this.def.yaw);
    const sn = Math.sin(this.def.yaw);
    out.x = this.def.ax + v * sn;
    out.z = this.def.az + v * c;
    out.y = this.def.level + this.def.H;
    return out;
  }

  dispose(): void {
    const ctx = this.ctx;
    this.job?.return(undefined);
    this.job = null;
    this.dFront?.unregister();
    this.dShelf?.unregister();
    this.dFront = this.dShelf = null;
    for (const p of this.pieces) {
      this.dropStatic(p);
      this.dropBody(p);
    }
    this.pieces.length = 0;
    this.movers.length = 0;
    this.glowing.length = 0;
    this.queue.length = 0;
    if (this.cracks) {
      this.cracks.removeFromParent();
      this.cracks.geometry.dispose();
      (this.cracks.material as THREE.Material).dispose();
      this.cracks = null;
    }
    if (this.mesh) {
      ctx.engine.scene.remove(this.mesh);
      this.mesh.dispose();
      this.mesh = null;
    }
    if (this.shell) {
      ctx.engine.scene.remove(this.shell);
      this.shell.geometry.dispose();
      this.shell = null;
    }
    this.built = false;
  }
}

/** Buoyancy sample points: a grid through the box, more layers along the long axes (2–4 per axis). */
function gridPoints(h: THREE.Vector3): THREE.Vector3[] {
  const m = Math.min(h.x, h.y, h.z);
  const nx = Math.max(2, Math.min(4, Math.round(h.x / m) + 1));
  const ny = Math.max(2, Math.min(4, Math.round(h.y / m) + 1));
  const nz = Math.max(2, Math.min(4, Math.round(h.z / m) + 1));
  const out: THREE.Vector3[] = [];
  for (let a = 0; a < nx; a++)
    for (let b = 0; b < ny; b++)
      for (let c = 0; c < nz; c++) out.push(new THREE.Vector3(((a + 0.5) / nx - 0.5) * 2 * h.x, ((b + 0.5) / ny - 0.5) * 2 * h.y, ((c + 0.5) / nz - 0.5) * 2 * h.z));
  return out;
}
