import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { BodyInterpolator, G, groups } from '../../core/Physics';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import type { DestructibleHandle } from '../damage/types';
import type { Crane } from './Crane';
import type { Load } from './TowerCrane';
import { CRANES } from './config';
import { cabinGeo, columnGeo, fenceGeo, frameGeo, ibeamGeo, pipeGeo } from './geo';
import type { CraneSiteInfo } from './types';

const UP = new THREE.Vector3(0, 1, 0);
const STOREY = 3.6;
const FLOORS = 5;
const NX = 3, NZ = 2; // column grid (2 × 1 bays)
const NCOL = NX * NZ * FLOORS;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _p = new THREE.Vector3();
const _o = new THREE.Object3D();
const ZERO = { x: 0, y: 0, z: 0 };

export const SITE_NAMES = ['Rook & Daughters Construction', 'Harbor Steel Works', 'Marlin Build Co.', 'Kestrel Frameworks', 'Solano Tower Partners', 'Dunmore Civil', 'Pelican Heights (under construction)', 'Aurelia Residences Phase II'];

export interface SiteShared {
  column: THREE.BufferGeometry;
  cabin: THREE.BufferGeometry;
  pipe: THREE.BufferGeometry;
  beam: THREE.BufferGeometry;
  mat: THREE.Material;
}

export function createSiteShared(mat: THREE.Material): SiteShared {
  return { column: columnGeo(STOREY), cabin: cabinGeo(), pipe: pipeGeo(), beam: ibeamGeo(), mat };
}

export interface SiteHost {
  spawnCrane(kind: 'crawler' | 'tower', x: number, z: number, yaw: number, site: number): Crane | null;
  removeCrane(c: Crane): void;
  makeLoad(kind: 'block' | 'bundle', x: number, y: number, z: number, yaw: number): Load | null;
  removeLoad(l: Load): void;
}

interface Piece {
  body: RAPIER.RigidBody;
  interp: BodyInterpolator;
  mesh: THREE.InstancedMesh;
  slot: number;
  lx: number;
  ly: number;
  lz: number;
  dirty: number;
}

/**
 * Y06 · a construction site: a fenced lot (gate toward the street / the target), a 5-storey steel skeleton (columns +
 * floor frames as ONE D03 structure: knocking 2 ground-floor corner columns folds it), stacked pipes and I-beams
 * (sleeping bodies that roll when hit), 2 site-cabin stacks (D01: they burst), a concrete block + a beam bundle for
 * the tower crane, the tower crane next to the skeleton and the crawler crane facing the target building. One
 * top-level root (shifted by core; skeleton / piece instances are written relative to it). 6 draw calls + the cranes.
 */
export class Site implements CraneSiteInfo {
  readonly position: THREE.Vector3;
  readonly name: string;
  readonly w: number;
  readonly d: number;
  private readonly root = new THREE.Group();
  private readonly cols: THREE.InstancedMesh;
  private readonly frames: THREE.InstancedMesh;
  private readonly cabins: THREE.InstancedMesh;
  private readonly pipes: THREE.InstancedMesh;
  private readonly beams: THREE.InstancedMesh;
  private readonly fenceGeo: THREE.BufferGeometry;
  private readonly frameGeo: THREE.BufferGeometry;
  private struct: StructureHandle | null = null;
  private readonly statics: RAPIER.Collider[] = [];
  private readonly cabinHandles: DestructibleHandle[] = [];
  private readonly pieces: Piece[] = [];
  readonly cranes: Crane[] = [];
  private readonly loads: Load[] = [];
  private readonly cos: number;
  private readonly sin: number;

