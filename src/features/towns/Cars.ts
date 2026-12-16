import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { CRUSH, KINDS, kindOf, prepareKinds, type KindId } from '../traffic/kinds';
import { makeTrafficDepthMaterial, makeTrafficMaterial, S_CRUSH } from '../traffic/TrafficRender';
import type { Town } from './TownSystem';

/**
 * S05 · Parked cars of the loaded towns (main-street parking lanes, the motel car park). ONE BatchedMesh with the R04
 * traffic car models and shader (same program: no compile), paint per instance, burnt when wrecked. Within ~220 m of
 * the player each car is a sleeping dynamic body (1.3 t) and a D01 vehicle: rams shove it, blasts throw it (pushBody),
 * enough damage blows it up (a secondary blast that lights its neighbours). Pushed cars keep their new pose until the
 * town unloads (the next visit finds them parked again).
 */

const MODELS: KindId[] = ['hatch', 'coupe', 'muscle', 'suv', 'van', 'hatch', 'suv', 'taxi'];
const PAINTS = [0xd8433a, 0x2f6fb5, 0xf2f2ee, 0x1e1e22, 0x8a9aa8, 0x3f8f5a, 0xf0c040, 0xff8a5a, 0x7a5ab0, 0x5cc8d6, 0xb8b8b4, 0x9a2a2a];
const NEAR = 220;
const MAX_BODIES = 48;

interface CarRec {
  town: Town;
  id: number;
  kind: KindId;
  /** ABSOLUTE pose (origin on the ground under the car centre) + rotation. */
  ax: number;
  ay: number;
  az: number;
  q: THREE.Quaternion;
  color: THREE.Color;
  hw: number;
  hh: number;
  hl: number;
  body: RAPIER_T.RigidBody | null;
  handle: DestructibleHandle | null;
  wrecked: boolean;
  /** R04 crush look (H03 hammer-fist: the D01 owner's `crush()`, like V05 fleet cars): flat, glass out, dead */
  crushed?: boolean;
  crush?: () => void;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _v4 = new THREE.Vector4();
const _up = new THREE.Vector3(0, 1, 0);
const _off = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _c = new THREE.Vector3();
/** R04 crush: the fold's event position (its own vector: `write` reuses _p) */
const _cp = new THREE.Vector3();

export class TownCars {
  readonly root = new THREE.Group();
  batch: THREE.BatchedMesh | null = null;
  private material: THREE.MeshStandardMaterial | null = null;
  /** R04 crush: shadow twin (a flattened car casts a flat shadow) */
  private depthMat: THREE.MeshDepthMaterial | null = null;
  private geo = new Map<KindId, number>();
  private dims = new Map<KindId, { hw: number; hh: number; hl: number }>();
  private byTown = new Map<string, CarRec[]>();
  private awake: CarRec[] = [];
  private maxInst = 256;
  private bodies = 0;
  readonly stats = { cars: 0, bodies: 0, wrecked: 0 };

  constructor(readonly ctx: GameContext) {}

  init(): void {
    try {
      if (!KINDS[0].geo) prepareKinds(this.ctx);
      const mat = makeTrafficMaterial();
      this.material = mat;
      let verts = 0;
      const kinds: KindId[] = [];
      for (const k of new Set(MODELS)) {
        const g = kindOf(k).geo;
        if (!g) continue;
        kinds.push(k);
        verts += g.getAttribute('position').count;
      }
      if (!kinds.length) return;
      const b = new THREE.BatchedMesh(this.maxInst, verts + 64, 0, mat);
      b.name = 'towns-cars';
      b.frustumCulled = false;
      b.perObjectFrustumCulled = true;
      b.sortObjects = false;
      b.castShadow = true;
      b.receiveShadow = true;
      this.depthMat = makeTrafficDepthMaterial();
      b.customDepthMaterial = this.depthMat;
      b.userData.warmup = true;
      b.userData.perfOwner = 'towns';
      for (const k of kinds) {
        const kd = kindOf(k);
        this.geo.set(k, b.addGeometry(kd.geo!));
        this.dims.set(k, { hw: kd.wid / 2, hh: Math.max(0.5, kd.hgt / 2), hl: kd.len / 2 });
      }
      const d = b.addInstance(this.geo.get(kinds[0])!);
      b.setMatrixAt(d, _m.makeTranslation(0, -900, 0));
      b.setColorAt(d, _v4.set(1, 1, 1, 0));
      this.root.name = 'towns-cars';
      this.root.userData.perfOwner = 'towns';
      this.root.add(b);
      this.ctx.engine.scene.add(this.root);
      this.batch = b;
    } catch (err) {
      reportError('[towns] parked cars init failed', err);
    }
  }

