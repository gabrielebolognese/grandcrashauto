import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { NF } from './config';
import { petalGeometry } from './models';

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();

/** Spawn parameters (REUSED by callers: fill, then spawn()). ABSOLUTE x / z. */
export interface PetalSpawn {
  ax: number;
  y: number;
  az: number;
  /** Petal direction (rad about +Y). */
  yaw: number;
  /** Length and half width (m). */
  L: number;
  W: number;
  r: number;
  g: number;
  b: number;
  vx: number;
  vy: number;
  vz: number;
  /** Seconds to reach the ground from here (sets the terminal fall speed). */
  fall: number;
}

/**
 * B26 · Glowing petal gliders: ≤ 256 loose petals in ONE instanced draw (the tier petal shader on a single petal),
 * CPU-simulated: leaf drag toward a terminal fall speed (each one reaches the ground in 20–40 s), a falling-leaf
 * see-saw (lateral swing + roll into the swing + slow spin), wind drift; on the ground they rest and fade over 10 s.
 * Positions are ABSOLUTE (no origin-shift bookkeeping); instance matrices are written relative to the group.
 */
export class Petals {
  readonly mesh: THREE.InstancedMesh;
  private readonly aTr: THREE.InstancedBufferAttribute;
  private readonly cap: number;
  n = 0;
  private x: Float64Array;
  private z: Float64Array;
  private f: Float32Array;
  /** Per petal floats. */
  private static readonly F = 18;

