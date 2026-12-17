import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { InstancedPool } from '../../core/InstancedPool';
import { DF } from './config';

/**
 * T4-N09 · ice chunks: ONE InstancedPool (`deepfreeze.chunks`), physics-free ballistic SoA (LOCAL positions, shifted
 * on originShift) with one ground bounce then a slide, a spin, and a shrink at the end of life. `burst()` throws
 * 30–80 of them out of a frozen body; `heap()` places static ones (crust round a hull, a cracked wave's rubble).
 */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const rr = (a: number, b: number): number => a + Math.random() * (b - a);

export class Chunks {
  readonly pool: InstancedPool;
  private cap: number;
  private slot: Int32Array;
  private px: Float32Array;
  private py: Float32Array;
  private pz: Float32Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private vz: Float32Array;
  private rx: Float32Array;
  private ry: Float32Array;
  private rz: Float32Array;
  private wx: Float32Array;
  private wy: Float32Array;
  private sz: Float32Array;
  private gy: Float32Array;
  private life: Float32Array;
  private still: Uint8Array;
  private n = 0;

  constructor(ctx: GameContext, geometry: THREE.BufferGeometry, material: THREE.Material) {
    const mob = ctx.quality.isMobile;
    this.cap = Math.max(32, Math.round(mob ? DF.chunksPhone : DF.chunks));
    this.pool = new InstancedPool({ owner: 'deepfreeze', name: 'deepfreeze.chunks', geometry, material, capacity: this.cap, colors: true, castShadow: !mob, maxDistance: 900, ctx });
    const c = this.cap;
    this.slot = new Int32Array(c);
    this.px = new Float32Array(c);
    this.py = new Float32Array(c);
    this.pz = new Float32Array(c);
    this.vx = new Float32Array(c);
    this.vy = new Float32Array(c);
    this.vz = new Float32Array(c);
    this.rx = new Float32Array(c);
    this.ry = new Float32Array(c);
    this.rz = new Float32Array(c);
    this.wx = new Float32Array(c);
    this.wy = new Float32Array(c);
    this.sz = new Float32Array(c);
    this.gy = new Float32Array(c);
    this.life = new Float32Array(c);
    this.still = new Uint8Array(c);
  }

  get live(): number {
    return this.n;
  }

  private add(x: number, y: number, z: number, vx: number, vy: number, vz: number, size: number, groundY: number, life: number, still: boolean): void {
    if (this.n >= this.cap) {
      // full: recycle the oldest-looking (shortest life left)
      let k = 0;
      let best = Infinity;
      for (let i = 0; i < this.n; i++) if (this.life[i] < best) {
        best = this.life[i];
        k = i;
      }
      this.kill(k);
    }
    const i = this.n;
    _c.setRGB(0.82 + Math.random() * 0.18, 0.92 + Math.random() * 0.08, 1);
    _m.makeScale(size, size, size);
    _m.setPosition(x, y, z);
    const s = this.pool.add(_m, _c);
    if (s < 0) return;
    this.n++;
    this.slot[i] = s;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.rx[i] = rr(0, 6.28);
    this.ry[i] = rr(0, 6.28);
    this.rz[i] = rr(0, 6.28);
    this.wx[i] = still ? 0 : rr(-9, 9);
    this.wy[i] = still ? 0 : rr(-9, 9);
    this.sz[i] = size;
    this.gy[i] = groundY;
    this.life[i] = life;
    this.still[i] = still ? 1 : 0;
    if (still) this.write(i, 1);
  }

  private kill(i: number): void {
    this.pool.remove(this.slot[i]);
    const j = --this.n;
    if (i !== j) {
      this.slot[i] = this.slot[j];
      this.px[i] = this.px[j];
      this.py[i] = this.py[j];
      this.pz[i] = this.pz[j];
      this.vx[i] = this.vx[j];
      this.vy[i] = this.vy[j];
      this.vz[i] = this.vz[j];
      this.rx[i] = this.rx[j];
      this.ry[i] = this.ry[j];
      this.rz[i] = this.rz[j];
      this.wx[i] = this.wx[j];
      this.wy[i] = this.wy[j];
      this.sz[i] = this.sz[j];
      this.gy[i] = this.gy[j];
      this.life[i] = this.life[j];
      this.still[i] = this.still[j];
    }
  }

