import * as THREE from 'three';
import { InstancedPool } from '../../core/InstancedPool';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();

/**
 * T8-N10 · the shattered shell: ONE InstancedPool of hex glass plates (600, phones 200), seeded from points on the
 * shell, tumbling ballistic (gravity + drag), the shared glass material tinted per instance (a few white sparkles); on
 * the ground they lie and shrink away after `life` s. No physics bodies. Sim data LOCAL (shifted on originShift).
 */
export class Shards {
  readonly pool: InstancedPool;
  private readonly geo: THREE.BufferGeometry;
  private readonly cap: number;
  private readonly slot: Int32Array;
  private readonly px: Float32Array;
  private readonly py: Float32Array;
  private readonly pz: Float32Array;
  private readonly vx: Float32Array;
  private readonly vy: Float32Array;
  private readonly vz: Float32Array;
  private readonly rx: Float32Array;
  private readonly ry: Float32Array;
  private readonly wx: Float32Array;
  private readonly wy: Float32Array;
  private readonly size: Float32Array;
  private readonly age: Float32Array;
  private readonly landed: Uint8Array;
  private head = 0;
  live = 0;
  private floorT = 0;

  constructor(private ctx: GameContext, phone: boolean, cap: number) {
    this.cap = cap;
    const geo = (this.geo = new THREE.CylinderGeometry(1, 1, 0.06, 6, 1));
    this.pool = new InstancedPool({ owner: 'heroBulwark', geometry: geo, material: libMaterial('glass'), capacity: cap, colors: true, maxDistance: phone ? 1500 : 3000, ctx, name: 'heroBulwark.shards' });
    this.slot = new Int32Array(cap).fill(-1);
    this.px = new Float32Array(cap);
    this.py = new Float32Array(cap);
    this.pz = new Float32Array(cap);
    this.vx = new Float32Array(cap);
    this.vy = new Float32Array(cap);
    this.vz = new Float32Array(cap);
    this.rx = new Float32Array(cap);
    this.ry = new Float32Array(cap);
    this.wx = new Float32Array(cap);
    this.wy = new Float32Array(cap);
    this.size = new Float32Array(cap);
    this.age = new Float32Array(cap);
    this.landed = new Uint8Array(cap);
  }

  /**
   * Shatter a shell: `n` plates at random points of the hemisphere (or sphere) of radius R round c, flung outward at
   * `out` m/s (+ a little up), tinted with the ki colour.
   */
  burst(c: THREE.Vector3, R: number, hemi: boolean, n: number, out: number, ki: readonly number[]): void {
    const cnt = Math.min(n, this.cap);
    const plate = Math.max(1.2, Math.min(9, R * 0.022));
    for (let k = 0; k < cnt; k++) {
      const i = this.head;
      this.head = (this.head + 1) % this.cap;
      if (this.slot[i] >= 0) this.pool.remove(this.slot[i]);
      // a uniform direction (upper half for a hemisphere)
      const u = Math.random() * 2 - 1;
      const y = hemi ? Math.abs(u) : u;
      const a = Math.random() * Math.PI * 2;
      const rr = Math.sqrt(Math.max(0, 1 - y * y));
      const dx = rr * Math.sin(a), dy = y, dz = rr * Math.cos(a);
      this.px[i] = c.x + dx * R;
      this.py[i] = c.y + dy * R;
      this.pz[i] = c.z + dz * R;
      const sp = out * (0.35 + Math.random() * 0.8);
      this.vx[i] = dx * sp + (Math.random() - 0.5) * 8;
      this.vy[i] = dy * sp * 0.6 + Math.random() * 10;
      this.vz[i] = dz * sp + (Math.random() - 0.5) * 8;
      this.rx[i] = Math.random() * 6.28;
      this.ry[i] = Math.random() * 6.28;
      this.wx[i] = (Math.random() - 0.5) * 9;
      this.wy[i] = (Math.random() - 0.5) * 9;
      this.size[i] = plate * (0.45 + Math.random() * 0.8);
      this.age[i] = 0;
      this.landed[i] = 0;
      const sparkle = Math.random() < 0.18;
      if (sparkle) _c.setRGB(2.2, 2.2, 2.4);
      else _c.setRGB(0.55 + ki[0] * 0.6, 0.55 + ki[1] * 0.6, 0.6 + ki[2] * 0.6);
      this.write(i);
      this.slot[i] = this.pool.add(_m, _c);
    }
    this.count();
  }

