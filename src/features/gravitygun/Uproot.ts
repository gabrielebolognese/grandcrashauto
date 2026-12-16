import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { ST } from '../../terrain/gen/scatterTypes';
import type { ScatterBreak } from '../../terrain/Scatter';
import type { ScatterColTag } from '../../terrain/ScatterColliders';
import { palmGeometry, pineGeometry, roundTreeGeometry } from '../../terrain/scatterModels';

/**
 * X07-b · uprooting scatter trees (pine / round / palm) for the gravity gun. The terrain scatter has no bodies (static
 * trunk colliders, instanced meshes), so: the beam on a trunk → `terrain.breakScatterInstance` (T3 hook) → the
 * scatter calls OUR `scatterIntercept` for that type (armed only for the instance we asked for) → the instance is gone
 * (collider dropped, companions fall) and a real dynamic body takes its place: trunk cylinder + crown, drawn by one
 * InstancedMesh per type (≤ CAP live, oldest recycled). The gun then grabs that body like any other.
 * Bodies are shifted by core on originShift; the instance matrices are rebuilt from the bodies each frame (meshes are
 * flagged noOriginShift). `damage.restored` (R) clears them: the scatter regrows its trees.
 */

const CAP = 8;
const TYPES = [ST.pine, ST.round, ST.palm] as const;
const KEYS = ['pine', 'round', 'palm'];
/** Per type: model height (scale 1), trunk radius, crown radius / centre height, centre-of-mass height (share), mass (kg). */
const SHAPE = [
  { H: 9, trunkR: 0.42, crownR: 2.6, crownY: 4.6, crownX: 0, com: 0.38, mass: 1700 },
  { H: 7.5, trunkR: 0.48, crownR: 2.8, crownY: 5.0, crownX: 0, com: 0.45, mass: 1500 },
  { H: 8.5, trunkR: 0.32, crownR: 2.2, crownY: 8.3, crownX: 1.6, com: 0.5, mass: 900 },
];

interface Log {
  body: number;
  type: number;
  slot: number;
  sc: number;
  sy: number;
  /** COM height above the base (m, scaled). */
  hc: number;
  mass: number;
  radius: number;
  born: number;
  /** Scatter tint (× the model's vertex colours). */
  tr: number;
  tg: number;
  tb: number;
  readonly prevP: THREE.Vector3;
  readonly curP: THREE.Vector3;
  readonly prevQ: THREE.Quaternion;
  readonly curQ: THREE.Quaternion;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _up = new THREE.Vector3(0, 1, 0);
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };

export class Uproot {
  private meshes: (THREE.InstancedMesh | null)[] = [null, null, null];
  private mat: THREE.MeshStandardMaterial | null = null;
  readonly logs: Log[] = [];
  /** body handle → log (grab kind 'tree', impact mass). */
  private byBody = new Map<number, Log>();
  /** The intercept takes only the instance we asked for. */
  private armed = false;
  private taken: ScatterBreak | null = null;
  private offs: (() => void)[] = [];
  private clock = 0;
  uprooted = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    const T = this.ctx.terrain;
    if (!T?.scatterIntercept || !T.breakScatterInstance) return;
    for (let k = 0; k < TYPES.length; k++) T.scatterIntercept(KEYS[k], (b) => this.intercept(b));
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0, flatShading: true });
    warmMaterials(this.ctx, [{ material: this.mat, instanced: 'color', shadow: true }]);
    // the three tree meshes are built in the background (≤ 2 ms slices): the first uproot doesn't hitch
    let k = 0;
    this.ctx.tasks.enqueue('gravitygun.uproot', () => {
      if (!this.mat) return true;
      this.mesh(k++);
      return k >= TYPES.length;
    });
    this.offs.push(this.ctx.events.on('damage.restored', (e) => {
      if (!e.near) this.clear();
    }));
    this.offs.push(this.ctx.events.on('originShift', ({ delta }) => {
      for (const l of this.logs) {
        l.prevP.sub(delta);
        l.curP.sub(delta);
      }
    }));
  }

  private mesh(k: number): THREE.InstancedMesh {
    let m = this.meshes[k];
    if (m) return m;
    const geo = k === 0 ? pineGeometry(0) : k === 1 ? roundTreeGeometry(0) : palmGeometry();
    m = new THREE.InstancedMesh(geo, this.mat!, CAP);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3).fill(1), 3);
    m.count = 0;
    m.visible = false;
    m.frustumCulled = false;
    m.castShadow = true;
    m.receiveShadow = true;
    m.userData.noOriginShift = true;
    m.userData.owner = 'gravitygun';
    this.ctx.engine.scene.add(m);
    this.meshes[k] = m;
    return m;
  }

  /** Is this collider a standing scatter tree we can pull out? */
  isTree(collider: number): boolean {
    const d = this.ctx.physics.tagOf(collider)?.data as ScatterColTag | undefined;
    return !!d && d.scatterCol === true && TYPES.indexOf(d.rec.t as (typeof TYPES)[number]) >= 0 && !!this.mat;
  }

  /** Body → its uprooted-tree log (null = not ours). */
  logOf(body: number): { mass: number; radius: number } | null {
    return this.byBody.get(body) ?? null;
  }

  private intercept(b: ScatterBreak): boolean {
    if (!this.armed) return false;
    this.armed = false;
    this.taken = b;
    return true;
  }

  /** Tear the tree behind `collider` out of the ground → its new dynamic body (null = not a tree / failed). */
  uproot(collider: number, toward: THREE.Vector3): RAPIER_T.RigidBody | null {
    const { ctx } = this;
    const d = ctx.physics.tagOf(collider)?.data as ScatterColTag | undefined;
    const world = ctx.physics.world;
    if (!d || d.scatterCol !== true || !world || !this.mat) return null;
    const k = TYPES.indexOf(d.rec.t as (typeof TYPES)[number]);
    if (k < 0) return null;
    const r = d.rec;
    this.armed = true;
    this.taken = null;
    let ok = false;
    try {
      ok = !!ctx.terrain?.breakScatterInstance?.(r.cx, r.cz, r.t, r.i, 30, toward);
    } catch {
      ok = false;
    }
    this.armed = false;
    const b = this.taken as ScatterBreak | null;
    this.taken = null;
    if (!ok || !b) return null;
    if (this.logs.length >= CAP) this.remove(0, true);
    const S = SHAPE[k];
    const sc = Math.max(0.3, b.scale), sy = Math.max(0.3, Math.abs(b.sy));
    const H = S.H * sy;
    const hc = H * S.com;
    _q.setFromAxisAngle(_up, b.yaw);
    const desc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(b.x, b.y + hc, b.z)
      .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
      .setLinearDamping(0.05)
      .setAngularDamping(0.4);
    const body = world.createRigidBody(desc);
    const mass = S.mass * sc * sc * sy;
    const gr = groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
    const trunkH = (S.crownR > 0 ? S.crownY : S.H) * sy;
    const tr = S.trunkR * sc;
    const c1 = world.createCollider(
      RAPIER.ColliderDesc.cylinder(trunkH * 0.5, tr).setTranslation(0, trunkH * 0.5 - hc, 0).setMass(mass * 0.6)
        .setFriction(0.9).setRestitution(0.05).setCollisionGroups(gr), body);
    const cr = S.crownR * Math.min(sc, sy * 1.2);
    // the crown: a ball (palm fronds sit off the curved trunk's top, in the model's +X)
    const c2 = world.createCollider(
      RAPIER.ColliderDesc.ball(cr).setTranslation(S.crownX * sc, S.crownY * sy - hc, 0).setMass(mass * 0.4)
        .setFriction(0.6).setRestitution(0.1).setCollisionGroups(gr), body);
    ctx.physics.tag(c1, { kind: 'debris', material: 'wood' });
    ctx.physics.tag(c2, { kind: 'debris', material: 'foliage' });
    const log: Log = {
      body: body.handle, type: k, slot: this.logs.length, sc, sy, hc, mass, radius: Math.max(H - hc, hc, cr),
      born: this.clock, tr: b.r, tg: b.g, tb: b.b, prevP: new THREE.Vector3(b.x, b.y + hc, b.z), curP: new THREE.Vector3(b.x, b.y + hc, b.z),
      prevQ: _q.clone(), curQ: _q.clone(),
    };
    this.logs.push(log);
    this.byBody.set(body.handle, log);
    this.mesh(k);
    this.rebuildSlots();
    this.uprooted++;
    // the root ball tears out: soil + clods + leaves, a crack of roots
    _p.set(b.x, b.y + 0.3, b.z);
    ctx.fx.dust(_p, 1.3 + sc * 0.4, 0x7a5a3a);
    ctx.damage?.debris?.burst(_p, { count: 14, size: 0.35 + sc * 0.15, look: 'dirt', velocity: _s.set(0, 7, 0), speed: 6 });
    _p.y += H * 0.6;
    ctx.damage?.debris?.burst(_p, { count: 10, size: 0.3, look: 'foliage', speed: 4 });
    return body;
  }

  /** Instance slots are dense per type, in log order (colours rewritten: ≤ CAP, only on add / remove). */
  private rebuildSlots(): void {
    const n = [0, 0, 0];
    for (const l of this.logs) {
      const m = this.meshes[l.type];
      l.slot = n[l.type]++;
      if (m) m.setColorAt(l.slot, _c.setRGB(l.tr, l.tg, l.tb));
    }
    for (let k = 0; k < 3; k++) {
      const m = this.meshes[k];
      if (!m) continue;
      m.count = n[k];
      m.visible = n[k] > 0;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
    this.update(1);
  }

  private remove(i: number, poof: boolean): void {
    const l = this.logs[i];
    const b = this.bodyOf(l.body);
    if (b && poof) {
      const t = b.translation(_rt);
      this.ctx.fx.dust(_p.set(t.x, t.y, t.z), 1, 0x8a7a5a);
    }
    if (b) this.ctx.physics.removeBody(b);
    this.byBody.delete(l.body);
    this.logs.splice(i, 1);
    this.rebuildSlots();
  }

  clear(): void {
    for (let i = this.logs.length - 1; i >= 0; i--) this.remove(i, false);
  }

  private bodyOf(h: number): RAPIER_T.RigidBody | null {
    const w = this.ctx.physics.world;
    if (!w || !(h >= 0)) return null;
    try {
      return w.getRigidBody(h) ?? null;
    } catch {
      return null;
    }
  }

  /** After physics.step: capture poses for the render interpolation; far / fallen-through logs go. */
  postStep(dt: number): void {
    this.clock += dt;
    const cam = this.ctx.engine.camera.position;
    for (let i = this.logs.length - 1; i >= 0; i--) {
      const l = this.logs[i];
      const b = this.bodyOf(l.body);
      if (!b) {
        this.remove(i, false);
        continue;
      }
      const t = b.translation(_rt);
      const r = b.rotation(_rq);
      l.prevP.copy(l.curP);
      l.prevQ.copy(l.curQ);
      l.curP.set(t.x, t.y, t.z);
      l.curQ.set(r.x, r.y, r.z, r.w);
      const dx = t.x - cam.x, dz = t.z - cam.z;
      if (dx * dx + dz * dz > 900 * 900 || t.y < -500) this.remove(i, false);
    }
  }

  /** Per frame: instance matrices from the interpolated bodies. */
  update(alpha: number): void {
    if (!this.logs.length) return;
    for (const l of this.logs) {
      const m = this.meshes[l.type];
      if (!m) continue;
      _p.lerpVectors(l.prevP, l.curP, alpha);
      _q.slerpQuaternions(l.prevQ, l.curQ, alpha);
      // body frame → model base: down by the COM height, then the instance scale
      _m.compose(_p, _q, _s.set(1, 1, 1));
      _m2.makeScale(l.sc, l.sy, l.sc).setPosition(0, -l.hc, 0);
      _m.multiply(_m2);
      m.setMatrixAt(l.slot, _m);
    }
    for (const m of this.meshes) if (m && m.count) m.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.ctx.tasks.cancel('gravitygun.uproot');
    this.clear();
    const T = this.ctx.terrain;
    for (const key of KEYS) T?.scatterIntercept?.(key, null);
    for (const f of this.offs) f();
    this.offs = [];
    for (let k = 0; k < 3; k++) {
      const m = this.meshes[k];
      if (m) {
        m.removeFromParent();
        m.geometry.dispose();
      }
      this.meshes[k] = null;
    }
    this.mat?.dispose();
    this.mat = null;
  }
}