  /** A town's parked cars appear (instances only; bodies come with setNear). */
  add(t: Town): void {
    const b = this.batch;
    if (!b || this.byTown.has(t.key)) return;
    const list: CarRec[] = [];
    const o = this.ctx.origin.offset;
    const low = this.ctx.quality.level === 'low';
    const max = low ? 10 : 80;
    for (const p of t.L.parked) {
      if (list.length >= max) break;
      const kind = MODELS[p.seed % MODELS.length];
      const g = this.geo.get(kind);
      const dm = this.dims.get(kind);
      if (g === undefined || !dm) continue;
      let id = -1;
      try {
        id = b.addInstance(g);
      } catch {
        try {
          this.maxInst *= 2;
          b.setInstanceCount(this.maxInst);
          id = b.addInstance(g);
        } catch (err) {
          reportError('[towns] car instances failed', err);
          break;
        }
      }
      const rec: CarRec = {
        town: t, id, kind, ax: p.x, ay: p.y, az: p.z, q: new THREE.Quaternion().setFromAxisAngle(_up, p.yaw),
        color: new THREE.Color(PAINTS[(p.seed >> 5) % PAINTS.length]), hw: dm.hw, hh: dm.hh, hl: dm.hl, body: null, handle: null, wrecked: false,
      };
      this.paint(rec);
      this.write(rec, o.x, o.z);
      list.push(rec);
    }
    this.byTown.set(t.key, list);
    t.stats.cars = list.length;
    this.count();
  }

  remove(t: Town): void {
    const list = this.byTown.get(t.key);
    if (!list) return;
    for (const c of list) {
      this.dropBody(c);
      try {
        this.batch?.deleteInstance(c.id);
      } catch {
        /* gone */
      }
    }
    this.byTown.delete(t.key);
    this.awake = this.awake.filter((c) => c.town !== t);
    this.count();
  }

  /** Bodies for the cars within NEAR m of the focus (called from the 0.6 s plan). */
  setNear(t: Town, on: boolean): void {
    const list = this.byTown.get(t.key);
    if (!list) return;
    if (!on) {
      for (const c of list) this.dropBody(c);
      return;
    }
    const ctx = this.ctx;
    const p = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const o = ctx.origin.offset;
    const fx = p.x + o.x, fz = p.z + o.z;
    for (const c of list) {
      const d = len2(c.ax - fx, c.az - fz);
      if (d < NEAR && !c.body && this.bodies < MAX_BODIES) this.makeBody(c);
      else if (d > NEAR + 40 && c.body) this.dropBody(c);
    }
  }

