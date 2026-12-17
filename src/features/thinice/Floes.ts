import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { InstancedPool } from '../../core/InstancedPool';
import { Rng } from '../../core/rng';
import { CONFIG } from '../../config';
import { applyBuoyancy, type BuoyancyOpts } from '../water/buoyancy';
import { newWaterInfo } from '../../terrain/gen/water';
import { ICE } from './config';
import { floeMaterial } from './shader';
import type { Sheet } from './Sheet';

/**
 * T6-N05 · floes: a broken tile becomes floeGrid² jagged slabs (one shared octagon-ish geometry, per-instance scale /
 * yaw), each a dynamic convex hull (density 917 × floeMassK), floated by O01 `applyBuoyancy` on 4 points with a float
 * factor solved so the slab rides with ~8 % of its thickness out of the water. Loads on a floe push its edge down
 * (tipK × their weight): floes tilt and slide cars into the black water. Over the cap a broken tile is just open water
 * with a ring of slush chunks (instanced, no bodies). Settled floes refreeze after ICE.refreeze s.
 */

interface Floe {
  handle: number;
  slot: number;
  sheet: Sheet;
  tile: number;
  sx: number;
  sy: number;
  sz: number;
  float: number;
  vol: number;
  born: number;
  still: number;
  pts: THREE.Vector3[];
}

const SHAPE: [number, number][] = [];
function shape(): [number, number][] {
  if (SHAPE.length) return SHAPE;
  const rng = Rng.from(7177, 31);
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2 + (rng.next() - 0.5) * 0.35;
    const r = 0.46 + rng.next() * 0.1;
    SHAPE.push([Math.max(-0.5, Math.min(0.5, Math.cos(a) * r * 1.08)), Math.max(-0.5, Math.min(0.5, Math.sin(a) * r * 1.08))]);
  }
  return SHAPE;
}

/** Unit slab (xz in [-0.5, 0.5], y in [-0.5, 0.5]): white-blue top, cyan sides, dark bottom (vertex colours). */
function floeGeometry(): THREE.BufferGeometry {
  const s = shape();
  const n = s.length;
  const pos: number[] = [];
  const col: number[] = [];
  const top = [0.88, 0.95, 1.0];
  const side = [0.45, 0.78, 0.9];
  const bot = [0.1, 0.25, 0.32];
  const tri = (a: number[], b: number[], c: number[], k: number[]) => {
    pos.push(...a, ...b, ...c);
    col.push(...k, ...k, ...k);
  };
  for (let i = 0; i < n; i++) {
    const [ax, az] = s[i];
    const [bx, bz] = s[(i + 1) % n];
    tri([0, 0.5, 0], [bx, 0.5, bz], [ax, 0.5, az], top);
    tri([0, -0.5, 0], [ax, -0.5, az], [bx, -0.5, bz], bot);
    tri([ax, 0.5, az], [bx, 0.5, bz], [bx, -0.5, bz], side);
    tri([ax, 0.5, az], [bx, -0.5, bz], [ax, -0.5, az], side);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeVertexNormals();
  return g;
}

/** Slush chunk (small lumpy box). */
function slushGeometry(): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(0.5, 0);
  g.scale(1, 0.45, 1);
  const n = g.attributes.position.count;
  const c = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    c[i * 3] = 0.85;
    c[i * 3 + 1] = 0.93;
    c[i * 3 + 2] = 0.98;
  }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _v = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _at = { x: 0, y: 0, z: 0 };
const _e = new THREE.Euler();

export class Floes {
  readonly list: Floe[] = [];
  readonly byHandle = new Set<number>();
  private pool: InstancedPool | null = null;
  private slush: InstancedPool | null = null;
  private slushSlots: number[] = [];
  private geo: THREE.BufferGeometry | null = null;
  private sgeo: THREE.BufferGeometry | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private hull: Float32Array;
  private wi = newWaterInfo();
  private opts: BuoyancyOpts = { float: 1, drag: 0.5, angDrag: 0.6, info: undefined };
  private time = 0;

  constructor(private ctx: GameContext) {
    const s = shape();
    this.hull = new Float32Array(s.length * 2 * 3);
  }

  init(): void {
    this.geo = floeGeometry();
    this.sgeo = slushGeometry();
    this.mat = floeMaterial();
    this.pool = new InstancedPool({ owner: 'thinice', geometry: this.geo, material: this.mat, capacity: 4 * 64, castShadow: true, name: 'thinice.floes', ctx: this.ctx });
    this.slush = new InstancedPool({ owner: 'thinice', geometry: this.sgeo, material: this.mat, capacity: 480, name: 'thinice.slush', ctx: this.ctx, maxDistance: 900 });
    this.pool.object.userData.owner = 'thinice';
    this.slush.object.userData.owner = 'thinice';
    this.ctx.engine.scene.add(this.pool.object, this.slush.object);
  }

  /** The shared slab geometry / material (pressure ridge plates reuse them). */
  get slabGeometry(): THREE.BufferGeometry | null {
    return this.geo;
  }
  get slabMaterial(): THREE.Material | null {
    return this.mat;
  }

