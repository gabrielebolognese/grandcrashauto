import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { G, groups } from '../../core/Physics';
import { len2, len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { PASSCFG } from './config';
import { passKit } from './kit';

/**
 * T5-N09 · rockfall + avalanche lumps: ANALYTIC boulders (no Rapier bodies while they move): gravity, bounce /
 * roll on `world.groundHeightNear` (the pass legs are carved into the terrain, so the road surfaces are in it) plus
 * the gallery roofs the owner reports (`roofAt`), restitution / friction per kind, spin from the rolling speed.
 * Every 0.1 s a moving rock hits what is in front of it (D01 `impact` apply, R04 traffic `blast` kick, a direct shove
 * on the player car) and the owner gets `onRoll` (parapets). Settled rocks stay as instances; those resting on a road
 * get a cuboid collider (≤ maxRockColliders, oldest recycled). Snow lumps melt after their life.
 * Positions ABSOLUTE (doubles): one InstancedMesh per kind written in LOCAL every frame (noOriginShift).
 */

const CAP = 160;
const GRAV = 9.81;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _hit = new THREE.Vector3();
const _lv = { x: 0, y: 0, z: 0 };
const _tt = { x: 0, y: 0, z: 0 };
const _tv = { x: 0, y: 0, z: 0 };
const _tq = { x: 0, y: 0, z: 0 };

export interface RockHooks {
  /** extra support height (gallery roofs) at ABSOLUTE x/z below y + 1, or −Infinity */
  roofAt(ax: number, az: number, y: number): number;
  /** a moving rock passed (ABSOLUTE): break parapets etc. */
  onRoll(ax: number, y: number, az: number, r: number, speed: number, vx: number, vz: number): void;
  /** a settled rock rests at (ABSOLUTE): on a road? */
  onRoad(ax: number, y: number, az: number): boolean;
}

export class Rocks {
  /** ABSOLUTE */
  private x = new Float64Array(CAP);
  private z = new Float64Array(CAP);
  private y = new Float32Array(CAP);
  private vx = new Float32Array(CAP);
  private vy = new Float32Array(CAP);
  private vz = new Float32Array(CAP);
  private r = new Float32Array(CAP);
  private ang = new Float32Array(CAP);
  private axx = new Float32Array(CAP);
  private axz = new Float32Array(CAP);
  private hitT = new Float32Array(CAP);
  private rest = new Float32Array(CAP);
  private life = new Float32Array(CAP);
  /** 0 free, 1 moving, 2 settled */
  private st = new Uint8Array(CAP);
  /** 0 rock, 1 snow */
  private kind = new Uint8Array(CAP);
  private col = new Float64Array(CAP).fill(-1);
  private colOrder: number[] = [];
  private mesh: THREE.InstancedMesh;
  private snowMesh: THREE.InstancedMesh;
  private dirty = true;
  readonly stats = { moving: 0, settled: 0, spawned: 0, colliders: 0 };

  constructor(private ctx: GameContext, private hooks: RockHooks) {
    const kit = passKit(ctx);
    this.mesh = new THREE.InstancedMesh(kit.rock, kit.mat, CAP);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = !!ctx.quality.current.shadows;
    this.mesh.receiveShadow = true;
    this.mesh.name = 'pass.rocks';
    this.mesh.userData.owner = 'pass';
    this.mesh.userData.noOriginShift = true;
    this.snowMesh = new THREE.InstancedMesh(kit.rock, kit.snow, CAP);
    this.snowMesh.count = 0;
    this.snowMesh.frustumCulled = false;
    this.snowMesh.name = 'pass.snowLumps';
    this.snowMesh.userData.owner = 'pass';
    this.snowMesh.userData.noOriginShift = true;
    ctx.engine.scene.add(this.mesh, this.snowMesh);
  }

  get alive(): number {
    return this.stats.moving + this.stats.settled;
  }

  /** Spawn one (ABSOLUTE). kind 1 = snow lump (melts). Returns false when the pool is full of moving rocks. */
  spawn(ax: number, y: number, az: number, vx: number, vy: number, vz: number, r: number, kind = 0): boolean {
    let k = -1;
    for (let i = 0; i < CAP; i++) if (this.st[i] === 0) {
      k = i;
      break;
    }
    if (k < 0) {
      // recycle the oldest settled one
      for (let i = 0; i < CAP; i++) if (this.st[i] === 2) {
        this.free(i);
        k = i;
        break;
      }
    }
    if (k < 0 || this.stats.moving >= PASSCFG.maxRocks) return false;
    this.x[k] = ax;
    this.z[k] = az;
    this.y[k] = y;
    this.vx[k] = vx;
    this.vy[k] = vy;
    this.vz[k] = vz;
    this.r[k] = r;
    this.ang[k] = Math.random() * 6;
    this.axx[k] = 1;
    this.axz[k] = 0;
    this.hitT[k] = Math.random() * PASSCFG.rockHitEvery;
    this.rest[k] = 0;
    this.life[k] = kind === 1 ? 14 + Math.random() * 6 : 1e9;
    this.kind[k] = kind;
    this.st[k] = 1;
    this.stats.moving++;
    this.stats.spawned++;
    this.dirty = true;
    return true;
  }

  private free(i: number): void {
    if (this.st[i] === 1) this.stats.moving--;
    else if (this.st[i] === 2) this.stats.settled--;
    this.st[i] = 0;
    const h = this.col[i];
    if (h !== -1) {
      const c = this.ctx.physics.world.getCollider(h);
      if (c) this.ctx.physics.world.removeCollider(c, false);
      this.col[i] = -1;
      const o = this.colOrder.indexOf(i);
      if (o >= 0) this.colOrder.splice(o, 1);
      this.stats.colliders = this.colOrder.length;
    }
    this.dirty = true;
  }

  clear(): void {
    for (let i = 0; i < CAP; i++) if (this.st[i]) this.free(i);
  }

  /** Per frame (game dt). */
  update(dt: number): void {
    const ctx = this.ctx;
    if (!this.stats.moving && !this.dirty) return;
    const o = ctx.origin.offset;
    const W = ctx.world;
    const step = Math.min(dt, 1 / 30);
    const ch = ctx.game.mode === 'car' ? ctx.vehicle?.chassis : null;
    let cx = 0, cy = 0, cz = 0;
    if (ch) {
      const t = ch.translation(_tt as never) as unknown as { x: number; y: number; z: number };
      cx = t.x + o.x;
      cy = t.y;
      cz = t.z + o.z;
    }
    for (let i = 0; i < CAP; i++) {
      const s = this.st[i];
      if (s === 0) continue;
      if (this.kind[i] === 1) {
        this.life[i] -= dt;
        if (this.life[i] <= 0) {
          this.free(i);
          continue;
        }
      }
      if (s !== 1) continue;
      const r = this.r[i];
      this.vy[i] -= GRAV * step;
      // air drag (snow lumps float in their powder)
      const drag = this.kind[i] === 1 ? 0.25 : 0.02;
      this.vx[i] *= 1 - drag * step;
      this.vz[i] *= 1 - drag * step;
      this.x[i] += this.vx[i] * step;
      this.y[i] += this.vy[i] * step;
      this.z[i] += this.vz[i] * step;
      const lx = this.x[i] - o.x, lz = this.z[i] - o.z;
      let gy = W.groundHeightNear ? W.groundHeightNear(lx, this.y[i], lz) : W.groundHeightAt(lx, lz);
      const roof = this.hooks.roofAt(this.x[i], this.z[i], this.y[i]);
      if (roof > gy) gy = roof;
      const sp = len3(this.vx[i], this.vy[i], this.vz[i]);
      if (this.y[i] - r < gy) {
        // contact: ground normal by finite differences
        const e = 1.5;
        const hx = (W.groundHeightNear ? W.groundHeightNear(lx + e, this.y[i], lz) : W.groundHeightAt(lx + e, lz)) - gy;
        const hz = (W.groundHeightNear ? W.groundHeightNear(lx, this.y[i], lz + e) : W.groundHeightAt(lx, lz + e)) - gy;
        let nx = -hx / e, ny = 1, nz = -hz / e;
        const nl = len3(nx, ny, nz) || 1;
        nx /= nl;
        ny /= nl;
        nz /= nl;
        this.y[i] = gy + r;
        const vn = this.vx[i] * nx + this.vy[i] * ny + this.vz[i] * nz;
        if (vn < 0) {
          const rest = this.kind[i] === 1 ? 0.05 : 0.38;
          const fr = this.kind[i] === 1 ? 0.55 : 0.82;
          // tangential part slowed by friction, normal part bounced
          const tx = this.vx[i] - vn * nx, ty = this.vy[i] - vn * ny, tz = this.vz[i] - vn * nz;
          this.vx[i] = tx * fr - vn * nx * rest;
          this.vy[i] = ty * fr - vn * ny * rest;
          this.vz[i] = tz * fr - vn * nz * rest;
          // gravity along the slope keeps it rolling
          this.vx[i] += nx * GRAV * step * 1.4;
          this.vz[i] += nz * GRAV * step * 1.4;
          if (-vn > 6 && this.kind[i] === 0 && Math.random() < 0.3) {
            ctx.fx.dust(this.toLocal(i, _hit), Math.min(1.5, r * 0.6));
          }
        }
        // rolling spin about the axis ⟂ to the horizontal velocity
        const hv = len2(this.vx[i], this.vz[i]);
        if (hv > 0.2) {
          this.axx[i] = this.vz[i] / hv;
          this.axz[i] = -this.vx[i] / hv;
          this.ang[i] += (hv / r) * step;
        }
        if (sp < 1.4) {
          this.rest[i] += step;
          if (this.rest[i] > 0.8) this.settle(i);
        } else this.rest[i] = 0;
      } else this.ang[i] += 0.8 * step;
      // impacts in front of it
      this.hitT[i] -= step;
      if (this.hitT[i] <= 0 && sp > 3) {
        this.hitT[i] = PASSCFG.rockHitEvery;
        this.hooks.onRoll(this.x[i], this.y[i], this.z[i], r, sp, this.vx[i], this.vz[i]);
        const mass = 2600 * 4.2 * r * r * r * (this.kind[i] === 1 ? 0.3 : 1);
        _hit.set(this.x[i] - o.x + this.vx[i] * 0.15, this.y[i], this.z[i] - o.z + this.vz[i] * 0.15);
        _v.set(this.vx[i], this.vy[i], this.vz[i]);
        try {
          ctx.damage?.apply({ position: _hit, radius: r + 1.4, impulse: Math.min(60, (mass * sp) / 9000), kind: 'impact', source: 'pass.rock', velocity: _v, falloff: 'smooth' });
          if (sp > 7) ctx.features.traffic?.blast(_hit, r + 3, Math.min(1, sp / 25));
        } catch {
          /* never break the fall */
        }
        // the player's car: a direct shove (rocks are not bodies)
        if (ch) {
          const dx = cx - this.x[i], dy = cy - this.y[i], dz = cz - this.z[i];
          const d = len3(dx, dy, dz);
          if (d < r + 2.6) {
            const m = ch.mass();
            const k = Math.min(1, mass / (mass + m)) * 0.9;
            const lv = ch.linvel(_tv as never) as unknown as { x: number; y: number; z: number };
            _lv.x = (this.vx[i] - lv.x) * k * m + (dx / (d || 1)) * m * 2;
            _lv.y = Math.max(2, sp * 0.25) * m * k;
            _lv.z = (this.vz[i] - lv.z) * k * m + (dz / (d || 1)) * m * 2;
            ch.applyImpulse(_lv, true);
            _tq.x = (Math.random() - 0.5) * m * 3;
            _tq.y = (Math.random() - 0.5) * m * 2;
            _tq.z = (Math.random() - 0.5) * m * 3;
            ch.applyTorqueImpulse(_tq, true);
            // the rock loses most of its speed in the hit
            this.vx[i] *= 0.45;
            this.vz[i] *= 0.45;
            ctx.events.emit('impact', { position: this.toLocal(i, _p), normal: _ax.set(dx, 0, dz).normalize(), strength: Math.min(1, sp / 20), force: mass * sp, material: 'rock', other: null, speed: sp });
          }
        }
      }
    }
    this.write();
  }

  private toLocal(i: number, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(this.x[i] - o.x, this.y[i] - this.r[i] * 0.6, this.z[i] - o.z);
  }

  private settle(i: number): void {
    this.st[i] = 2;
    this.stats.moving--;
    this.stats.settled++;
    this.vx[i] = this.vy[i] = this.vz[i] = 0;
    if (this.kind[i] === 1) return;
    if (!this.hooks.onRoad(this.x[i], this.y[i], this.z[i])) return;
    // a boulder on the road: a cuboid collider (cars hit it), oldest recycled
    if (this.colOrder.length >= PASSCFG.maxRockColliders) {
      const j = this.colOrder.shift()!;
      const c = this.ctx.physics.world.getCollider(this.col[j]);
      if (c) this.ctx.physics.world.removeCollider(c, false);
      this.col[j] = -1;
    }
    const o = this.ctx.origin.offset;
    const r = this.r[i];
    const c = this.ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(r * 0.85, r * 0.7, r * 0.85).setTranslation(this.x[i] - o.x, this.y[i] - r * 0.15, this.z[i] - o.z).setCollisionGroups(groups(G.WORLD)),
    );
    this.ctx.physics.tag(c, { kind: 'staticProp', material: 'rock', data: { pass: 'rock' } });
    this.col[i] = c.handle;
    this.colOrder.push(i);
    this.stats.colliders = this.colOrder.length;
  }

  /** Parentless colliders shift with the world; our ABSOLUTE doubles need nothing. */
  private write(): void {
    const o = this.ctx.origin.offset;
    let n = 0, ns = 0;
    for (let i = 0; i < CAP; i++) {
      if (!this.st[i]) continue;
      _ax.set(this.axx[i], 0, this.axz[i]);
      _q.setFromAxisAngle(_ax, this.ang[i]);
      _p.set(this.x[i] - o.x, this.y[i], this.z[i] - o.z);
      const r = this.r[i];
      _s.set(r, r, r);
      _m.compose(_p, _q, _s);
      if (this.kind[i] === 1) this.snowMesh.setMatrixAt(ns++, _m);
      else this.mesh.setMatrixAt(n++, _m);
    }
    this.mesh.count = n;
    this.snowMesh.count = ns;
    if (n) this.mesh.instanceMatrix.needsUpdate = true;
    if (ns) this.snowMesh.instanceMatrix.needsUpdate = true;
    this.dirty = false;
  }

  /** Called by the owner when the world shifted (colliders move with core; nothing else is LOCAL here). */
  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.snowMesh.removeFromParent();
    this.mesh.dispose();
    this.snowMesh.dispose();
  }
}