  private makeBody(c: CarRec): void {
    const ctx = this.ctx;
    const w = ctx.physics?.world;
    if (!w) return;
    const o = ctx.origin.offset;
    try {
      _off.set(0, c.hh, 0).applyQuaternion(c.q);
      const desc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(c.ax - o.x + _off.x, c.ay + _off.y + 0.02, c.az - o.z + _off.z)
        .setRotation({ x: c.q.x, y: c.q.y, z: c.q.z, w: c.q.w })
        .setLinearDamping(0.12)
        .setAngularDamping(0.35)
        .setCanSleep(true)
        .setSleeping(true);
      const body = w.createRigidBody(desc);
      const hy = c.crushed ? this.crushedHalf(c) : c.hh;
      const col = w.createCollider(
        RAPIER.ColliderDesc.cuboid(c.hw, hy, c.hl).setTranslation(0, hy - c.hh, 0).setMass(1300).setFriction(0.85).setRestitution(0.08).setCollisionGroups(groups(G.PARKED, G.ALL)),
        body,
      );
      ctx.physics.tag(col, { kind: 'parkedCar', material: 'metal' });
      c.body = body;
      this.bodies++;
      const dmg = ctx.damage;
      c.crush ??= () => this.crushCar(c);
      if (dmg) {
        const dead = c.wrecked || !!c.crushed;
        c.handle = dmg.register({
          kind: 'vehicle', material: 'metal', center: new THREE.Vector3(c.ax - o.x, c.ay + c.hh, c.az - o.z), half: new THREE.Vector3(c.hw, c.hh, c.hl), yaw: yawOf(c.q),
          hp: dead ? Infinity : 320, pushBody: body, owner: c, colliders: [col.handle],
          explodes: dead ? undefined : { radius: 9, impulse: 10, delay: [0.5, 2.2], ignite: 0.5 },
          onHit: (h) => {
            // anything hitting it wakes it (the push itself comes from D01)
            if (!h.dead) c.body?.wakeUp();
          },
          onDestroyed: () => this.wreck(c),
          onRestore: () => this.unwreck(c),
        });
      }
    } catch (err) {
      reportError('[towns] parked car body failed', err);
    }
  }

  private dropBody(c: CarRec): void {
    if (c.handle) {
      try {
        c.handle.unregister();
      } catch {
        /* gone */
      }
      c.handle = null;
    }
    const b = c.body;
    if (!b) return;
    c.body = null;
    this.bodies = Math.max(0, this.bodies - 1);
    const w = this.ctx.physics?.world;
    try {
      if (w && w.bodies.contains(b.handle)) w.removeRigidBody(b);
    } catch {
      /* gone */
    }
    const k = this.awake.indexOf(c);
    if (k >= 0) this.awake.splice(k, 1);
  }

  private wreck(c: CarRec): void {
    if (c.wrecked) return;
    c.wrecked = true;
    this.paint(c);
    c.body?.wakeUp();
    this.count();
  }

  private unwreck(c: CarRec): void {
    if (c.crushed) {
      // D01 restore: the flattened car pops back into shape
      c.crushed = false;
      this.reshape(c);
    }
    if (!c.wrecked) {
      this.paint(c);
      return;
    }
    c.wrecked = false;
    this.paint(c);
    this.count();
  }

  /** The collider half height of a flattened car (its box stays on the ground: the top drops to the squashed roof). */
  private crushedHalf(c: CarRec): number {
    const H = kindOf(c.kind).hgt;
    return Math.max(0.16, (CRUSH.sill + (H - CRUSH.sill) * CRUSH.k) * 0.5);
  }

  private reshape(c: CarRec): void {
    const col = c.body?.numColliders() ? c.body.collider(0) : null;
    if (!col) return;
    const hy = c.crushed ? this.crushedHalf(c) : c.hh;
    col.setHalfExtents({ x: c.hw, y: hy, z: c.hl });
    col.setTranslationWrtParent({ x: 0, y: hy - c.hh, z: 0 });
  }

  /**
   * R04 crush on a town's parked car (the H03 hammer-fist finds it as its D01 owner's `crush()`): drawn at 35 % height
   * above the sills, glass out, tyres flat; dead and silent (its D01 handle dies with no blast), the box drops to the
   * squashed roof. A D01 restore undoes it.
   */
  private crushCar(c: CarRec): void {
    if (c.crushed) return;
    c.crushed = true;
    this.paint(c);
    this.reshape(c);
    c.body?.wakeUp();
    const h = c.handle;
    if (h && !h.dead) h.kill(undefined, { silent: true });
    const o = this.ctx.origin.offset;
    _cp.set(c.ax - o.x, c.ay + 0.6, c.az - o.z);
    try {
      this.ctx.events.emit('glassBreak', { position: _cp, shattered: true });
      this.ctx.fx.dust(_cp, 0.8);
      this.ctx.events.emit('parkedCarHit', { position: _cp, speed: 24 });
    } catch {
      /* fx not ready */
    }
  }