  get cap(): number {
    return this.ctx.quality.level === 'low' || this.ctx.quality.level === 'medium' ? ICE.floeCapPhone : ICE.floeCap;
  }

  /**
   * Break `tile` of `sheet` into floes (or slush when over the cap / noFloe). vy = an upward kick (blasts).
   * Returns the floes made.
   */
  spawnTile(sheet: Sheet, tile: number, vy: number, noFloe: boolean, dirX = 0, dirZ = 0): number {
    const k = Math.max(1, Math.min(3, ICE.floeGrid | 0));
    const T = sheet.tileSize;
    const o = this.ctx.origin.offset;
    const ax0 = sheet.ax0 + sheet.ti[tile] * T;
    const az0 = sheet.az0 + sheet.tj[tile] * T;
    const h = Math.max(0.12, sheet.thick[tile]);
    if (noFloe || this.list.length + k * k > this.cap || !this.pool) {
      this.ring(sheet, ax0 - o.x + T / 2, az0 - o.z + T / 2, T * 0.5, 8);
      return 0;
    }
    const rng = Rng.from(CONFIG.game.seed, sheet.id * 7919 + tile, (this.time * 10) | 0);
    const cell = T / k;
    let made = 0;
    for (let a = 0; a < k; a++) {
      for (let b = 0; b < k; b++) {
        const cx = ax0 + (a + 0.5) * cell - o.x;
        const cz = az0 + (b + 0.5) * cell - o.z;
        const sx = cell * (0.86 + rng.next() * 0.12);
        const sz = cell * (0.86 + rng.next() * 0.12);
        const yaw = Math.floor(rng.next() * 4) * (Math.PI / 2) + (rng.next() - 0.5) * 0.3;
        const cy = sheet.level + 0.08 * h - h / 2;
        if (this.spawnOne(sheet, tile, cx, cy, cz, yaw, sx, h, sz, vy * (0.7 + rng.next() * 0.6), dirX, dirZ, rng)) made++;
      }
    }
    return made;
  }

  private spawnOne(sheet: Sheet, tile: number, x: number, y: number, z: number, yaw: number, sx: number, sy: number, sz: number, vy: number, dx: number, dz: number, rng: Rng): boolean {
    const w = this.ctx.physics.world;
    const s = shape();
    const H = this.hull;
    for (let i = 0; i < s.length; i++) {
      H[i * 6] = s[i][0] * sx;
      H[i * 6 + 1] = 0.5 * sy;
      H[i * 6 + 2] = s[i][1] * sz;
      H[i * 6 + 3] = s[i][0] * sx;
      H[i * 6 + 4] = -0.5 * sy;
      H[i * 6 + 5] = s[i][1] * sz;
    }
    const cd = R.ColliderDesc.convexHull(H);
    if (!cd) return false;
    const vol = sx * sy * sz * 0.8;
    const massK = ICE.floeMassK;
    cd.setDensity(917 * massK)
      .setFriction(ICE.floeFriction)
      .setRestitution(0.05)
      .setCollisionGroups(groups(G.PARKED, G.WORLD | G.PLAYER | G.PARKED | G.DEBRIS | G.NPC | G.PLANE | G.PROP)); // PARKED: wheel rays ride on floes
    _q.setFromEuler(_e.set(0, yaw, 0));
    const bd = R.RigidBodyDesc.dynamic()
      .setTranslation(x, y, z)
      .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
      .setLinearDamping(0.15)
      .setAngularDamping(0.6)
      .setLinvel(dx * Math.abs(vy) * 0.3, vy, dz * Math.abs(vy) * 0.3);
    if (vy > 1) bd.setAngvel({ x: (rng.next() - 0.5) * vy * 0.4, y: (rng.next() - 0.5) * 0.6, z: (rng.next() - 0.5) * vy * 0.4 });
    const body = w.createRigidBody(bd);
    const col = w.createCollider(cd, body);
    this.ctx.physics.tag(col, { kind: 'debris', material: 'snow', data: { thinice: 'floe' } });
    this.ctx.physicsBudget?.track(body, { owner: 'thinice', priority: 2 });
    // float factor: the helper smooths each point over ±pr; solve for the centre at level − 0.42 h
    const pr = Math.max(0.25, 0.5 * Math.cbrt((vol * massK) / 4));
    const sub = Math.min(1, (0.42 * sy + pr) / (2 * pr));
    const pts = [
      new THREE.Vector3(sx * 0.35, 0, sz * 0.35), new THREE.Vector3(-sx * 0.35, 0, sz * 0.35),
      new THREE.Vector3(sx * 0.35, 0, -sz * 0.35), new THREE.Vector3(-sx * 0.35, 0, -sz * 0.35),
    ];
    _m.compose(_p.set(x, y, z), _q, _s.set(sx, sy, sz));
    const slot = this.pool!.add(_m);
    const f: Floe = { handle: body.handle, slot, sheet, tile, sx, sy, sz, float: 0.917 / sub, vol, born: this.time, still: 0, pts };
    this.list.push(f);
    this.byHandle.add(body.handle);
    return true;
  }

