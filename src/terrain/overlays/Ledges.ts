/**
 * W06 Slice B · rock overhangs: sandstone ledges jutting 40–120 m out over the red desert's canyons from their rims
 * (sites.ts `ledgeAtCell`, builders/ledge.ts). The intact ones near the camera are ONE merged mesh; within `COL` m of
 * the focus each gets a fixed convex-hull collider (land a plane on one, drive out to the tip) and a D01 destructible:
 * blow it (9,000 HP) and the ledge snaps off, tips over the edge as one dynamic slab, slams into the canyon floor and
 * lets the rim's boulders go. Broken ledges stay broken until Restore destruction.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../../features/damage/types';
import { LEDGE_CELL, ledgeAtCell, ledgeCached, type LedgeSite } from './sites';
import { buildLedge } from './builders/ledge';
import type { Rockfall } from './Rockfall';

const DRAW = 4500;
const COL = 700;
const MAX = 8;
const ROCK = 0xb5532f;

interface LedgeRT {
  site: LedgeSite;
  geo: THREE.BufferGeometry;
  hull: Float32Array;
  body: RAPIER.RigidBody | null;
  handle: DestructibleHandle | null;
}
interface Falling {
  mesh: THREE.Mesh;
  body: RAPIER.RigidBody;
  size: number;
  minVy: number;
  landed: boolean;
}

const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };

export class Ledges {
  private rts = new Map<string, LedgeRT>();
  private broken = new Set<string>();
  private falling: Falling[] = [];
  private mesh: THREE.Mesh | null = null;
  private key = '';
  private frame = 0;
  private pending: [number, number][] = [];
  /** T5 hook (FR-0010): cells still to search. */
  get loading(): number {
    return this.pending.length;
  }
  private near: LedgeSite[] = [];
  private hidden = false;
  private offs: (() => void)[] = [];
  readonly stats = { near: 0, colliders: 0, broken: 0 };

  constructor(
    private ctx: GameContext,
    private rockMat: THREE.Material,
    private rockfall: Rockfall,
  ) {}

  init(): void {
    const restore = this.ctx.damage?.onRestore?.((o) => {
      if (o?.near) return; // T1 hook (HEALTH-245)
      this.restoreAll();
    });
    if (restore) this.offs.push(restore);
  }

  update(dt: number, camAx: number, camAz: number, fAx: number, fAz: number): void {
    this.frame++;
    this.updateFalling();
    if (this.hidden) return;
    if (this.frame % 30 === 1) this.collect(camAx, camAz);
    if (this.pending.length) {
      const [i, j] = this.pending.pop()!;
      ledgeAtCell(i, j);
      if (!this.pending.length) this.frame = 0; // re-collect next frame
    }
    this.sync(fAx, fAz);
    void dt;
  }

  private collect(cx: number, cz: number): void {
    const near: LedgeSite[] = [];
    this.pending.length = 0;
    for (let j = Math.floor((cz - DRAW) / LEDGE_CELL); j <= Math.floor((cz + DRAW) / LEDGE_CELL); j++) {
      for (let i = Math.floor((cx - DRAW) / LEDGE_CELL); i <= Math.floor((cx + DRAW) / LEDGE_CELL); i++) {
        const L = ledgeCached(i, j);
        if (L === undefined) this.pending.push([i, j]);
        else if (L && (L.ax - cx) ** 2 + (L.az - cz) ** 2 < DRAW * DRAW) near.push(L);
      }
    }
    near.sort((a, b) => (a.ax - cx) ** 2 + (a.az - cz) ** 2 - ((b.ax - cx) ** 2 + (b.az - cz) ** 2));
    if (near.length > MAX) near.length = MAX;
    this.near = near;
    this.stats.near = near.length;
    const key = near.filter((L) => !this.broken.has(L.id)).map((L) => L.id).sort().join(',');
    if (key !== this.key) this.rebuild(key);
  }

  private rtOf(L: LedgeSite): LedgeRT {
    let rt = this.rts.get(L.id);
    if (!rt) {
      const b = buildLedge(L);
      rt = { site: L, geo: b.geo, hull: b.hull, body: null, handle: null };
      this.rts.set(L.id, rt);
    }
    return rt;
  }

  private yaw(L: LedgeSite): number {
    return Math.atan2(-L.oz, L.ox);
  }

  /** Merge the intact near ledges into one mesh anchored at the first one. */
  private rebuild(key: string): void {
    this.key = key;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    const keep = new Set(this.near.map((L) => L.id));
    for (const [id, rt] of this.rts) {
      if (keep.has(id)) continue;
      this.dropRT(rt);
      rt.geo.dispose();
      this.rts.delete(id);
    }
    const list = this.near.filter((L) => !this.broken.has(L.id));
    if (!list.length) return;
    const A = list[0];
    const parts: THREE.BufferGeometry[] = [];
    for (const L of list) {
      const rt = this.rtOf(L);
      _e.set(0, this.yaw(L), 0);
      _q.setFromEuler(_e);
      _m.compose(_p.set(L.ax - A.ax, L.topY, L.az - A.az), _q, _v.set(1, 1, 1));
      parts.push(rt.geo.clone().applyMatrix4(_m));
    }
    const g = mergeGeometries(parts, false);
    for (const p of parts) p.dispose();
    if (!g) return;
    const m = new THREE.Mesh(g, this.rockMat);
    m.name = 'terrain.ledges';
    m.userData.owner = 'terrain.overlays';
    m.castShadow = this.ctx.quality.level !== 'low';
    m.receiveShadow = true;
    const off = this.ctx.origin.offset;
    m.position.set(A.ax - off.x, 0, A.az - off.z);
    this.ctx.engine.scene.add(m);
    this.mesh = m;
  }

  private sync(fx: number, fz: number): void {
    const off = this.ctx.origin.offset;
    let n = 0;
    for (const L of this.near) {
      if (this.broken.has(L.id)) continue;
      const rt = this.rtOf(L);
      const want = (L.ax - fx) ** 2 + (L.az - fz) ** 2 < COL * COL;
      if (want && !rt.body) {
        _e.set(0, this.yaw(L), 0);
        _q.setFromEuler(_e);
        const body = this.ctx.physics.world.createRigidBody(
          R.RigidBodyDesc.fixed().setTranslation(L.ax - off.x, L.topY, L.az - off.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }),
        );
        const desc = R.ColliderDesc.convexHull(rt.hull);
        if (desc) {
          const col = this.ctx.physics.world.createCollider(desc.setCollisionGroups(groups(G.WORLD)).setFriction(0.85), body);
          this.ctx.physics.tag(col, { kind: 'building', material: 'rock' });
          rt.body = body;
          this.register(rt, col.handle);
        } else this.ctx.physics.removeBody(body);
      } else if (!want && rt.body) {
        this.dropRT(rt);
      }
      if (rt.body) n++;
    }
    this.stats.colliders = n;
    this.stats.broken = this.broken.size;
  }

  private register(rt: LedgeRT, colHandle: number): void {
    const dmg = this.ctx.damage;
    if (!dmg || rt.handle) return;
    const L = rt.site;
    const off = this.ctx.origin.offset;
    const mid = L.len * 0.45;
    rt.handle = dmg.register({
      kind: 'structure',
      material: 'stone',
      center: new THREE.Vector3(L.ax - off.x + L.ox * mid, L.topY - L.thick * 0.4, L.az - off.z + L.oz * mid),
      half: new THREE.Vector3(L.len * 0.5, L.thick * 0.5, L.width * 0.45),
      yaw: this.yaw(L),
      hp: 9000,
      height: L.thick,
      resist: { bullet: 0.2, fire: 0.05 },
      colliders: [colHandle],
      onHit: (_h, hit) => {
        const k = Math.min(1, hit.amount / 1500);
        this.ctx.damage?.debris.burst(hit.point, { count: 3 + Math.round(8 * k), size: 1 + 2 * k, look: 'stone', color: ROCK, speed: 7 + 10 * k });
      },
      onDestroyed: () => queueMicrotask(() => this.breakOff(rt)),
    });
  }

  /** The ledge snaps off at the rim and tips over the edge. */
  breakOff(rt: LedgeRT): void {
    const L = rt.site;
    if (this.broken.has(L.id)) return;
    this.broken.add(L.id);
    rt.handle?.unregister();
    rt.handle = null;
    if (rt.body) {
      this.ctx.physics.removeBody(rt.body);
      rt.body = null;
    }
    const off = this.ctx.origin.offset;
    _e.set(0, this.yaw(L), 0);
    _q.setFromEuler(_e);
    const g = rt.geo.clone();
    const mesh = new THREE.Mesh(g, this.rockMat);
    mesh.name = 'terrain.ledgeFall';
    mesh.userData.owner = 'terrain.overlays';
    mesh.castShadow = this.ctx.quality.level !== 'low';
    mesh.position.set(L.ax - off.x, L.topY, L.az - off.z);
    mesh.quaternion.copy(_q);
    this.ctx.engine.scene.add(mesh);
    const world = this.ctx.physics.world;
    const body = world.createRigidBody(
      R.RigidBodyDesc.dynamic()
        .setTranslation(L.ax - off.x + L.ox * 3, L.topY, L.az - off.z + L.oz * 3)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setCcdEnabled(true)
        .setAngularDamping(0.1),
    );
    const desc = R.ColliderDesc.convexHull(rt.hull) ?? R.ColliderDesc.cuboid(L.len * 0.5, L.thick * 0.5, L.width * 0.45);
    world.createCollider(desc.setDensity(2.2).setFriction(0.9).setRestitution(0.05).setCollisionGroups(groups(G.DEBRIS)), body);
    // tip over the edge: spin about the rim axis (+Z local), a push outward
    _v.set(0, 0, -0.55).applyQuaternion(_q);
    body.setAngvel({ x: _v.x, y: _v.y, z: _v.z }, true);
    body.setLinvel({ x: L.ox * 4, y: -1, z: L.oz * 4 }, true);
    this.ctx.physicsBudget?.track(body, { owner: 'terrain.overlays', priority: 6, mesh });
    this.falling.push({ mesh, body, size: Math.max(L.len, L.width), minVy: 0, landed: false });
    // the rim lets go too
    _p.set(L.ax - off.x, L.topY - 4, L.az - off.z);
    this.ctx.fx.dust(_p, 3.5, ROCK);
    this.ctx.fx.explosionEx?.({ position: _p, radius: Math.min(40, 10 + L.thick), kind: 'impact', nearSurface: 'ground', light: false });
    this.rockfall.trigger(_p, 30, true);
    this.key = ''; // rebuild the merged mesh without it
    this.frame = 0;
    this.ctx.events.emit('toast', { text: `🪨 an overhang breaks off · ${Math.round(L.len)} m of rock over a ${Math.round(L.drop)} m drop` });
  }

  private updateFalling(): void {
    const world = this.ctx.physics.world;
    for (const f of this.falling) {
      if (!world.bodies.contains(f.body.handle)) continue;
      const t = f.body.translation(_t);
      const r = f.body.rotation(_r);
      // the mesh origin is the ledge root; the body origin too (hull in the same frame)
      f.mesh.position.set(t.x, t.y, t.z);
      f.mesh.quaternion.set(r.x, r.y, r.z, r.w);
      if (f.landed) continue;
      const vy = f.body.linvel(_lv).y;
      if (vy < f.minVy) f.minVy = vy;
      if (f.minVy < -14 && vy > f.minVy * 0.35) {
        f.landed = true;
        _p.set(t.x, t.y, t.z);
        this.ctx.damage?.apply({ position: _p, radius: Math.max(20, f.size * 0.6), impulse: 26, kind: 'crush', source: 'terrain.arch', legacyEvent: true });
        this.ctx.fx.dust(_p, 4.5, ROCK);
        this.ctx.fx.explosionEx?.({ position: _p, radius: Math.min(70, 12 + f.size * 0.35), kind: 'impact', nearSurface: 'ground', light: false });
        this.ctx.features?.shockwave?.spawn({ position: _p, tier: 'medium', reach: Math.min(700, 100 + f.size * 3), strength: 0.9, source: 'terrain.ledge', damage: false });
        const cam = this.ctx.engine.camera.position;
        const dc = cam.distanceTo(_p);
        if (dc < 2500) this.ctx.cameraRig.shake(Math.min(1, 1.1 * (1 - dc / 2500)), 1.3);
      }
    }
  }

  /** Overhangs near an ABSOLUTE point (commands; computes missing cells now). */
  nearest(ax: number, az: number, r: number): LedgeSite[] {
    const out: LedgeSite[] = [];
    for (let j = Math.floor((az - r) / LEDGE_CELL); j <= Math.floor((az + r) / LEDGE_CELL); j++) {
      for (let i = Math.floor((ax - r) / LEDGE_CELL); i <= Math.floor((ax + r) / LEDGE_CELL); i++) {
        const L = ledgeAtCell(i, j);
        if (L && (L.ax - ax) ** 2 + (L.az - az) ** 2 <= r * r) out.push(L);
      }
    }
    out.sort((a, b) => (a.ax - ax) ** 2 + (a.az - az) ** 2 - ((b.ax - ax) ** 2 + (b.az - az) ** 2));
    return out;
  }

  /** Break a ledge now (commands): D01 kill when registered, else the break alone. */
  breakNear(id: string): boolean {
    if (this.broken.has(id)) return false;
    const rt = this.rts.get(id);
    if (!rt) return false;
    if (rt.handle && !rt.handle.dead) rt.handle.kill();
    else this.breakOff(rt);
    return true;
  }

  isBroken(id: string): boolean {
    return this.broken.has(id);
  }

  private clearFalling(): void {
    for (const f of this.falling) {
      this.ctx.physicsBudget?.untrack(f.body);
      this.ctx.physics.removeBody(f.body);
      f.mesh.removeFromParent();
      f.mesh.geometry.dispose();
    }
    this.falling.length = 0;
  }

  private restoreAll(): void {
    this.broken.clear();
    this.clearFalling();
    this.key = '';
    this.frame = 0;
  }

  private dropRT(rt: LedgeRT): void {
    rt.handle?.unregister();
    rt.handle = null;
    if (rt.body) this.ctx.physics.removeBody(rt.body);
    rt.body = null;
  }

  setHidden(on: boolean): void {
    this.hidden = on;
    if (on) {
      for (const rt of this.rts.values()) {
        this.dropRT(rt);
        rt.geo.dispose();
      }
      this.rts.clear();
      this.near = [];
      if (this.mesh) {
        this.mesh.removeFromParent();
        this.mesh.geometry.dispose();
        this.mesh = null;
      }
      this.key = '';
    }
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.setHidden(true);
    this.clearFalling();
  }
}

