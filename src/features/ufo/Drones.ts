import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import type { DestructibleHandle } from '../damage/types';
import { UFO } from './config';

/**
 * Y04 slice C · mothership defence: 6 attack saucers (Ø 12 m, one InstancedMesh with the hull material) leave the rim
 * when half the pods are gone, chase you and ram (an F01 medium blast where they hit). Each is a D01 target (shoot them
 * down: small blast + burning debris) with a kinematic ball collider so bullets and planes hit them. ABSOLUTE x / z.
 */

const N = 6;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

export class Drones {
  readonly mesh: THREE.InstancedMesh;
  private readonly ax = new Float64Array(N);
  private readonly az = new Float64Array(N);
  private readonly y = new Float32Array(N);
  private readonly vx = new Float32Array(N);
  private readonly vy = new Float32Array(N);
  private readonly vz = new Float32Array(N);
  private readonly age = new Float32Array(N);
  private readonly spin = new Float32Array(N);
  private readonly alive = new Uint8Array(N);
  private readonly bodies: (RAPIER_T.RigidBody | null)[] = new Array(N).fill(null);
  private readonly dmg: (DestructibleHandle | null)[] = new Array(N).fill(null);
  released = false;
  count = 0;
  downed = 0;

  constructor(private readonly ctx: GameContext, geo: THREE.BufferGeometry, mat: THREE.Material, private readonly owner: unknown) {
    this.mesh = new THREE.InstancedMesh(geo, mat, N);
    this.mesh.count = N;
    this.mesh.frustumCulled = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'ufo';
    _m.makeScale(0, 0, 0);
    for (let i = 0; i < N; i++) this.mesh.setMatrixAt(i, _m);
    this.mesh.visible = false;
  }