  /** A ring of slush chunks around an open hole (LOCAL centre). */
  ring(sheet: Sheet, x: number, z: number, r: number, n: number): void {
    const p = this.slush;
    if (!p) return;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.6;
      const rr = r * (0.6 + Math.random() * 0.5);
      const sc = 0.5 + Math.random() * 1.6;
      _q.setFromEuler(_e.set(0, Math.random() * 6.3, 0));
      _m.compose(_p.set(x + Math.cos(a) * rr, sheet.level + 0.05, z + Math.sin(a) * rr), _q, _s.set(sc, sc, sc));
      if (this.slushSlots.length >= 460) {
        const old = this.slushSlots.shift()!;
        p.remove(old);
      }
      this.slushSlots.push(p.add(_m));
    }
  }

  /** Every fixed step: buoyancy (+ load tipping is applied by the system through push()). */
  fixedUpdate(dt: number): void {
    this.time += dt;
    const w = this.ctx.physics.world;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const f = this.list[i];
      const b = w.getRigidBody(f.handle);
      if (!b) {
        this.drop(i, false);
        continue;
      }
      if (f.sheet.pond) {
        const I = this.wi;
        I.kind = 'lake';
        I.level = f.sheet.level;
        I.depth = 5;
        I.flowX = I.flowZ = 0;
        I.bodyId = 'pond';
        this.opts.info = I;
      } else this.opts.info = undefined;
      this.opts.float = f.float;
      const t = b.translation(_t as RAPIER.Vector);
      if (t.y < f.sheet.level - 25 || f.sheet.thawing) {
        this.drop(i, true);
        continue;
      }
      if (!b.isSleeping()) applyBuoyancy(b, f.pts, f.vol * ICE.floeMassK, dt, this.opts);
      const v = b.linvel(_v as RAPIER.Vector);
      if (v.x * v.x + v.y * v.y + v.z * v.z < 0.09) f.still += dt;
      else f.still = 0;
      const rf = ICE.refreeze;
      if (rf > 0 && f.still > rf && this.time - f.born > rf) this.refreeze(i);
    }
  }

  /** A load (mass kg) standing at LOCAL (x, y, z): push the floe under it down at that point (tipping). */
  push(x: number, y: number, z: number, mass: number, dt: number): boolean {
    const w = this.ctx.physics.world;
    for (let i = 0; i < this.list.length; i++) {
      const f = this.list[i];
      const b = w.getRigidBody(f.handle);
      if (!b) continue;
      const t = b.translation(_t as RAPIER.Vector);
      const r = Math.max(f.sx, f.sz) * 0.6;
      const dx = x - t.x;
      const dz = z - t.z;
      if (dx * dx + dz * dz > r * r || y < t.y - 1 || y > t.y + 5) continue;
      _imp.x = 0;
      _imp.y = -mass * 9.81 * ICE.tipK * dt;
      _imp.z = 0;
      _at.x = x;
      _at.y = t.y;
      _at.z = z;
      b.applyImpulseAtPoint(_imp, _at, true);
      return true;
    }
    return false;
  }

  /** Per frame: instance matrices from the bodies. */
  update(): void {
    const p = this.pool;
    if (!p) return;
    const w = this.ctx.physics.world;
    for (const f of this.list) {
      const b = w.getRigidBody(f.handle);
      if (!b) continue;
      const t = b.translation(_t as RAPIER.Vector);
      const r = b.rotation(_r as RAPIER.Rotation);
      _m.compose(_p.set(t.x, t.y, t.z), _q.set(r.x, r.y, r.z, r.w), _s.set(f.sx, f.sy, f.sz));
      p.set(f.slot, _m);
    }
  }

  private refreeze(i: number): void {
    const f = this.list[i];
    const sh = f.sheet;
    this.drop(i, true);
    // the tile closes once every floe of it has gone
    if (!this.list.some((g) => g.sheet === sh && g.tile === f.tile)) sh.refreezeTile(f.tile);
  }

  drop(i: number, removeBody: boolean): void {
    const f = this.list[i];
    this.list[i] = this.list[this.list.length - 1];
    this.list.pop();
    this.byHandle.delete(f.handle);
    this.pool?.remove(f.slot);
    if (removeBody) {
      const b = this.ctx.physics.world.getRigidBody(f.handle);
      if (b) this.ctx.physics.world.removeRigidBody(b);
    }
  }

  /** Remove every floe (and slush) of a sheet, or all. */
  clear(sheet?: Sheet): void {
    for (let i = this.list.length - 1; i >= 0; i--) if (!sheet || this.list[i].sheet === sheet) this.drop(i, true);
    if (!sheet && this.slush) {
      for (const s of this.slushSlots) this.slush.remove(s);
      this.slushSlots.length = 0;
    }
  }

  get count(): number {
    return this.list.length;
  }

  dispose(): void {
    this.clear();
    this.pool?.object.removeFromParent();
    this.slush?.object.removeFromParent();
    this.pool?.dispose();
    this.slush?.dispose();
    this.geo?.dispose();
    this.sgeo?.dispose();
    this.mat?.dispose();
    this.pool = this.slush = null;
  }
}
