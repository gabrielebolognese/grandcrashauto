import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { MATS, PF, type PetMat } from './config';
import { instMaterial, petMaterial } from './Materials';

/**
 * T2-N13 · shards: one InstancedMesh per material (glass tetras, marble chunks, gold coins, ice slabs), stable slots per
 * pool (swap-remove on death: the instance index IS the particle index, colours written once). Ballistic particles on
 * GAME time (slow-mo stretches the rain) bounce on the burst's ground height; the nearest few of each burst are real
 * small Rapier bodies (Z05 `track(… bury)`: when they settle far away they become graveyard rubble) drawn through the
 * same pool from their body pose. Origin shift: the meshes are `noOriginShift`, our arrays shift themselves.
 */

const SH_GROUPS = groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS);

class Pool {
  readonly mesh: THREE.InstancedMesh;
  n = 0;
  readonly px: Float32Array;
  readonly py: Float32Array;
  readonly pz: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly vz: Float32Array;
  /** Rotation: quaternion (x, y, z, w) + spin axis × rate. */
  readonly q: Float32Array;
  readonly w: Float32Array;
  readonly size: Float32Array;
  readonly life: Float32Array;
  readonly age: Float32Array;
  readonly ground: Float32Array;
  readonly col: Float32Array;
  /** Real body handle (NaN = ballistic). */
  readonly body: Float64Array;
  readonly proxy: (THREE.Mesh | null)[];
  readonly geo: THREE.BufferGeometry;

  constructor(readonly kind: PetMat, readonly cap: number, geo: THREE.BufferGeometry) {
    this.geo = geo;
    this.mesh = new THREE.InstancedMesh(geo, instMaterial(kind), cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'petrify';
    this.mesh.name = `petrify.shards.${kind}`;
    this.mesh.castShadow = kind !== 'glass';
    this.px = new Float32Array(cap);
    this.py = new Float32Array(cap);
    this.pz = new Float32Array(cap);
    this.vx = new Float32Array(cap);
    this.vy = new Float32Array(cap);
    this.vz = new Float32Array(cap);
    this.q = new Float32Array(cap * 4);
    this.w = new Float32Array(cap * 3);
    this.size = new Float32Array(cap);
    this.life = new Float32Array(cap);
    this.age = new Float32Array(cap);
    this.ground = new Float32Array(cap);
    this.col = new Float32Array(cap * 3);
    this.body = new Float64Array(cap).fill(NaN);
    this.proxy = new Array(cap).fill(null);
  }

  /** Move slot b into slot a (swap-remove). */
  move(a: number, b: number): void {
    this.px[a] = this.px[b];
    this.py[a] = this.py[b];
    this.pz[a] = this.pz[b];
    this.vx[a] = this.vx[b];
    this.vy[a] = this.vy[b];
    this.vz[a] = this.vz[b];
    for (let k = 0; k < 4; k++) this.q[a * 4 + k] = this.q[b * 4 + k];
    for (let k = 0; k < 3; k++) {
      this.w[a * 3 + k] = this.w[b * 3 + k];
      this.col[a * 3 + k] = this.col[b * 3 + k];
    }
    this.size[a] = this.size[b];
    this.life[a] = this.life[b];
    this.age[a] = this.age[b];
    this.ground[a] = this.ground[b];
    this.body[a] = this.body[b];
    this.proxy[a] = this.proxy[b];
    this.body[b] = NaN;
    this.proxy[b] = null;
    const ic = this.mesh.instanceColor!;
    ic.setXYZ(a, this.col[a * 3], this.col[a * 3 + 1], this.col[a * 3 + 2]);
  }
}

/** Per-material palettes (linear-ish RGB triples) the shard colours are drawn from. */
const PALETTE: Record<PetMat, number[]> = {
  marble: [0xf3eee5, 0xe6dfd2, 0xd8cfe6, 0xfff8ee],
  gold: [0xffd76a, 0xffc23a, 0xffe7a0, 0xf0b030],
  glass: [0xd8f0ff, 0xbfe6ff, 0xffffff, 0x9fd8ff],
  ice: [0xe8f7ff, 0xcfeeff, 0xffffff, 0xb8e4f8],
};

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _tint = new THREE.Color();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };

export interface BurstOpts {
  kind: PetMat;
  /** LOCAL centre, half extents of the source (m), its velocity, the push (Δv m/s along dir; 0 = radial). */
  x: number;
  y: number;
  z: number;
  r: number;
  vx: number;
  vy: number;
  vz: number;
  push: number;
  count: number;
  real: number;
  ground: number;
  /** Tinted (fireball lumps): base colour override (hex) mixed 50 % with the palette. */
  tint?: number;
}

export class Shards {
  readonly pools: Record<PetMat, Pool>;
  private readonly root = new THREE.Group();
  private realN = 0;
  private realQueue: { kind: PetMat; h: number }[] = [];
  private readonly onRemove = (b: RAPIER_T.RigidBody): void => this.forget(b.handle, true);
  live = 0;

  constructor(private readonly ctx: GameContext, cap: number) {
    const geos: Record<PetMat, THREE.BufferGeometry> = {
      glass: new THREE.TetrahedronGeometry(1, 0),
      marble: new THREE.DodecahedronGeometry(1, 0),
      gold: new THREE.CylinderGeometry(1, 1, 0.16, 12),
      ice: new THREE.BoxGeometry(1.4, 0.4, 1),
    };
    this.pools = {
      marble: new Pool('marble', cap, geos.marble),
      gold: new Pool('gold', cap, geos.gold),
      glass: new Pool('glass', cap, geos.glass),
      ice: new Pool('ice', cap, geos.ice),
    };
    this.root.name = 'petrify.shards';
    this.root.userData.noOriginShift = true;
    this.root.userData.owner = 'petrify';
    for (const k of MATS) this.root.add(this.pools[k].mesh);
  }

  init(): void {
    this.ctx.engine.scene.add(this.root);
  }

  /** Throw a burst of shards out of a LOCAL box (r = half size). Returns how many. */
  burst(o: BurstOpts): number {
    const pool = this.pools[o.kind];
    const n = Math.min(o.count | 0, pool.cap);
    if (n <= 0) return 0;
    const pal = PALETTE[o.kind];
    const coin = o.kind === 'gold';
    const life = coin ? PF.coinLife : PF.shardLife;
    const baseSize = THREE.MathUtils.clamp(o.r * 0.09, 0.08, 1.1) * (coin ? 0.55 : 1);
    let real = Math.min(o.real | 0, n);
    for (let k = 0; k < n; k++) {
      let i = pool.n;
      if (i >= pool.cap) {
        // full: recycle the oldest-looking slot (the first one)
        this.kill(pool, 0);
        i = pool.n;
      }
      pool.n++;
      // inside the source volume
      const ux = Math.random() * 2 - 1, uy = Math.random() * 2 - 1, uz = Math.random() * 2 - 1;
      const x = o.x + ux * o.r * 0.8, y = o.y + uy * o.r * 0.6, z = o.z + uz * o.r * 0.8;
      pool.px[i] = x;
      pool.py[i] = Math.max(o.ground + 0.1, y);
      pool.pz[i] = z;
      const l = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
      const sp = o.push * (0.35 + Math.random() * 0.9);
      pool.vx[i] = o.vx * PF.shardKeep + (ux / l) * sp + (Math.random() - 0.5) * 2;
      pool.vy[i] = o.vy * PF.shardKeep + Math.abs(uy / l) * sp * 0.8 + (coin ? 4 + Math.random() * 7 : 1 + Math.random() * 3);
      pool.vz[i] = o.vz * PF.shardKeep + (uz / l) * sp + (Math.random() - 0.5) * 2;
      _q.setFromAxisAngle(_p.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize(), Math.random() * 6.28);
      pool.q[i * 4] = _q.x;
      pool.q[i * 4 + 1] = _q.y;
      pool.q[i * 4 + 2] = _q.z;
      pool.q[i * 4 + 3] = _q.w;
      const wr = coin ? 8 + Math.random() * 14 : 2 + Math.random() * 10;
      _p.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();
      pool.w[i * 3] = _p.x * wr;
      pool.w[i * 3 + 1] = _p.y * wr;
      pool.w[i * 3 + 2] = _p.z * wr;
      pool.size[i] = baseSize * (0.35 + Math.random() * Math.random() * 1.6);
      pool.life[i] = life * (0.6 + Math.random() * 0.4);
      pool.age[i] = 0;
      pool.ground[i] = o.ground;
      _c.setHex(pal[(Math.random() * pal.length) | 0]);
      if (o.tint !== undefined) _c.lerp(_tint.setHex(o.tint), 0.55);
      const br = 0.85 + Math.random() * 0.3;
      pool.col[i * 3] = _c.r * br;
      pool.col[i * 3 + 1] = _c.g * br;
      pool.col[i * 3 + 2] = _c.b * br;
      pool.mesh.instanceColor!.setXYZ(i, pool.col[i * 3], pool.col[i * 3 + 1], pool.col[i * 3 + 2]);
      pool.body[i] = NaN;
      pool.proxy[i] = null;
      if (real > 0 && this.realN < PF.realMax) {
        real--;
        this.makeReal(pool, i);
      }
    }
    pool.mesh.instanceColor!.needsUpdate = true;
    this.countLive();
    return n;
  }