  private paint(c: CarRec): void {
    const b = this.batch;
    if (!b || c.id < 0) return;
    // traffic shader: rgb = paint, alpha = state code (32 × 7 = fully charred, + S_CRUSH = folded flat)
    b.setColorAt(c.id, _v4.set(c.color.r, c.color.g, c.color.b, (c.wrecked ? 32 * 7 : 0) + (c.crushed ? S_CRUSH : 0)));
  }

  private write(c: CarRec, offX: number, offZ: number): void {
    const b = this.batch;
    if (!b || c.id < 0) return;
    const rp = this.root.position;
    _m.compose(_p.set(c.ax - offX - rp.x, c.ay - rp.y, c.az - offZ - rp.z), c.q, _s);
    b.setMatrixAt(c.id, _m);
  }

  update(_dt: number): void {
    const b = this.batch;
    if (!b) return;
    b.visible = this.stats.cars > 0;
    // floating origin: fold the drifting root back into the instances past 4 km
    const rp = this.root.position;
    if (Math.abs(rp.x) > 4000 || Math.abs(rp.z) > 4000) {
      rp.set(0, 0, 0);
      const o = this.ctx.origin.offset;
      for (const list of this.byTown.values()) for (const c of list) this.write(c, o.x, o.z);
    }
    if (!this.bodies) return;
    const o = this.ctx.origin.offset;
    for (const list of this.byTown.values()) {
      for (const c of list) {
        const body = c.body;
        if (!body || body.isSleeping()) continue;
        const t = body.translation(_t as RAPIER_T.Vector);
        const r = body.rotation(_r as RAPIER_T.Rotation);
        c.q.set(r.x, r.y, r.z, r.w);
        _off.set(0, c.hh, 0).applyQuaternion(c.q);
        c.ax = t.x - _off.x + o.x;
        c.ay = t.y - _off.y;
        c.az = t.z - _off.z + o.z;
        this.write(c, o.x, o.z);
        if (c.handle) c.handle.setPose(_c.set(t.x, t.y, t.z), yawOf(c.q));
        // fell off the world (a cliff, the sea): park it back where it was?  no: it stays where it went
        if (c.ay < -400) this.dropBody(c);
      }
    }
  }

  onReset(): void {}

  /** S05 flood: every parked car body within r of the LOCAL point gets dv along (dx, dz) + a little lift. */
  push(x: number, z: number, r: number, dx: number, dz: number, dv: number): number {
    let n = 0;
    const r2 = r * r;
    const o = this.ctx.origin.offset;
    for (const list of this.byTown.values()) {
      for (const c of list) {
        const b = c.body;
        if (!b) continue;
        const ex = c.ax - o.x - x, ez = c.az - o.z - z;
        if (ex * ex + ez * ez > r2) continue;
        b.wakeUp();
        const v = b.linvel(_t as RAPIER_T.Vector);
        b.setLinvel({ x: v.x + dx * dv, y: Math.max(v.y, 1.2), z: v.z + dz * dv }, true);
        b.setAngvel({ x: (Math.random() - 0.5) * 0.8, y: (Math.random() - 0.5) * 1.6, z: (Math.random() - 0.5) * 0.8 }, true);
        n++;
      }
    }
    return n;
  }

  private count(): void {
    let n = 0, w = 0;
    for (const list of this.byTown.values()) {
      n += list.length;
      for (const c of list) if (c.wrecked) w++;
    }
    this.stats.cars = n;
    this.stats.bodies = this.bodies;
    this.stats.wrecked = w;
  }

  dispose(): void {
    for (const list of this.byTown.values()) for (const c of list) this.dropBody(c);
    this.byTown.clear();
    const b = this.batch;
    if (b) {
      b.removeFromParent();
      b.dispose();
    }
    this.material?.dispose();
    this.depthMat?.dispose();
    this.depthMat = null;
    this.root.removeFromParent();
    this.batch = null;
  }
}

function yawOf(q: THREE.Quaternion): number {
  // heading of the car's +Z axis
  const x = 2 * (q.x * q.z + q.w * q.y), z = 1 - 2 * (q.x * q.x + q.y * q.y);
  return Math.atan2(x, z);
}