  constructor(private ctx: GameContext, material: THREE.Material) {
    const cap = (this.cap = Math.max(16, NF.petals.max | 0));
    const geo = petalGeometry();
    this.aTr = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    this.aTr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aTr', this.aTr);
    this.mesh = new THREE.InstancedMesh(geo, material, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.name = 'neonforest.petals';
    this.mesh.userData.perfOwner = 'neonforest';
    this.x = new Float64Array(cap);
    this.z = new Float64Array(cap);
    this.f = new Float32Array(cap * Petals.F);
  }

  get full(): boolean {
    return this.n >= this.cap;
  }

  /** One glider (false = pool full). */
  spawn(o: PetalSpawn): boolean {
    if (this.n >= this.cap) return false;
    const i = this.n++;
    this.x[i] = o.ax;
    this.z[i] = o.az;
    const f = this.f;
    const k = i * Petals.F;
    let g = 0;
    try {
      g = this.ctx.world.groundHeightAt(o.ax - this.ctx.origin.offset.x, o.az - this.ctx.origin.offset.z);
    } catch {
      g = o.y - 800;
    }
    if (!Number.isFinite(g)) g = o.y - 800;
    const drop = Math.max(20, o.y - g);
    f[k] = o.y;
    f[k + 1] = o.vx;
    f[k + 2] = o.vy;
    f[k + 3] = o.vz;
    f[k + 4] = o.yaw;
    f[k + 5] = (Math.random() - 0.5) * 0.25; // spin
    f[k + 6] = Math.random() * 6.283; // flutter phase
    f[k + 7] = 0.5 + Math.random() * 0.5; // flutter ω
    f[k + 8] = o.L;
    f[k + 9] = o.W;
    f[k + 10] = Math.max(4, drop / Math.max(5, o.fall)); // terminal speed
    f[k + 11] = 0; // age
    f[k + 12] = 0; // resting (0 / time it landed)
    f[k + 13] = g;
    f[k + 14] = Math.random() * 0.7; // ground re-sample timer
    f[k + 15] = 0.1 + 0.1 * Math.random(); // swing amplitude × L
    const c = this.mesh.instanceColor!.array as Float32Array;
    c[i * 3] = o.r;
    c[i * 3 + 1] = o.g;
    c[i * 3 + 2] = o.b;
    this.mesh.instanceColor!.needsUpdate = true;
    const a = this.aTr.array as Float32Array;
    a[i * 4] = 0;
    a[i * 4 + 1] = 0;
    a[i * 4 + 2] = Math.random();
    a[i * 4 + 3] = 0.6;
    this.aTr.needsUpdate = true;
    return true;
  }

  private remove(i: number): void {
    const last = --this.n;
    if (i !== last) {
      this.x[i] = this.x[last];
      this.z[i] = this.z[last];
      this.f.copyWithin(i * Petals.F, last * Petals.F, (last + 1) * Petals.F);
      const c = this.mesh.instanceColor!.array as Float32Array;
      c.copyWithin(i * 3, last * 3, last * 3 + 3);
      const a = this.aTr.array as Float32Array;
      a.copyWithin(i * 4, last * 4, last * 4 + 4);
      this.mesh.instanceColor!.needsUpdate = true;
      this.aTr.needsUpdate = true;
    }
  }

  update(dt: number, ox: number, oz: number): void {
    if (this.n === 0) {
      if (this.mesh.count) this.mesh.count = 0;
      return;
    }
    const now = GLOBAL_UNIFORMS.uTime.value;
    const wind = GLOBAL_UNIFORMS.uWind.value;
    const f = this.f;
    const fade = NF.petals.fade;
    const a = this.aTr.array as Float32Array;
    const kd = 1 - Math.exp(-0.9 * dt);
    for (let i = this.n - 1; i >= 0; i--) {
      const k = i * Petals.F;
      f[k + 11] += dt;
      const age = f[k + 11];
      const rest = f[k + 12];
      if (rest > 0) {
        if (now - rest > fade + 0.2) {
          this.remove(i);
        }
        continue;
      }
      // leaf drag toward the terminal fall and the wind
      const vt = f[k + 10];
      f[k + 1] += (wind.x * 0.7 - f[k + 1]) * kd;
      f[k + 2] += (-vt - f[k + 2]) * kd;
      f[k + 3] += (wind.z * 0.7 - f[k + 3]) * kd;
      const L = f[k + 8];
      const om = f[k + 7];
      const ph = f[k + 6] + age * om;
      f[k + 4] += f[k + 5] * dt;
      const yaw = f[k + 4];
      // see-saw: lateral swing (∝ cos) across the petal
      const sw = L * f[k + 15] * om * Math.cos(ph);
      const lx = -Math.sin(yaw);
      const lz = -Math.cos(yaw);
      this.x[i] += (f[k + 1] + lx * sw) * dt;
      this.z[i] += (f[k + 3] + lz * sw) * dt;
      f[k] += f[k + 2] * dt;
      f[k + 14] -= dt;
      if (f[k + 14] <= 0) {
        f[k + 14] = 0.8;
        try {
          const g = this.ctx.world.groundHeightAt(this.x[i] - this.ctx.origin.offset.x, this.z[i] - this.ctx.origin.offset.z);
          if (Number.isFinite(g)) f[k + 13] = g;
        } catch {
          /* streaming */
        }
      }
      if (f[k] <= f[k + 13] + 1.5 || age > 90) {
        f[k] = Math.max(f[k], f[k + 13] + 1);
        f[k + 12] = now;
        a[i * 4] = now;
        a[i * 4 + 1] = -1;
        a[i * 4 + 3] = fade;
        this.aTr.needsUpdate = true;
        // the resting pose is written once more below
      }
    }
    // matrices (every live petal moves)
    const arr = this.mesh.instanceMatrix.array as Float32Array;
    for (let i = 0; i < this.n; i++) {
      const k = i * Petals.F;
      const rest = f[k + 12] > 0;
      const ph = f[k + 6] + f[k + 11] * f[k + 7];
      _e.set(rest ? 0 : 0.18 * Math.sin(2 * ph), f[k + 4], rest ? 0 : 0.55 * Math.sin(ph));
      _q.setFromEuler(_e);
      _p.set(this.x[i] - ox, f[k], this.z[i] - oz);
      const L = f[k + 8];
      _s.set(L, L, f[k + 9]);
      _m.compose(_p, _q, _s);
      _m.toArray(arr, i * 16);
    }
    this.mesh.count = this.n;
    setUpdateRange(this.mesh.instanceMatrix, this.n * 16, 0);
  }

  clear(): void {
    this.n = 0;
    this.mesh.count = 0;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.removeFromParent();
  }
}