  private makeReal(pool: Pool, i: number): void {
    const ctx = this.ctx;
    try {
      const s = Math.max(0.12, pool.size[i]);
      const d = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(pool.px[i], pool.py[i], pool.pz[i])
        .setRotation({ x: pool.q[i * 4], y: pool.q[i * 4 + 1], z: pool.q[i * 4 + 2], w: pool.q[i * 4 + 3] })
        .setLinvel(pool.vx[i], pool.vy[i], pool.vz[i])
        .setAngvel({ x: pool.w[i * 3], y: pool.w[i * 3 + 1], z: pool.w[i * 3 + 2] })
        .setLinearDamping(0.05)
        .setAngularDamping(0.4);
      const b = ctx.physics.world.createRigidBody(d);
      const cd = pool.kind === 'gold'
        ? RAPIER.ColliderDesc.cylinder(0.08 * s, s)
        : pool.kind === 'ice'
          ? RAPIER.ColliderDesc.cuboid(0.7 * s, 0.2 * s, 0.5 * s)
          : RAPIER.ColliderDesc.ball(0.75 * s);
      cd.setDensity(pool.kind === 'gold' ? 4000 : 2400).setFriction(0.6).setRestitution(pool.kind === 'gold' ? 0.45 : 0.25).setCollisionGroups(SH_GROUPS);
      const c = ctx.physics.world.createCollider(cd, b);
      ctx.physics.tag(c, { kind: 'debris', material: pool.kind === 'gold' ? 'metal' : pool.kind === 'marble' ? 'rock' : 'glass' });
      const proxy = new THREE.Mesh(pool.geo, petMaterial(pool.kind));
      proxy.name = 'petrify.shard';
      proxy.scale.setScalar(s);
      proxy.position.set(pool.px[i], pool.py[i], pool.pz[i]);
      pool.body[i] = b.handle;
      pool.proxy[i] = proxy;
      pool.life[i] = Infinity; // a real piece lives until Z05 buries it / a cleanup / the cap
      this.realN++;
      this.realQueue.push({ kind: pool.kind, h: b.handle });
      ctx.physicsBudget.track(b, { owner: 'petrify', priority: 0, mesh: proxy, bury: { owner: 'petrify' }, onRemove: this.onRemove });
      // over the cap: the oldest real piece goes
      while (this.realQueue.length > PF.realMax) {
        const old = this.realQueue.shift()!;
        this.forget(old.h, false);
      }
    } catch (err) {
      reportError('[petrify] real shard failed', err);
    }
  }