  private write(i: number): void {
    _e.set(this.rx[i], this.ry[i], 0);
    _q.setFromEuler(_e);
    let s = this.size[i];
    if (this.landed[i]) s *= Math.max(0, Math.min(1, (this.lifeLeft(i)) / 1.5));
    _s.set(s, s, s);
    _p.set(this.px[i], this.py[i], this.pz[i]);
    _m.compose(_p, _q, _s);
  }

  private life = 10;
  private lifeLeft(i: number): number {
    return this.life - this.age[i];
  }

  /** Game-time step: tumble, drag, land (lie flat on the floor), shrink away. */
  update(dt: number, life: number): void {
    if (this.live === 0) return;
    this.life = life;
    const g = 9.81;
    const floor = (x: number, z: number) => {
      try {
        const h = this.ctx.world.groundHeightAt(x, z);
        return Number.isFinite(h) ? h : 0;
      } catch {
        return 0;
      }
    };
    // ground samples are not free: alternate halves of the field every frame
    this.floorT ^= 1;
    for (let i = 0; i < this.cap; i++) {
      const sl = this.slot[i];
      if (sl < 0) continue;
      this.age[i] += dt;
      if (this.landed[i]) {
        if (this.age[i] >= life) {
          this.pool.remove(sl);
          this.slot[i] = -1;
          continue;
        }
        if (this.age[i] > life - 1.5) {
          this.write(i);
          this.pool.set(sl, _m);
        }
        continue;
      }
      // drag: the plates flutter down (terminal ~ 20 m/s)
      const k = Math.exp(-dt * 0.45);
      this.vx[i] *= k;
      this.vz[i] *= k;
      this.vy[i] = this.vy[i] * k - g * dt;
      this.px[i] += this.vx[i] * dt;
      this.py[i] += this.vy[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      this.rx[i] += this.wx[i] * dt;
      this.ry[i] += this.wy[i] * dt;
      if ((i & 1) === this.floorT || this.py[i] < 0) {
        const f = floor(this.px[i], this.pz[i]);
        if (this.py[i] <= f + 0.05) {
          this.py[i] = f + 0.05;
          this.landed[i] = 1;
          // lying: the hex's flat side down (the cylinder's axis is Y), a little tilt; lies at least 2 s
          this.rx[i] = (Math.random() - 0.5) * 0.2;
          this.age[i] = Math.min(this.age[i], life - 2);
        }
      }
      if (this.age[i] > life + 20) {
        this.pool.remove(sl);
        this.slot[i] = -1;
        continue;
      }
      this.write(i);
      this.pool.set(sl, _m);
    }
    this.count();
  }

  private count(): void {
    let n = 0;
    for (let i = 0; i < this.cap; i++) if (this.slot[i] >= 0) n++;
    this.live = n;
  }

  /** The plates in the air (the tinkle bed reads it). */
  airborne(): number {
    let n = 0;
    for (let i = 0; i < this.cap; i++) if (this.slot[i] >= 0 && !this.landed[i]) n++;
    return n;
  }

  /** A position of a random live plate (sound grains) → out, false if none. */
  sample(out: THREE.Vector3): boolean {
    if (this.live === 0) return false;
    for (let t = 0; t < 8; t++) {
      const i = (Math.random() * this.cap) | 0;
      if (this.slot[i] >= 0) {
        out.set(this.px[i], this.py[i], this.pz[i]);
        return true;
      }
    }
    return false;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.cap; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
  }

  clear(): void {
    for (let i = 0; i < this.cap; i++) {
      if (this.slot[i] >= 0) this.pool.remove(this.slot[i]);
      this.slot[i] = -1;
    }
    this.live = 0;
  }

  dispose(): void {
    this.clear();
    this.pool.object.removeFromParent();
    this.pool.dispose();
    this.geo.dispose();
  }
}