  /** Throw `count` chunks out of a box (LOCAL centre, half size), inheriting `vel` (m/s), on ground y. */
  burst(cx: number, cy: number, cz: number, half: number, count: number, vx: number, vy: number, vz: number, groundY: number, sizeK = 1): void {
    const n = Math.max(1, Math.min(count, Math.round(this.cap * 0.35)));
    const [l0, l1] = DF.chunkLife;
    for (let k = 0; k < n; k++) {
      const ux = rr(-1, 1), uy = rr(-0.2, 1), uz = rr(-1, 1);
      const sp = rr(3, 11);
      const size = rr(0.25, 0.9) * sizeK * (k < 4 ? 1.8 : 1);
      this.add(cx + ux * half, cy + uy * half * 0.6, cz + uz * half, vx * rr(0.35, 0.8) + ux * sp, vy * 0.4 + Math.abs(uy) * sp + 2, vz * rr(0.35, 0.8) + uz * sp, size, groundY, rr(l0, l1), false);
    }
  }

  /** One drop of melt water / ice falling straight down (thaw drips). */
  drop(x: number, y: number, z: number, size: number, groundY: number): void {
    if (this.n >= this.cap - 8) return;
    this.add(x, y, z, 0, -0.5, 0, size, groundY, 0.9, false);
  }

  /** Static chunks (a heap): they stay until `clear()`, sized `size` ± 40 %. */
  heap(x: number, y: number, z: number, size: number): void {
    this.add(x, y, z, 0, 0, 0, size * rr(0.6, 1.4), y, 1e9, true);
  }

  private write(i: number, k: number): void {
    _e.set(this.rx[i], this.ry[i], this.rz[i]);
    _q.setFromEuler(_e);
    const s = this.sz[i] * k;
    _s.set(s, s, s);
    _p.set(this.px[i], this.py[i], this.pz[i]);
    _m.compose(_p, _q, _s);
    this.pool.set(this.slot[i], _m);
  }

  update(dt: number): void {
    if (!this.n || dt <= 0) return;
    for (let i = this.n - 1; i >= 0; i--) {
      if (this.still[i]) continue;
      this.life[i] -= dt;
      if (this.life[i] <= 0) {
        this.kill(i);
        continue;
      }
      let vy = this.vy[i] - 9.81 * dt;
      let x = this.px[i] + this.vx[i] * dt;
      let y = this.py[i] + vy * dt;
      let z = this.pz[i] + this.vz[i] * dt;
      const g = this.gy[i] + this.sz[i] * 0.35;
      if (y < g) {
        y = g;
        if (vy < -2.5) {
          vy = -vy * 0.28;
          this.vx[i] *= 0.6;
          this.vz[i] *= 0.6;
          this.wx[i] *= 0.5;
          this.wy[i] *= 0.5;
        } else {
          // sliding on the ice
          vy = 0;
          const f = Math.max(0, 1 - dt * 1.6);
          this.vx[i] *= f;
          this.vz[i] *= f;
          this.wx[i] *= f;
          this.wy[i] *= f;
        }
      }
      this.vy[i] = vy;
      this.px[i] = x;
      this.py[i] = y;
      this.pz[i] = z;
      this.rx[i] += this.wx[i] * dt;
      this.ry[i] += this.wy[i] * dt;
      const l = this.life[i];
      this.write(i, l < 0.8 ? l / 0.8 : 1);
    }
  }

  /** Static heaps go too? `all` = every chunk. */
  clear(all = true): void {
    for (let i = this.n - 1; i >= 0; i--) if (all || !this.still[i]) this.kill(i);
  }

  /** Remove the static chunks within r of a LOCAL point (a thawed heap). */
  clearNear(x: number, z: number, r: number): void {
    const r2 = r * r;
    for (let i = this.n - 1; i >= 0; i--) {
      if (!this.still[i]) continue;
      const dx = this.px[i] - x, dz = this.pz[i] - z;
      if (dx * dx + dz * dz < r2) {
        // the heap tumbles off as a little burst
        this.still[i] = 0;
        this.life[i] = rr(1, 2.5);
        this.vy[i] = rr(1, 4);
        this.wx[i] = rr(-5, 5);
      }
    }
  }

  onOriginShift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
  }

  dispose(): void {
    this.pool.object.removeFromParent();
    this.pool.dispose();
    this.n = 0;
  }
}