  /** A real shard's body is going away (Z05 removal: it was buried) or we drop it (cap). */
  private forget(h: number, byBudget: boolean): void {
    for (const k of MATS) {
      const pool = this.pools[k];
      for (let i = 0; i < pool.n; i++) {
        if (pool.body[i] !== h) continue;
        pool.body[i] = NaN;
        pool.proxy[i] = null;
        this.realN = Math.max(0, this.realN - 1);
        if (!byBudget) {
          const b = this.ctx.physics.world.getRigidBody(h);
          if (b) {
            try {
              this.ctx.physicsBudget.untrack(b);
              this.ctx.physics.world.removeRigidBody(b);
            } catch {
              /* gone */
            }
          }
        }
        this.kill(pool, i);
        const q = this.realQueue.findIndex((e) => e.h === h);
        if (q >= 0) this.realQueue.splice(q, 1);
        return;
      }
    }
  }

  private kill(pool: Pool, i: number): void {
    const h = pool.body[i];
    if (h === h) {
      // a real piece dying of age (should not happen: life = ∞) → remove its body
      const b = this.ctx.physics.world.getRigidBody(h);
      if (b) {
        try {
          this.ctx.physicsBudget.untrack(b);
          this.ctx.physics.world.removeRigidBody(b);
        } catch {
          /* gone */
        }
      }
      this.realN = Math.max(0, this.realN - 1);
      const q = this.realQueue.findIndex((e) => e.h === h);
      if (q >= 0) this.realQueue.splice(q, 1);
    }
    const last = pool.n - 1;
    if (i !== last) pool.move(i, last);
    else {
      pool.body[i] = NaN;
      pool.proxy[i] = null;
    }
    pool.n = last;
    pool.mesh.instanceColor!.needsUpdate = true;
  }

  private countLive(): void {
    let n = 0;
    for (const k of MATS) n += this.pools[k].n;
    this.live = n;
  }

