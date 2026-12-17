import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { flameMaterial, puffMaterial, tuftGeometry } from './shaders';

/**
 * T7-N08 · the shared particle pools: soft puffs (gas plume, bubbles, black smoke rings, steam), burning-oil drops
 * and the sea's flame tufts. ONE InstancedMesh each, `noOriginShift` (positions are kept ABSOLUTE and turned LOCAL
 * when the matrices are written), no per-frame allocation.
 */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export class Puffs {
  readonly mesh: THREE.InstancedMesh;
  readonly mat: THREE.ShaderMaterial;
  private readonly N: number;
  private x: Float64Array;
  private y: Float32Array;
  private z: Float64Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private vz: Float32Array;
  private age: Float32Array;
  private life: Float32Array;
  private s0: Float32Array;
  private s1: Float32Array;
  private a0: Float32Array;
  /** N08-b: per-puff gravity (m/s², 0 = rides the wind): water-cannon arcs */
  private g: Float32Array;
  private alpha: THREE.InstancedBufferAttribute;
  private next = 0;
  live = 0;

  constructor(private ctx: GameContext, cap = 220) {
    this.N = cap;
    this.x = new Float64Array(cap);
    this.y = new Float32Array(cap);
    this.z = new Float64Array(cap);
    this.vx = new Float32Array(cap);
    this.vy = new Float32Array(cap);
    this.vz = new Float32Array(cap);
    this.age = new Float32Array(cap);
    this.life = new Float32Array(cap).fill(-1);
    this.s0 = new Float32Array(cap);
    this.s1 = new Float32Array(cap);
    this.a0 = new Float32Array(cap);
    this.g = new Float32Array(cap);
    const geo = new THREE.PlaneGeometry(2, 2);
    this.alpha = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
    this.alpha.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aAlpha', this.alpha);
    this.mat = puffMaterial();
    this.mesh = new THREE.InstancedMesh(geo, this.mat, cap);
    this.mesh.name = 'wildcat:puffs';
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'wildcat';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < cap; i++) {
      this.mesh.setMatrixAt(i, ZERO);
      this.mesh.setColorAt(i, _c.setRGB(1, 1, 1));
    }
    this.mesh.count = cap;
  }

  /** ABSOLUTE position; colour hex; sizes (radius m) start → end; alpha; life s */
  spawn(ax: number, y: number, az: number, vx: number, vy: number, vz: number, s0: number, s1: number, hex: number, alpha: number, life: number, grav = 0): void {
    const i = this.next;
    this.g[i] = grav;
    this.next = (this.next + 1) % this.N;
    this.x[i] = ax;
    this.y[i] = y;
    this.z[i] = az;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.age[i] = 0;
    this.life[i] = life;
    this.s0[i] = s0;
    this.s1[i] = s1;
    this.a0[i] = alpha;
    this.mesh.setColorAt(i, _c.setHex(hex));
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  clear(): void {
    this.life.fill(-1);
  }

  update(dt: number, ox: number, oz: number, windX: number, windZ: number): void {
    let live = 0;
    const A = this.alpha.array as Float32Array;
    for (let i = 0; i < this.N; i++) {
      const L = this.life[i];
      if (L < 0) {
        if (A[i] !== 0) {
          A[i] = 0;
          this.mesh.setMatrixAt(i, ZERO);
        }
        continue;
      }
      const a = (this.age[i] += dt);
      if (a >= L) {
        this.life[i] = -1;
        A[i] = 0;
        this.mesh.setMatrixAt(i, ZERO);
        continue;
      }
      live++;
      const t = a / L;
      // drift with the wind (puffs ride it), slow down their own push
      const gi = this.g[i];
      if (gi > 0) {
        // a heavy spray: falls, barely rides the wind
        this.vy[i] -= gi * dt;
        const kw = Math.min(1, dt * 0.08);
        this.vx[i] += (windX - this.vx[i]) * kw;
        this.vz[i] += (windZ - this.vz[i]) * kw;
        if (this.y[i] < 0.5 && this.vy[i] < 0) {
          this.vy[i] = 0;
          this.y[i] = 0.5;
        }
      } else {
        const k = Math.min(1, dt * 0.6);
        this.vx[i] += (windX - this.vx[i]) * k;
        this.vz[i] += (windZ - this.vz[i]) * k;
      }
      this.x[i] += this.vx[i] * dt;
      this.y[i] += this.vy[i] * dt;
      this.z[i] += this.vz[i] * dt;
      const s = this.s0[i] + (this.s1[i] - this.s0[i]) * Math.sqrt(t);
      _p.set(this.x[i] - ox, this.y[i], this.z[i] - oz);
      _s.set(s, s, s);
      this.mesh.setMatrixAt(i, _m.compose(_p, _q, _s));
      A[i] = this.a0[i] * Math.min(1, a * 3) * (1 - t * t);
    }
    // N08-b draw audit: no live puff = no draw, no upload
    const was = this.live > 0 || this.mesh.visible;
    this.live = live;
    this.mesh.visible = live > 0;
    if (live > 0 || was) {
      this.mesh.instanceMatrix.needsUpdate = true;
      this.alpha.needsUpdate = true;
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}

/** Burning-oil rain: glowing drops thrown from the fire column, falling into a 150 m ring. */
export class Drops {
  readonly mesh: THREE.InstancedMesh;
  private readonly N: number;
  private x: Float64Array;
  private y: Float32Array;
  private z: Float64Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private vz: Float32Array;
  private on: Uint8Array;
  private geo: THREE.BufferGeometry;
  private mat: THREE.MeshBasicMaterial;
  /** splash callback (ABSOLUTE) */
  onLand: ((ax: number, az: number) => void) | null = null;

  constructor(cap: number) {
    this.N = cap;
    this.x = new Float64Array(cap);
    this.y = new Float32Array(cap);
    this.z = new Float64Array(cap);
    this.vx = new Float32Array(cap);
    this.vy = new Float32Array(cap);
    this.vz = new Float32Array(cap);
    this.on = new Uint8Array(cap);
    this.geo = new THREE.OctahedronGeometry(1, 0);
    this.mat = new THREE.MeshBasicMaterial({ color: 0xff8a2a, toneMapped: false });
    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, cap);
    this.mesh.name = 'wildcat:drops';
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'wildcat';
    this.mesh.frustumCulled = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < cap; i++) this.mesh.setMatrixAt(i, ZERO);
  }

  get material(): THREE.Material {
    return this.mat;
  }

  /** throw `n` drops from an ABSOLUTE column (base y0 … top y1) */
  emit(n: number, ax: number, az: number, y0: number, y1: number, radius: number): void {
    for (let k = 0; k < n; k++) {
      let i = -1;
      for (let j = 0; j < this.N; j++) if (!this.on[j]) {
        i = j;
        break;
      }
      if (i < 0) return;
      const a = Math.random() * Math.PI * 2;
      const y = y0 + (y1 - y0) * (0.4 + 0.6 * Math.random());
      this.x[i] = ax + Math.cos(a) * radius * 0.5;
      this.z[i] = az + Math.sin(a) * radius * 0.5;
      this.y[i] = y;
      // land in a ~150 m ring: t ≈ √(2y/g); v = 150 · U / t
      const t = Math.sqrt((2 * y) / 9.81) + 1;
      const v = (40 + 110 * Math.random()) / t;
      this.vx[i] = Math.cos(a) * v;
      this.vz[i] = Math.sin(a) * v;
      this.vy[i] = 4 + Math.random() * 8;
      this.on[i] = 1;
    }
  }

  clear(): void {
    this.on.fill(0);
    for (let i = 0; i < this.N; i++) this.mesh.setMatrixAt(i, ZERO);
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  update(dt: number, ox: number, oz: number): void {
    let any = false;
    for (let i = 0; i < this.N; i++) {
      if (!this.on[i]) continue;
      any = true;
      this.vy[i] -= 9.81 * dt;
      this.x[i] += this.vx[i] * dt;
      this.y[i] += this.vy[i] * dt;
      this.z[i] += this.vz[i] * dt;
      if (this.y[i] < 0) {
        this.on[i] = 0;
        this.mesh.setMatrixAt(i, ZERO);
        this.onLand?.(this.x[i], this.z[i]);
        continue;
      }
      // stretched along the velocity (a falling streak)
      _p.set(this.x[i] - ox, this.y[i], this.z[i] - oz);
      _s.set(this.vx[i], this.vy[i], this.vz[i]);
      const sp = _s.length();
      _q.setFromUnitVectors(UP, _s.divideScalar(Math.max(0.001, sp)));
      _s.set(0.7, 0.7 + sp * 0.06, 0.7);
      this.mesh.setMatrixAt(i, _m.compose(_p, _q, _s));
    }
    if (any || this.mesh.visible) this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.visible = any; // N08-b draw audit: no drop in the air = no draw
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}
const UP = new THREE.Vector3(0, 1, 0);

/** Flame tufts laid on a jittered grid inside a burning disc around the camera (re-laid at 2 Hz). */
export class Tufts {
  readonly mesh: THREE.InstancedMesh;
  readonly mat: THREE.ShaderMaterial;
  private readonly N: number;
  private geo: THREE.BufferGeometry;

  constructor(cap: number) {
    this.N = cap;
    this.geo = tuftGeometry();
    this.mat = flameMaterial(true);
    this.mat.uniforms.uSpeed.value = 1.6;
    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, cap);
    this.mesh.name = 'wildcat:tufts';
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'wildcat';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    this.mesh.count = 0;
  }

  /**
   * Lay tufts in the disc (ABSOLUTE centre cx/cz, radius R) nearest the ABSOLUTE camera point; burn 0..1 scales them.
   * Returns how many.
   */
  layout(cx: number, cz: number, R: number, camX: number, camZ: number, burn: number, ox: number, oz: number, spacing: number): number {
    if (R < 5 || burn < 0.02) {
      this.mesh.count = 0;
      this.mesh.visible = false;
      return 0;
    }
    // window centre: the point of the disc nearest the camera
    let wx = camX - cx, wz = camZ - cz;
    const d = Math.sqrt(wx * wx + wz * wz);
    if (d > R * 0.9) {
      wx *= (R * 0.9) / d;
      wz *= (R * 0.9) / d;
    }
    wx += cx;
    wz += cz;
    const sp = Math.max(spacing, R / 40);
    const half = Math.ceil(Math.sqrt(this.N) / 2);
    const gi = Math.round(wx / sp), gj = Math.round(wz / sp);
    let n = 0;
    // rings outward from the window centre (nearest first)
    for (let ring = 0; ring <= half && n < this.N; ring++) {
      for (let j = -ring; j <= ring && n < this.N; j++) {
        for (let i = -ring; i <= ring && n < this.N; i++) {
          if (Math.max(Math.abs(i), Math.abs(j)) !== ring) continue;
          const ci = gi + i, cj = gj + j;
          const h = hash2(ci, cj);
          const x = (ci + (h - 0.5) * 0.9) * sp;
          const z = (cj + (hash2(cj + 17, ci - 5) - 0.5) * 0.9) * sp;
          const rr = Math.sqrt((x - cx) * (x - cx) + (z - cz) * (z - cz)) / R;
          if (rr > 0.97) continue;
          // taller at the fire edge, patchy inside
          const edge = rr > 0.78 ? 1.4 : h > 0.55 ? 0.9 : 0.35;
          const hgt = (4 + h * 10) * edge * burn * (sp / 15);
          if (hgt < 0.6) continue;
          _p.set(x - ox, 0.2, z - oz);
          _q.setFromAxisAngle(UP, h * 6.28);
          _s.set(hgt * 0.8, hgt, hgt * 0.8);
          this.mesh.setMatrixAt(n++, _m.compose(_p, _q, _s));
        }
      }
    }
    this.mesh.count = n;
    this.mesh.visible = n > 0;
    this.mesh.instanceMatrix.needsUpdate = true;
    return n;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}

function hash2(i: number, j: number): number {
  let h = (i * 374761393 + j * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