  constructor(private ctx: GameContext, readonly id: number, pos: THREE.Vector3, readonly yaw: number, w: number, d: number, seed: number, target: THREE.Vector3 | null, private host: SiteHost, sh: SiteShared, name?: string) {
    this.position = pos.clone();
    this.w = THREE.MathUtils.clamp(w, 24, 60);
    this.d = THREE.MathUtils.clamp(d, 20, 45);
    this.name = name ?? SITE_NAMES[(seed >>> 0) % SITE_NAMES.length];
    this.cos = Math.cos(yaw);
    this.sin = Math.sin(yaw);
    const W = this.w, D = this.d;
    const scene = ctx.engine.scene;
    this.root.name = 'cranes.site';
    this.root.userData.owner = 'cranes';
    this.root.position.copy(this.position);
    scene.add(this.root);
    // fence
    this.fenceGeo = fenceGeo(W, D);
    const fence = new THREE.Mesh(this.fenceGeo, sh.mat);
    fence.rotation.y = yaw;
    fence.receiveShadow = true;
    this.root.add(fence);
    // skeleton
    const Ws = THREE.MathUtils.clamp(W * 0.38, 10, 16), Ds = THREE.MathUtils.clamp(D * 0.3, 7, 10);
    const sx = -W / 2 + Ws / 2 + 3, sz = -D / 2 + Ds / 2 + 3;
    this.frameGeo = frameGeo(Ws, Ds, NX - 1, NZ - 1);
    const inst = (g: THREE.BufferGeometry, n: number, name: string) => {
      const m = new THREE.InstancedMesh(g, sh.mat, n);
      m.name = name;
      m.castShadow = true;
      m.receiveShadow = true;
      m.frustumCulled = true; // T1 hook (HEALTH-923-b): culled; spheres refreshed on every instance write
      this.root.add(m);
      return m;
    };
    this.cols = inst(sh.column, NCOL, 'cranes.columns');
    this.frames = inst(this.frameGeo, FLOORS, 'cranes.frames');
    this.cabins = inst(sh.cabin, 2, 'cranes.cabins');
    this.pipes = inst(sh.pipe, 6, 'cranes.pipes');
    this.beams = inst(sh.beam, 4, 'cranes.beams');
    this.buildSkeleton(sx, sz, Ws, Ds);
    // cabins (front left)
    this.cabin(0, -W / 2 + 4.2, D / 2 - 2.6);
    this.cabin(1, -W / 2 + 4.2 + 7, D / 2 - 2.6);
    // stacks: pipes (3-2-1) on the left, I-beams by the skeleton
    const px = -W / 2 + 4.5, pz = D / 2 - 9;
    let k = 0;
    for (let row = 0; row < 3; row++) for (let i = 0; i < 3 - row; i++) this.piece('pipe', k++, px, 0.36 + row * 0.62, pz + (i - (2 - row) / 2) * 0.72);
    for (let i = 0; i < 4; i++) this.piece('beam', i, sx + Ws / 2 - 3, 0.25 + (i >> 1) * 0.5, sz + Ds / 2 + 3 + (i & 1) * 0.6);
    // cranes: the tower beside the skeleton (jib toward the front), the crawler at the front facing the target
    this.world(sx + Ws / 2 + 6, sz, _p);
    const tower = host.spawnCrane('tower', _p.x, _p.z, yaw, id);
    if (tower) this.cranes.push(tower);
    this.world(Math.min(W / 2 - 7, W * 0.22), D / 2 - 8, _p);
    let cy = yaw;
    if (target) cy = Math.atan2(target.x - _p.x, target.z - _p.z);
    const crawler = host.spawnCrane('crawler', _p.x, _p.z, cy, id);
    if (crawler) this.cranes.push(crawler);
    // loads for the tower
    this.world(sx - 1, sz + Ds / 2 + 7, _p);
    const b = host.makeLoad('block', _p.x, this.position.y + 0.85, _p.z, yaw);
    if (b) this.loads.push(b);
    this.world(sx + Ws / 2 + 6, sz + 13, _p);
    const u = host.makeLoad('bundle', _p.x, this.position.y + 0.5, _p.z, yaw);
    if (u) this.loads.push(u);
  }