  /** Launch from LOCAL rim points (x, y, z triples). */
  release(points: Float32Array): void {
    if (this.released) return;
    this.released = true;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const n = Math.min(N, Math.max(0, Math.round(UFO.drones.count)));
    const world = ctx.physics.world;
    for (let i = 0; i < n; i++) {
      const x = points[i * 3], y = points[i * 3 + 1], z = points[i * 3 + 2];
      this.ax[i] = x + o.x;
      this.az[i] = z + o.z;
      this.y[i] = y - 8;
      const a = Math.random() * Math.PI * 2;
      this.vx[i] = Math.cos(a) * 12;
      this.vy[i] = -14;
      this.vz[i] = Math.sin(a) * 12;
      this.age[i] = 0;
      this.spin[i] = Math.random() * 6;
      this.alive[i] = 1;
      const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(x, y - 8, z));
      const col = world.createCollider(RAPIER.ColliderDesc.ball(5).setCollisionGroups(groups(G.WORLD)), body);
      ctx.physics.tag(col, { kind: 'building', material: 'metal', id: i, data: { ufoDrone: i } });
      this.bodies[i] = body;
      _p.set(x, y - 8, z);
      const D = ctx.damage;
      if (D) {
        const idx = i;
        this.dmg[i] = D.register({
          kind: 'misc', material: 'metal', center: _p, radius: 7, hp: UFO.drones.hp, owner: this.owner,
          colliders: [col.handle],
          onHit: () => {},
          onDestroyed: () => this.explode(idx, false),
        });
      }
    }
    this.count = n;
    this.mesh.visible = n > 0;
    ctx.events.emit('toast', { text: '🛸 The mothership launched attack saucers!', ms: 2400 });
  }

  get live(): number {
    let n = 0;
    for (let i = 0; i < N; i++) if (this.alive[i]) n++;
    return n;
  }

  update(dt: number): void {
    while (this.deadH.length) this.deadH.pop()!.unregister();
    if (!this.released) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const tgt = ctx.control.handoff(_h).position;
    const sp = UFO.drones.speed;
    for (let i = 0; i < N; i++) {
      if (!this.alive[i]) continue;
      this.age[i] += dt;
      const lx = this.ax[i] - o.x, lz = this.az[i] - o.z;
      const dx = tgt.x - lx, dy = tgt.y + 1.5 - this.y[i], dz = tgt.z - lz;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      if (d < 7 || this.age[i] > 75) {
        this.explode(i, d < 7);
        continue;
      }
      // weave in, faster when close; climb over the ground
      const w = Math.sin(this.age[i] * 1.7 + i * 1.3) * Math.min(1, d / 120) * 0.5;
      const ux = dx / d - (dz / d) * w, uz = dz / d + (dx / d) * w;
      const k = Math.min(1, 1.6 * dt);
      const s = this.age[i] < 2 ? sp * 0.5 : sp;
      this.vx[i] += (ux * s - this.vx[i]) * k;
      this.vy[i] += ((dy / d) * s - this.vy[i]) * k;
      this.vz[i] += (uz * s - this.vz[i]) * k;
      this.ax[i] += this.vx[i] * dt;
      this.az[i] += this.vz[i] * dt;
      this.y[i] += this.vy[i] * dt;
      const gy = ctx.world.groundHeightAt(this.ax[i] - o.x, this.az[i] - o.z);
      if (this.y[i] < gy + 2.5 && d > 20) {
        this.y[i] = gy + 2.5;
        this.vy[i] = Math.max(0, this.vy[i]);
      }
      this.spin[i] += dt * 5;
      _p.set(this.ax[i] - o.x, this.y[i], this.az[i] - o.z);
      _e.set(Math.max(-0.5, Math.min(0.5, -this.vy[i] * 0.01)), this.spin[i], Math.sin(this.age[i] * 2 + i) * 0.25);
      _q.setFromEuler(_e);
      _s.set(1, 1, 1);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(i, _m);
      this.dmg[i]?.setPose(_p);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  fixedUpdate(): void {
    if (!this.released) return;
    const o = this.ctx.origin.offset;
    for (let i = 0; i < N; i++) {
      const b = this.bodies[i];
      if (!b || !this.alive[i]) continue;
      _t.x = this.ax[i] - o.x;
      _t.y = this.y[i];
      _t.z = this.az[i] - o.z;
      b.setNextKinematicTranslation(_t);
    }
  }

  private explode(i: number, rammed: boolean): void {
    if (!this.alive[i]) return;
    this.alive[i] = 0;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    _p.set(this.ax[i] - o.x, this.y[i], this.az[i] - o.z);
    _m.makeScale(0, 0, 0);
    this.mesh.setMatrixAt(i, _m);
    this.mesh.instanceMatrix.needsUpdate = true;
    this.drop(i);
    if (!rammed) this.downed++;
    _s.set(this.vx[i], this.vy[i], this.vz[i]);
    ctx.fx.blast?.({ position: _p, velocity: _s, tier: rammed ? 'medium' : 'small', radius: rammed ? 14 : 8, source: 'ufo.drone', sourceRef: this.owner });
    ctx.damage?.debris.burst(_p, { count: 6, size: 1.2, look: 'metal', hot: 1, velocity: _s });
    if (!this.live) this.mesh.visible = false;
  }

  /** D01 handles die inside D01's own callbacks: unregistered on the next update. */
  private readonly deadH: DestructibleHandle[] = [];

  private drop(i: number): void {
    const b = this.bodies[i];
    if (b) this.ctx.physics.removeBody(b);
    this.bodies[i] = null;
    const h = this.dmg[i];
    this.dmg[i] = null;
    if (h) this.deadH.push(h);
  }

  /** Every saucer blows up (the mothership died). */
  detonateAll(): void {
    for (let i = 0; i < N; i++) if (this.alive[i]) this.explode(i, false);
  }

  dispose(): void {
    for (let i = 0; i < N; i++) {
      this.alive[i] = 0;
      this.drop(i);
    }
    while (this.deadH.length) this.deadH.pop()!.unregister();
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}
