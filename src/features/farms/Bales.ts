import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { FireHandle, GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { FARMS } from './config';
import { BALE, bale } from './models';

/**
 * S03 · Round hay bales (Ø 1.6 m, 350 kg) of every farm in full detail: ONE InstancedMesh (slots recycled per farm),
 * the nearest ≤ 160 within 300 m of the focus get a SLEEPING dynamic cylinder (a hit, a blast or a car wakes it: it
 * rolls down the slope), each bodied bale is a D01 destructible (blasts push it through `pushBody`; explosions and
 * fire light it: it burns ~20 s, rolling fire wheel, then lies charred; a big hit bursts it into loose hay).
 * State is per farm, ABSOLUTE (Float64): a farm that drops out of detail keeps where its bales went.
 */

export interface BaleSet {
  n: number;
  /** ABSOLUTE centre (NaN y = not placed on the ground yet). */
  x: Float64Array;
  y: Float64Array;
  z: Float64Array;
  q: Float32Array;
  /** 0 never moved · 1 moved · 2 burst (gone) */
  state: Uint8Array;
  /** Burn time left (s, > 0 burning), −1 burnt. */
  burn: Float32Array;
  slot: Int32Array;
  /** Rapier body handle or −1 (Float64: handles are bit-cast doubles). */
  body: Float64Array;
  dh: (DestructibleHandle | null)[];
  attached: boolean;
}

interface Burner {
  set: BaleSet;
  i: number;
  anchor: THREE.Object3D;
  fire: FireHandle | null;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _t = new THREE.Vector3();
const _c = new THREE.Color();
const _up = new THREE.Vector3(0, 1, 0);
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _bt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _br: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const AXIS_Q = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 }; // cylinder Y axis → the bale's X axis
const HAY = new THREE.Color(1, 1, 1);
const CHAR = new THREE.Color(0.22, 0.19, 0.16);

export function newBaleSet(xzYaw: Float64Array, cap: number): BaleSet {
  const n = Math.min(cap, Math.floor(xzYaw.length / 3));
  const s: BaleSet = {
    n,
    x: new Float64Array(n), y: new Float64Array(n).fill(NaN), z: new Float64Array(n), q: new Float32Array(n * 4),
    state: new Uint8Array(n), burn: new Float32Array(n), slot: new Int32Array(n).fill(-1), body: new Float64Array(n).fill(-1),
    dh: new Array(n).fill(null), attached: false,
  };
  for (let i = 0; i < n; i++) {
    s.x[i] = xzYaw[i * 3];
    s.z[i] = xzYaw[i * 3 + 1];
    _q.setFromAxisAngle(_up, xzYaw[i * 3 + 2]);
    s.q[i * 4] = _q.x;
    s.q[i * 4 + 1] = _q.y;
    s.q[i * 4 + 2] = _q.z;
    s.q[i * 4 + 3] = _q.w;
  }
  return s;
}

export class Bales {
  mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private cap = 1600;
  private free: number[] = [];
  private high = 0;
  private sets: BaleSet[] = [];
  private nBodies = 0;
  private burners: Burner[] = [];
  private anchors: THREE.Object3D[] = [];
  private dirty = false;
  private colorDirty = false;
  private physT = 0;
  readonly stats = { attached: 0, bodies: 0, burning: 0, burst: 0, awake: 0 };
  // candidate scratch (reused)
  private candS: BaleSet[] = [];
  private candI: number[] = [];
  private candD: number[] = [];
  private order: number[] = [];

  constructor(private ctx: GameContext) {}

  init(): void {
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 });
    mat.name = 'farms-bales';
    this.mat = mat;
    const mesh = new THREE.InstancedMesh(bale(), mat, this.cap);
    mesh.name = 'farms-bales';
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 3).fill(1), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.visible = false;
    mesh.userData.perfOwner = 'farms';
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    warmMaterials(this.ctx, [{ material: mat, instanced: 'color', shadow: true, geometry: mesh.geometry }]);
    for (let k = 0; k < 10; k++) {
      const a = new THREE.Object3D();
      a.name = 'farms-bale-fire';
      this.ctx.engine.scene.add(a);
      this.anchors.push(a);
    }
  }

  // ─────────────────────────────── attach / detach (farm detail on / off) ───────────────────────────────
  /** Show a farm's bales (places them on the ground the first time). `ground(ax, az)` = terrain height. */
  attach(set: BaleSet, ground: (ax: number, az: number) => number): void {
    if (set.attached || !this.mesh) return;
    set.attached = true;
    this.sets.push(set);
    for (let i = 0; i < set.n; i++) {
      if (set.state[i] === 2) continue;
      if (!(set.y[i] === set.y[i])) set.y[i] = ground(set.x[i], set.z[i]) + BALE.r - 0.06;
      const s = this.alloc();
      set.slot[i] = s;
      if (s >= 0) {
        this.write(set, i);
        this.tint(set, i);
      }
    }
    this.stats.attached += set.n;
  }

  detach(set: BaleSet): void {
    if (!set.attached) return;
    set.attached = false;
    const k = this.sets.indexOf(set);
    if (k >= 0) this.sets.splice(k, 1);
    for (let i = 0; i < set.n; i++) {
      this.dropBody(set, i);
      this.release(set.slot[i]);
      set.slot[i] = -1;
      // a fire left behind goes out (the bale stays as it was: charred later)
      if (set.burn[i] > 0) set.burn[i] = -1;
    }
    for (let b = this.burners.length - 1; b >= 0; b--) if (this.burners[b].set === set) this.stopBurner(b);
    this.stats.attached = Math.max(0, this.stats.attached - set.n);
  }

  private alloc(): number {
    const m = this.mesh;
    if (!m) return -1;
    const f = this.free.pop();
    if (f !== undefined) return f;
    if (this.high >= this.cap) return -1;
    const i = this.high++;
    m.count = this.high;
    m.visible = true;
    return i;
  }

  private release(slot: number): void {
    const m = this.mesh;
    if (!m || slot < 0) return;
    (m.instanceMatrix.array as Float32Array).fill(0, slot * 16, slot * 16 + 16);
    this.free.push(slot);
    this.dirty = true;
  }

  private write(set: BaleSet, i: number): void {
    const m = this.mesh;
    const slot = set.slot[i];
    if (!m || slot < 0) return;
    if (set.state[i] === 2) {
      (m.instanceMatrix.array as Float32Array).fill(0, slot * 16, slot * 16 + 16);
      this.dirty = true;
      return;
    }
    const o = this.ctx.origin.offset;
    const mp = m.position;
    _p.set(set.x[i] - o.x - mp.x, set.y[i] - mp.y, set.z[i] - o.z - mp.z);
    _q.set(set.q[i * 4], set.q[i * 4 + 1], set.q[i * 4 + 2], set.q[i * 4 + 3]);
    _m.compose(_p, _q, _s);
    _m.toArray(m.instanceMatrix.array as Float32Array, slot * 16);
    this.dirty = true;
  }

  private tint(set: BaleSet, i: number): void {
    const m = this.mesh;
    const slot = set.slot[i];
    if (!m?.instanceColor || slot < 0) return;
    const c = set.burn[i] < 0 ? CHAR : set.burn[i] > 0 ? _c.copy(HAY).lerp(CHAR, 0.35) : HAY;
    m.instanceColor.setXYZ(slot, c.r, c.g, c.b);
    this.colorDirty = true;
  }

  // ─────────────────────────────── bodies ───────────────────────────────
  private makeBody(set: BaleSet, i: number): void {
    const w = this.ctx.physics?.world;
    if (!w || set.body[i] >= 0 || set.state[i] === 2) return;
    const o = this.ctx.origin.offset;
    _rq.x = set.q[i * 4];
    _rq.y = set.q[i * 4 + 1];
    _rq.z = set.q[i * 4 + 2];
    _rq.w = set.q[i * 4 + 3];
    try {
      const bd = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(set.x[i] - o.x, set.y[i], set.z[i] - o.z)
        .setRotation(_rq)
        .setLinearDamping(0.06)
        .setAngularDamping(0.35)
        .setCanSleep(true)
        .setSleeping(true);
      const body = w.createRigidBody(bd);
      const vol = Math.PI * BALE.r * BALE.r * BALE.len;
      const cd = RAPIER.ColliderDesc.cylinder(BALE.len / 2, BALE.r)
        .setRotation(AXIS_Q)
        .setDensity(350 / vol)
        .setFriction(0.9)
        .setRestitution(0.08)
        .setCollisionGroups(groups(G.PROP, G.ALL));
      const col = w.createCollider(cd, body);
      this.ctx.physics.tag(col, { kind: 'prop', material: 'foliage' });
      set.body[i] = body.handle;
      this.nBodies++;
      const D = this.ctx.damage;
      if (D) {
        const dh = D.register({
          kind: 'prop', material: 'soft', center: _t.set(set.x[i] - o.x, set.y[i], set.z[i] - o.z), radius: 0.95, hp: 90,
          pushBody: body, owner: set, colliders: [col.handle],
          onHit: (_h, hit) => this.onHit(set, i, hit),
          onDestroyed: (_h, hit) => this.burst(set, i, hit),
        });
        set.dh[i] = dh;
      }
    } catch (err) {
      reportError('[farms] bale body failed', err);
    }
  }

  private dropBody(set: BaleSet, i: number): void {
    const h = set.body[i];
    if (h >= 0) {
      const w = this.ctx.physics?.world;
      const b = w?.getRigidBody(h);
      if (b) {
        try {
          this.ctx.physics.removeBody(b);
        } catch {
          /* world gone */
        }
      }
      set.body[i] = -1;
      this.nBodies = Math.max(0, this.nBodies - 1);
    }
    const dh = set.dh[i];
    if (dh) {
      try {
        dh.unregister();
      } catch {
        /* gone */
      }
      set.dh[i] = null;
    }
  }

  /** Every 0.5 s: bodies for the nearest bales within 300 m (≤ 160), released beyond 340 m. */
  private planBodies(fx: number, fz: number): void {
    const R = 300, R2 = 340 * 340, CAP = 160;
    this.candS.length = 0;
    this.candI.length = 0;
    this.candD.length = 0;
    for (const set of this.sets) {
      for (let i = 0; i < set.n; i++) {
        if (set.state[i] === 2) continue;
        const dx = set.x[i] - fx, dz = set.z[i] - fz;
        const d2 = dx * dx + dz * dz;
        if (set.body[i] >= 0) {
          if (d2 > R2) this.dropBody(set, i);
          continue;
        }
        if (d2 < R * R) {
          this.candS.push(set);
          this.candI.push(i);
          this.candD.push(d2);
        }
      }
    }
    const n = this.candS.length;
    if (!n || this.nBodies >= CAP) return;
    this.order.length = n;
    for (let k = 0; k < n; k++) this.order[k] = k;
    this.order.sort((a, b) => this.candD[a] - this.candD[b]);
    for (let k = 0; k < n && this.nBodies < CAP; k++) {
      const c = this.order[k];
      this.makeBody(this.candS[c], this.candI[c]);
    }
  }

  // ─────────────────────────────── D01 ───────────────────────────────
  private onHit(set: BaleSet, i: number, hit: DamageHit): void {
    if (set.state[i] === 2) return;
    const k = hit.input.kind;
    if ((k === 'explosion' && hit.amount > 12) || k === 'fire' || k === 'lava' || k === 'beam') this.ignite(set, i);
    set.state[i] = Math.max(set.state[i], 1);
    const w = this.ctx.physics?.world;
    const b = set.body[i] >= 0 ? w?.getRigidBody(set.body[i]) : null;
    b?.wakeUp();
  }

  /** Light a bale: ~20 s of fire (a rolling fire wheel when it moves), then charred. */
  ignite(set: BaleSet, i: number): void {
    if (set.state[i] === 2 || set.burn[i] !== 0) return;
    set.burn[i] = 18 + Math.random() * 6;
    this.tint(set, i);
    this.stats.burning++;
    if (this.burners.length < this.anchors.length && set.slot[i] >= 0) {
      const anchor = this.anchors.find((a) => !this.burners.some((b) => b.anchor === a));
      if (anchor) {
        const o = this.ctx.origin.offset;
        anchor.position.set(set.x[i] - o.x, set.y[i], set.z[i] - o.z);
        let fire: FireHandle | null = null;
        try {
          fire = this.ctx.fx.attachFire(anchor, _t.set(0, 0.4, 0), 0.9);
        } catch {
          /* fx */
        }
        this.burners.push({ set, i, anchor, fire });
      }
    }
  }

  private burst(set: BaleSet, i: number, hit: DamageHit | null): void {
    if (set.state[i] === 2) return;
    const o = this.ctx.origin.offset;
    _t.set(set.x[i] - o.x, set.y[i], set.z[i] - o.z);
    try {
      this.ctx.fx.debrisBurst?.({ position: _t, velocity: _p.set(0, 3, 0).addScaledVector(hit?.dir ?? _up, 6), count: 18, size: 0.6, kind: 'paper' });
      this.ctx.fx.dust(_t, 1.2, 0xe2be6a);
    } catch {
      /* fx */
    }
    set.state[i] = 2;
    this.stats.burst++;
    for (let b = this.burners.length - 1; b >= 0; b--) if (this.burners[b].set === set && this.burners[b].i === i) this.stopBurner(b);
    this.dropBody(set, i);
    this.write(set, i);
  }

  private stopBurner(b: number): void {
    const br = this.burners[b];
    try {
      br.fire?.stop();
    } catch {
      /* fx */
    }
    this.burners.splice(b, 1);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const m = this.mesh;
    if (!m) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const w = ctx.physics?.world;
    this.physT -= dt;
    if (this.physT <= 0) {
      this.physT = 0.5;
      const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
      this.planBodies(f.x + o.x, f.z + o.z);
    }
    // awake bodies → state + instances
    let awake = 0;
    for (const set of this.sets) {
      for (let i = 0; i < set.n; i++) {
        const h = set.body[i];
        if (h < 0 || !w) continue;
        const b = w.getRigidBody(h);
        if (!b) {
          set.body[i] = -1;
          this.nBodies = Math.max(0, this.nBodies - 1);
          continue;
        }
        if (b.isSleeping()) continue;
        awake++;
        const t = b.translation(_bt);
        const r = b.rotation(_br);
        set.x[i] = t.x + o.x;
        set.y[i] = t.y;
        set.z[i] = t.z + o.z;
        set.q[i * 4] = r.x;
        set.q[i * 4 + 1] = r.y;
        set.q[i * 4 + 2] = r.z;
        set.q[i * 4 + 3] = r.w;
        set.state[i] = Math.max(set.state[i], 1);
        if (t.y < -200) {
          set.state[i] = 2;
          this.dropBody(set, i);
        }
        this.write(set, i);
        set.dh[i]?.setPose(_t.set(t.x, t.y, t.z));
      }
    }
    this.stats.awake = awake;
    // fires
    for (let b = this.burners.length - 1; b >= 0; b--) {
      const br = this.burners[b];
      br.anchor.position.set(br.set.x[br.i] - o.x, br.set.y[br.i], br.set.z[br.i] - o.z);
    }
    let burning = 0;
    for (const set of this.sets) {
      for (let i = 0; i < set.n; i++) {
        if (!(set.burn[i] > 0)) continue;
        burning++;
        set.burn[i] -= dt;
        if (set.burn[i] <= 0) {
          set.burn[i] = -1;
          this.tint(set, i);
          for (let b = this.burners.length - 1; b >= 0; b--) if (this.burners[b].set === set && this.burners[b].i === i) this.stopBurner(b);
        }
      }
    }
    this.stats.burning = burning;
    this.stats.bodies = this.nBodies;
    // rebase a far-drifted mesh from the ABSOLUTE state
    const mp = m.position;
    if (Math.abs(mp.x) > 4000 || Math.abs(mp.z) > 4000) {
      mp.set(0, 0, 0);
      for (const set of this.sets) for (let i = 0; i < set.n; i++) this.write(set, i);
    }
    if (this.dirty) {
      m.instanceMatrix.needsUpdate = true;
      this.dirty = false;
    }
    if (this.colorDirty && m.instanceColor) {
      m.instanceColor.needsUpdate = true;
      this.colorDirty = false;
    }
    m.visible = this.high > this.free.length;
  }

  /** Bales within r of a LOCAL point (stampedes, fires): light them. */
  igniteNear(p: THREE.Vector3, r: number): number {
    const o = this.ctx.origin.offset;
    let n = 0;
    for (const set of this.sets) {
      for (let i = 0; i < set.n; i++) {
        const dx = set.x[i] - o.x - p.x, dz = set.z[i] - o.z - p.z;
        if (dx * dx + dz * dz < r * r && set.burn[i] === 0 && set.state[i] !== 2) {
          this.ignite(set, i);
          n++;
        }
      }
    }
    return n;
  }

  /** Back as laid out (farms reset): every bale of the set on its spot, unburnt. */
  reset(set: BaleSet, xzYaw: Float64Array, ground: (ax: number, az: number) => number): void {
    const was = set.attached;
    if (was) this.detach(set);
    for (let i = 0; i < set.n; i++) {
      set.x[i] = xzYaw[i * 3];
      set.z[i] = xzYaw[i * 3 + 1];
      set.y[i] = NaN;
      _q.setFromAxisAngle(_up, xzYaw[i * 3 + 2]);
      set.q[i * 4] = _q.x;
      set.q[i * 4 + 1] = _q.y;
      set.q[i * 4 + 2] = _q.z;
      set.q[i * 4 + 3] = _q.w;
      set.state[i] = 0;
      set.burn[i] = 0;
    }
    if (was) this.attach(set, ground);
  }

  dispose(): void {
    for (const set of [...this.sets]) this.detach(set);
    for (const a of this.anchors) a.removeFromParent();
    this.anchors.length = 0;
    const m = this.mesh;
    if (m) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.mat?.dispose();
    this.mesh = null;
  }
}
