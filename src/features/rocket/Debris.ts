import * as THREE from 'three';
import type { GameContext, TrailHandle } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';

/**
 * S12 · Burning debris rain (ONE InstancedMesh shared by every site, CAP pieces): CPU ballistic chunks thrown out of a
 * rocket blast, tumbling, a few with fire trails (pooled anchors + fx.attachTrail), landing as small fuel fires with a
 * D01 'fire' tick (things they hit burn). LOCAL positions, shifted on originShift. No allocation after init.
 */

const CAP = 60;
const TRAILS = 10;
const G = 9.81;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const HIDE = new THREE.Matrix4().makeScale(0, 0, 0);

export class DebrisRain {
  readonly mesh: THREE.InstancedMesh;
  private readonly alive = new Uint8Array(CAP);
  private readonly px = new Float64Array(CAP);
  private readonly py = new Float64Array(CAP);
  private readonly pz = new Float64Array(CAP);
  private readonly vx = new Float32Array(CAP);
  private readonly vy = new Float32Array(CAP);
  private readonly vz = new Float32Array(CAP);
  private readonly rx = new Float32Array(CAP);
  private readonly ry = new Float32Array(CAP);
  private readonly wx = new Float32Array(CAP);
  private readonly wy = new Float32Array(CAP);
  private readonly size = new Float32Array(CAP);
  private readonly age = new Float32Array(CAP);
  /** Trail slot of the piece (−1 none). */
  private readonly trail = new Int8Array(CAP).fill(-1);
  private readonly anchors: THREE.Object3D[] = [];
  private readonly handles: (TrailHandle | null)[] = [];
  private live = 0;
  private dirty = false;
  private readonly dmg = { position: new THREE.Vector3(), radius: 9, impulse: 3, kind: 'fire' as const, source: 'rocket.debris' };

  constructor(private ctx: GameContext, geometry: THREE.BufferGeometry, material: THREE.Material) {
    this.mesh = new THREE.InstancedMesh(geometry, material, CAP);
    this.mesh.name = 'rocket-debris';
    this.mesh.userData.owner = 'rocket';
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    for (let i = 0; i < CAP; i++) this.mesh.setMatrixAt(i, HIDE);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let k = 0; k < TRAILS; k++) {
      const o = new THREE.Object3D();
      o.name = 'rocket-debris-anchor';
      o.userData.owner = 'rocket';
      this.anchors.push(o);
      this.handles.push(null);
    }
  }

  get count(): number {
    return this.live;
  }

  /**
   * Throw `n` pieces from LOCAL c: speeds up to `speed` m/s (≈ v²/g range: 120 m/s ≈ 1.5 km), inheriting `vel`,
   * sizes 1.2–4 m (× scale).
   */
  burst(c: THREE.Vector3, n: number, speed: number, vel: THREE.Vector3 | null, scale = 1): void {
    const root = this.ctx.engine.scene;
    for (let k = 0; k < n; k++) {
      let i = -1;
      for (let j = 0; j < CAP; j++)
        if (!this.alive[j]) {
          i = j;
          break;
        }
      if (i < 0) return;
      this.alive[i] = 1;
      this.live++;
      // random direction, biased upward
      const th = Math.random() * Math.PI * 2;
      const el = 0.25 + Math.random() * 1.05;
      const sp = speed * (0.3 + 0.7 * Math.sqrt(Math.random()));
      this.px[i] = c.x + (Math.random() - 0.5) * 20;
      this.py[i] = c.y + (Math.random() - 0.5) * 20;
      this.pz[i] = c.z + (Math.random() - 0.5) * 20;
      this.vx[i] = Math.cos(th) * Math.cos(el) * sp + (vel ? vel.x * 0.6 : 0);
      this.vy[i] = Math.sin(el) * sp + (vel ? vel.y * 0.6 : 0);
      this.vz[i] = Math.sin(th) * Math.cos(el) * sp + (vel ? vel.z * 0.6 : 0);
      this.rx[i] = Math.random() * 6;
      this.ry[i] = Math.random() * 6;
      this.wx[i] = (Math.random() - 0.5) * 8;
      this.wy[i] = (Math.random() - 0.5) * 8;
      this.size[i] = (1.2 + Math.random() * 2.8) * scale;
      this.age[i] = 0;
      this.trail[i] = -1;
      // a fire trail on every few pieces while a slot is free
      if (k % 3 === 0) {
        for (let t = 0; t < TRAILS; t++) {
          if (this.handles[t]) continue;
          const a = this.anchors[t];
          a.position.set(this.px[i], this.py[i], this.pz[i]);
          if (!a.parent) root.add(a);
          try {
            this.handles[t] = this.ctx.fx.attachTrail?.(a, _v.set(0, 0, 0), { fire: 1.2, smoke: 1.4, size: this.size[i] * 1.4, cap: 60 }) ?? null;
          } catch (err) {
            reportError('[rocket] debris trail failed', err);
          }
          if (this.handles[t]) this.trail[i] = t;
          break;
        }
      }
    }
    this.dirty = true;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < CAP; i++) {
      if (!this.alive[i]) continue;
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
  }

  private kill(i: number): void {
    this.alive[i] = 0;
    this.live--;
    this.mesh.setMatrixAt(i, HIDE);
    const t = this.trail[i];
    if (t >= 0) {
      this.handles[t]?.stop();
      this.handles[t] = null;
      this.anchors[t].removeFromParent();
      this.trail[i] = -1;
    }
  }

  update(dt: number): void {
    if (!this.live && !this.dirty) return;
    const ctx = this.ctx;
    for (let i = 0; i < CAP; i++) {
      if (!this.alive[i]) continue;
      this.age[i] += dt;
      const k = Math.exp(-0.02 * dt);
      this.vx[i] *= k;
      this.vz[i] *= k;
      this.vy[i] = this.vy[i] * k - G * dt;
      this.px[i] += this.vx[i] * dt;
      this.py[i] += this.vy[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      this.rx[i] += this.wx[i] * dt;
      this.ry[i] += this.wy[i] * dt;
      const t = this.trail[i];
      if (t >= 0) this.anchors[t].position.set(this.px[i], this.py[i], this.pz[i]);
      let gy = -1e9;
      try {
        gy = ctx.world.groundHeightAt(this.px[i], this.pz[i]);
      } catch {
        /* no ground */
      }
      if (this.py[i] <= gy + 0.3 || this.age[i] > 40) {
        if (this.py[i] <= gy + 0.3) this.land(i, gy);
        this.kill(i);
        continue;
      }
      _e.set(this.rx[i], this.ry[i], 0);
      _q.setFromEuler(_e);
      const s = this.size[i];
      _m.compose(_p.set(this.px[i], this.py[i], this.pz[i]), _q, _s.set(s, s, s));
      this.mesh.setMatrixAt(i, _m);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    this.dirty = false;
  }

  private land(i: number, gy: number): void {
    const ctx = this.ctx;
    const p = this.dmg.position.set(this.px[i], gy + 0.4, this.pz[i]);
    try {
      ctx.fx.fuelFire?.({ position: p, size: 2 + this.size[i], duration: 12 + Math.random() * 10, onWater: false });
      ctx.fx.dust(p, 1.2, 0x8a7a66);
      if (this.size[i] > 2.6) ctx.fx.sparks(p, _v.set(0, 1, 0), 1);
      ctx.damage?.apply(this.dmg);
    } catch (err) {
      reportError('[rocket] debris landing failed', err);
    }
  }

  clear(): void {
    for (let i = 0; i < CAP; i++) if (this.alive[i]) this.kill(i);
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}