  /** Per frame (game dt): ballistic step, ground bounce, real-body poses, matrices. */
  update(dt: number): void {
    if (!this.live) {
      for (const k of MATS) this.pools[k].mesh.count = 0;
      return;
    }
    const world = this.ctx.physics.world;
    const g = 9.81;
    for (const k of MATS) {
      const pool = this.pools[k];
      const coin = k === 'gold';
      const drag = k === 'glass' ? 0.25 : k === 'ice' ? 0.15 : 0.08;
      for (let i = pool.n - 1; i >= 0; i--) {
        pool.age[i] += dt;
        const h = pool.body[i];
        if (h === h) {
          const b = world.getRigidBody(h);
          if (!b) {
            pool.body[i] = NaN;
            pool.proxy[i] = null;
            this.realN = Math.max(0, this.realN - 1);
            const q = this.realQueue.findIndex((e) => e.h === h);
            if (q >= 0) this.realQueue.splice(q, 1);
            this.kill(pool, i);
            continue;
          }
          const t = b.translation(_t);
          const r = b.rotation(_r);
          pool.px[i] = t.x;
          pool.py[i] = t.y;
          pool.pz[i] = t.z;
          pool.q[i * 4] = r.x;
          pool.q[i * 4 + 1] = r.y;
          pool.q[i * 4 + 2] = r.z;
          pool.q[i * 4 + 3] = r.w;
          const px = pool.proxy[i];
          if (px) {
            px.position.set(t.x, t.y, t.z);
            px.quaternion.set(r.x, r.y, r.z, r.w);
          }
          continue;
        }
        if (pool.age[i] >= pool.life[i]) {
          this.kill(pool, i);
          continue;
        }
        if (dt <= 0) continue;
        const gr = pool.ground[i];
        const onGround = pool.py[i] <= gr + 0.05 && Math.abs(pool.vy[i]) < 0.6;
        if (!onGround) {
          pool.vy[i] -= g * dt;
          const dk = 1 - drag * dt;
          pool.vx[i] *= dk;
          pool.vy[i] *= dk;
          pool.vz[i] *= dk;
          pool.px[i] += pool.vx[i] * dt;
          pool.py[i] += pool.vy[i] * dt;
          pool.pz[i] += pool.vz[i] * dt;
          const lift = pool.size[i] * (coin ? 0.1 : 0.4);
          if (pool.py[i] < gr + lift) {
            pool.py[i] = gr + lift;
            if (pool.vy[i] < 0) pool.vy[i] = -pool.vy[i] * (coin ? 0.45 : 0.25);
            pool.vx[i] *= 0.55;
            pool.vz[i] *= 0.55;
            const ws = coin ? 0.6 : 0.4;
            pool.w[i * 3] *= ws;
            pool.w[i * 3 + 1] *= ws;
            pool.w[i * 3 + 2] *= ws;
          }
          // spin
          const wx = pool.w[i * 3], wy = pool.w[i * 3 + 1], wz = pool.w[i * 3 + 2];
          const o = i * 4;
          const qx = pool.q[o], qy = pool.q[o + 1], qz = pool.q[o + 2], qw = pool.q[o + 3];
          const hd = 0.5 * dt;
          let nx = qx + hd * (wx * qw + wy * qz - wz * qy);
          let ny = qy + hd * (wy * qw + wz * qx - wx * qz);
          let nz = qz + hd * (wz * qw + wx * qy - wy * qx);
          let nw = qw - hd * (wx * qx + wy * qy + wz * qz);
          const l = Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw) || 1;
          nx /= l;
          ny /= l;
          nz /= l;
          nw /= l;
          pool.q[o] = nx;
          pool.q[o + 1] = ny;
          pool.q[o + 2] = nz;
          pool.q[o + 3] = nw;
        } else if (coin) {
          // a settled coin lies flat-ish: ease towards up
          pool.vx[i] = pool.vz[i] = 0;
        }
      }
      // matrices
      const m = pool.mesh;
      const arr = m.instanceMatrix.array as Float32Array;
      for (let i = 0; i < pool.n; i++) {
        const left = pool.life[i] - pool.age[i];
        const fade = left === Infinity ? 1 : Math.min(1, left / 1.2);
        const s = pool.size[i] * fade;
        _q.set(pool.q[i * 4], pool.q[i * 4 + 1], pool.q[i * 4 + 2], pool.q[i * 4 + 3]);
        _p.set(pool.px[i], pool.py[i], pool.pz[i]);
        _s.set(s, s, s);
        _m.compose(_p, _q, _s);
        _m.toArray(arr, i * 16);
      }
      m.count = pool.n;
      if (pool.n > 0) {
        setUpdateRange(m.instanceMatrix, pool.n * 16);
        m.instanceMatrix.needsUpdate = true;
      }
    }
    this.countLive();
  }

  shift(dx: number, dz: number): void {
    for (const k of MATS) {
      const pool = this.pools[k];
      for (let i = 0; i < pool.n; i++) {
        if (pool.body[i] === pool.body[i]) continue; // real bodies: core shifted them
        pool.px[i] -= dx;
        pool.pz[i] -= dz;
      }
    }
  }

  /** Everything gone (cleanup / dispose): real bodies removed. */
  clear(): void {
    for (const k of MATS) {
      const pool = this.pools[k];
      while (pool.n > 0) this.kill(pool, pool.n - 1);
      pool.mesh.count = 0;
    }
    this.realQueue.length = 0;
    this.realN = 0;
    this.live = 0;
  }

  get real(): number {
    return this.realN;
  }

  dispose(): void {
    this.clear();
    this.root.removeFromParent();
    for (const k of MATS) {
      this.pools[k].mesh.dispose();
      this.pools[k].geo.dispose();
    }
  }
}