  /** Lot frame (x along w, z along d) → LOCAL world. */
  private world(lx: number, lz: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.position.x + lx * this.cos + lz * this.sin, this.position.y, this.position.z - lx * this.sin + lz * this.cos);
  }

  private fixedBox(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, q: THREE.Quaternion, kind: 'building' | 'misc'): RAPIER.Collider {
    const c = this.ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(cx, cy, cz).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setCollisionGroups(groups(G.WORLD, G.ALL)),
    );
    this.ctx.physics.tag(c, { kind, material: 'metal', data: { cranes: 'site' } });
    this.statics.push(c);
    return c;
  }

  private buildSkeleton(sx: number, sz: number, Ws: number, Ds: number): void {
    const ctx = this.ctx;
    const yq = new THREE.Quaternion().setFromAxisAngle(UP, this.yaw);
    const segs: SegmentDef[] = [];
    const links: LinkDef[] = [];
    const y0 = this.position.y;
    const write = (i: number, m: THREE.Matrix4 | null) => this.writeSeg(i, m);
    for (let f = 0; f < FLOORS; f++) {
      for (let iz = 0; iz < NZ; iz++) for (let ix = 0; ix < NX; ix++) {
        const lx = sx + (ix - (NX - 1) / 2) * (Ws / (NX - 1)), lz = sz + (iz - (NZ - 1) / 2) * Ds;
        this.world(lx, lz, _p);
        const cy = y0 + f * STOREY + STOREY / 2;
        const col = this.fixedBox(_p.x, cy, _p.z, 0.22, STOREY / 2, 0.22, yq, 'building');
        const i = segs.length;
        segs.push({ center: new THREE.Vector3(_p.x, cy, _p.z), half: new THREE.Vector3(0.22, STOREY / 2, 0.22), quat: yq.clone(), mass: 1500, hp: 260, material: 'metal', write, colliders: [col.handle] });
        if (f === 0) links.push({ a: -1, b: i, strength: 1 });
        else {
          links.push({ a: i - NX * NZ, b: i, strength: 0.4 });
          links.push({ a: NCOL + f - 1, b: i, strength: 0.6 });
        }
      }
    }
    for (let f = 0; f < FLOORS; f++) {
      this.world(sx, sz, _p);
      const cy = y0 + (f + 1) * STOREY - 0.2;
      const col = this.fixedBox(_p.x, cy, _p.z, Ws / 2 + 0.2, 0.25, Ds / 2 + 0.2, yq, 'building');
      const i = segs.length;
      segs.push({ center: new THREE.Vector3(_p.x, cy, _p.z), half: new THREE.Vector3(Ws / 2 + 0.2, 0.25, Ds / 2 + 0.2), quat: yq.clone(), mass: 9000, hp: 900, material: 'metal', write, colliders: [col.handle] });
      for (let iz = 0; iz < NZ; iz++) for (let ix = 0; ix < NX; ix++) {
        const corner = ix === 0 || ix === NX - 1;
        links.push({ a: f * NX * NZ + iz * NX + ix, b: i, strength: corner ? 0.2 : 0.02 });
      }
    }
    // initial pose (D03 writes again on register / restore / falls)
    for (let i = 0; i < segs.length; i++) {
      _m.compose(segs[i].center, yq, _s.set(1, 1, 1));
      this.writeSeg(i, _m);
    }
    try {
      this.struct = ctx.collapse?.register({ name: 'steel skeleton', kind: 'building', damageKind: 'structure', segments: segs, links, mode: 'auto', debrisLook: 'metal', color: 0xb0603e }) ?? null;
    } catch {
      this.struct = null;
    }
  }

  private writeSeg(i: number, m: THREE.Matrix4 | null): void {
    const mesh = i < NCOL ? this.cols : this.frames;
    const slot = i < NCOL ? i : i - NCOL;
    if (!m) _m.makeScale(0, 0, 0);
    else {
      _m.copy(m);
      const r = this.root.position;
      _m.elements[12] -= r.x;
      _m.elements[13] -= r.y;
      _m.elements[14] -= r.z;
    }
    mesh.setMatrixAt(slot, _m);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere(); // T1 hook (HEALTH-923-b)
  }

  private cabin(slot: number, lx: number, lz: number): void {
    const ctx = this.ctx;
    this.world(lx, lz, _p);
    const yq = _q.setFromAxisAngle(UP, this.yaw);
    const col = this.fixedBox(_p.x, _p.y + 2.7, _p.z, 3, 2.7, 1.25, yq, 'building');
    const show = (on: boolean) => {
      this.world(lx, lz, _p);
      _m.compose(_p.sub(this.root.position), _q.setFromAxisAngle(UP, this.yaw), _s.setScalar(on ? 1 : 0));
      this.cabins.setMatrixAt(slot, _m);
      this.cabins.instanceMatrix.needsUpdate = true;
      this.cabins.computeBoundingSphere(); // T1 hook (HEALTH-923-b)
    };
    show(true);
    const dmg = ctx.damage;
    if (!dmg) return;
    const h = dmg.register({
      kind: 'building', material: 'metal', center: new THREE.Vector3(_p.x, _p.y + 2.7, _p.z), half: new THREE.Vector3(3, 2.7, 1.25), yaw: this.yaw, hp: 220,
      colliders: [col.handle], owner: this,
      onHit: () => undefined,
      onDestroyed: (hd) => {
        show(false);
        col.setEnabled(false);
        const c = hd.spec.center;
        try {
          dmg.debris.burst(c, { count: 14, size: 0.9, look: 'metal', color: 0xeeeae2, speed: 9 });
          dmg.rubble.addPile({ center: _p.set(c.x, c.y - 2.7, c.z), halfX: 3.4, halfZ: 1.8, height: 1.1, yaw: this.yaw, look: 'metal', color: 0x9aa0a8 });
        } catch {
          /* pool */
        }
        ctx.fx.dust(c, 2, 0xd9d2c5);
      },
      onRestore: () => {
        show(true);
        col.setEnabled(true);
      },
    });
    this.cabinHandles.push(h);
  }

  private piece(kind: 'pipe' | 'beam', slot: number, lx: number, ly: number, lz: number): void {
    const world = this.ctx.physics.world;
    this.world(lx, lz, _p);
    _q.setFromAxisAngle(UP, this.yaw);
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(_p.x, this.position.y + ly, _p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCanSleep(true).setAngularDamping(0.3),
    );
    const desc = kind === 'pipe'
      ? RAPIER.ColliderDesc.cylinder(3, 0.35).setRotation({ x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 }).setMass(650)
      : RAPIER.ColliderDesc.cuboid(3.5, 0.24, 0.2).setMass(900);
    const c = world.createCollider(desc.setFriction(0.5).setCollisionGroups(groups(G.DEBRIS, G.ALL)), body);
    this.ctx.physics.tag(c, { kind: 'debris', material: 'metal', data: { cranes: kind } });
    body.sleep();
    const interp = new BodyInterpolator();
    interp.reset(body);
    const p: Piece = { body, interp, mesh: kind === 'pipe' ? this.pipes : this.beams, slot, lx, ly, lz, dirty: 0 };
    this.pieces.push(p);
    this.writePiece(p, 1);
  }

  private writePiece(p: Piece, alpha: number): void {
    p.interp.apply(_o, alpha);
    _o.position.sub(this.root.position);
    _m.compose(_o.position, _o.quaternion, _s.set(1, 1, 1));
    p.mesh.setMatrixAt(p.slot, _m);
    p.mesh.instanceMatrix.needsUpdate = true;
    p.mesh.computeBoundingSphere(); // T1 hook (HEALTH-923-b)
  }

  postStep(): void {
    const w = this.ctx.physics.world;
    for (const p of this.pieces) {
      if (!w.getRigidBody(p.body.handle) || p.body.isSleeping()) continue;
      p.interp.capture(p.body);
      p.dirty = 3; // keep writing a few frames after it falls asleep (the last interpolated pose)
    }
  }

  update(alpha: number): void {
    const w = this.ctx.physics.world;
    for (const p of this.pieces) {
      if (p.dirty <= 0 || !w.getRigidBody(p.body.handle)) continue;
      this.writePiece(p, p.body.isSleeping() ? 1 : alpha);
      if (p.body.isSleeping()) p.dirty--;
    }
  }

  originShift(dx: number, dz: number): void {
    this.position.x -= dx;
    this.position.z -= dz;
  }

  /** Pieces back on their stacks (D03 / D01 restore the skeleton and the cabins themselves). */
  restore(): void {
    _q.setFromAxisAngle(UP, this.yaw);
    for (const p of this.pieces) {
      if (!this.ctx.physics.world.getRigidBody(p.body.handle)) continue;
      this.world(p.lx, p.lz, _p);
      p.body.setTranslation({ x: _p.x, y: this.position.y + p.ly, z: _p.z }, false);
      p.body.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, false);
      p.body.setLinvel(ZERO, false);
      p.body.setAngvel(ZERO, false);
      p.body.sleep();
      p.interp.reset(p.body);
      this.writePiece(p, 1);
    }
    this.struct?.restore();
    for (const h of this.cabinHandles) if (h.dead) h.restore();
  }

  remove(): void {
    const world = this.ctx.physics.world;
    for (const c of this.cranes) this.host.removeCrane(c);
    this.cranes.length = 0;
    for (const l of this.loads) this.host.removeLoad(l);
    this.loads.length = 0;
    this.struct?.unregister();
    this.struct = null;
    for (const h of this.cabinHandles) h.unregister();
    this.cabinHandles.length = 0;
    for (const p of this.pieces) if (world.getRigidBody(p.body.handle)) this.ctx.physics.removeBody(p.body);
    this.pieces.length = 0;
    for (const c of this.statics) if (world.getCollider(c.handle)) world.removeCollider(c, false);
    this.statics.length = 0;
    this.root.removeFromParent();
    for (const m of [this.cols, this.frames, this.cabins, this.pipes, this.beams]) m.dispose();
    this.fenceGeo.dispose();
    this.frameGeo.dispose();
  }

  /** LOCAL point of interest for Places (the gate). */
  gate(out: THREE.Vector3): THREE.Vector3 {
    return this.world(0, this.d / 2 + 6, out);
  }
}

void CRANES;
