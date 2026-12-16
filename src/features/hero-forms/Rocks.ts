import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { HF } from './config';

const MAX = 24;
const TAU = Math.PI * 2;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _col = new THREE.Color();
const rr = (a: number, b: number) => a + Math.random() * (b - a);

/** Rock / chunk colours by the surface the hero split (sRGB hex). */
const SURFACE: Record<string, number> = {
  asphalt: 0x45474f, concrete: 0x8f8c86, grass: 0x5f4b36, dirt: 0x6b5440, sand: 0xcdb78a, rock: 0x77736c,
  gravel: 0x7d7a74, snow: 0xdfe7ee, wood: 0x6e5236, metal: 0x6d7077,
};

/**
 * H04 · chunks of asphalt and rock tear out of the cracked street, rise 0.5–6 m and hang in the air around him,
 * orbiting slowly and tumbling; at the burst they are flung a little outward and drop, each landing in a puff of
 * dust. One InstancedMesh (24 × 36 tris, flat-shaded dodecahedra squashed into slabs), CPU-animated per frame
 * (LOCAL positions, `noOriginShift`: shifted by hand), +1 draw call while any is up.
 */
export class Rocks {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;
  private n = 0;
  /** per rock: 0 = gone, 1 = rising / hanging, 2 = falling, 3 = resting, 4 = sinking */
  private readonly st = new Uint8Array(MAX);
  private readonly x = new Float32Array(MAX);
  private readonly y = new Float32Array(MAX);
  private readonly z = new Float32Array(MAX);
  private readonly ang = new Float32Array(MAX);
  private readonly rad = new Float32Array(MAX);
  private readonly h = new Float32Array(MAX);
  private readonly gy = new Float32Array(MAX);
  private readonly delay = new Float32Array(MAX);
  private readonly sx = new Float32Array(MAX);
  private readonly sy = new Float32Array(MAX);
  private readonly sz = new Float32Array(MAX);
  private readonly rx = new Float32Array(MAX);
  private readonly ry = new Float32Array(MAX);
  private readonly rz = new Float32Array(MAX);
  private readonly wx = new Float32Array(MAX);
  private readonly wy = new Float32Array(MAX);
  private readonly wz = new Float32Array(MAX);
  private readonly vx = new Float32Array(MAX);
  private readonly vy = new Float32Array(MAX);
  private readonly vz = new Float32Array(MAX);
  private readonly tt = new Float32Array(MAX);
  /** Per-rock colour (linear rgb): instances are compacted every frame, so colours are rewritten with them. */
  private readonly cr = new Float32Array(MAX * 3);
  private cx = 0;
  private cz = 0;
  private t = 0;
  private live = 0;
  /** Landing puffs this frame are capped (dust is particles). */
  private onLand: ((x: number, y: number, z: number, size: number) => void) | null = null;

  constructor(private ctx: GameContext) {
    const g0 = new THREE.DodecahedronGeometry(1, 0);
    const g = g0.index ? g0.toNonIndexed() : g0;
    if (g !== g0) g0.dispose();
    g.computeVertexNormals();
    // top faces lighter (the street surface), broken sides darker, the underside darkest (earth)
    const nrm = g.getAttribute('normal');
    const cols = new Float32Array(nrm.count * 3);
    for (let i = 0; i < nrm.count; i++) {
      const ny = nrm.getY(i);
      const k = ny > 0.55 ? 1 : ny > -0.3 ? 0.72 : 0.5;
      cols[i * 3] = cols[i * 3 + 1] = cols[i * 3 + 2] = k;
    }
    g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    this.material = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.92, metalness: 0, flatShading: true, emissive: 0x000000 });
    this.mesh = new THREE.InstancedMesh(g, this.material, MAX);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.setColorAt(0, _col.setRGB(1, 1, 1));
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.name = 'heroForms-rocks';
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'heroForms';
  }

  /** Landing callback (dust puffs). */
  landed(fn: (x: number, y: number, z: number, size: number) => void): void {
    this.onLand = fn;
  }

  /**
   * Tear `count` chunks out around (cx, cz) LOCAL, ground at gy, within ring radius rMax (m); hex = the aura colour
   * (their undersides glow faintly with it), effect = the form's size multiplier.
   */
  start(cx: number, gy: number, cz: number, rMax: number, count: number, hex: number, effect: number): void {
    let surf = 'asphalt';
    try {
      surf = this.ctx.world.surfaceAt(cx, cz) ?? 'asphalt';
    } catch {
      /* world */
    }
    const base = SURFACE[surf] ?? 0x6e6a64;
    this.n = Math.min(MAX, Math.max(0, count));
    this.cx = cx;
    this.cz = cz;
    this.t = 0;
    const [h0, h1] = HF.rockRise;
    for (let i = 0; i < this.n; i++) {
      const a = (i / this.n) * TAU + rr(-0.25, 0.25);
      const r = rr(1.4, Math.max(2, rMax * 0.8));
      this.st[i] = 1;
      this.ang[i] = a;
      this.rad[i] = r;
      this.x[i] = cx + Math.cos(a) * r;
      this.z[i] = cz + Math.sin(a) * r;
      this.gy[i] = gy;
      this.y[i] = gy - 0.4;
      this.h[i] = rr(h0, h1) * Math.sqrt(effect) * (0.6 + 0.4 * Math.random());
      this.delay[i] = rr(0, 0.45);
      const s = rr(0.14, 0.5) * Math.sqrt(effect);
      this.sx[i] = s * rr(0.9, 1.5);
      this.sy[i] = s * rr(0.35, 0.7);
      this.sz[i] = s * rr(0.9, 1.4);
      this.rx[i] = rr(-0.3, 0.3);
      this.ry[i] = rr(0, TAU);
      this.rz[i] = rr(-0.3, 0.3);
      this.wx[i] = rr(-0.8, 0.8);
      this.wy[i] = rr(-0.6, 0.6);
      this.wz[i] = rr(-0.8, 0.8);
      this.vx[i] = this.vy[i] = this.vz[i] = 0;
      this.tt[i] = 0;
      _col.setHex(base).multiplyScalar(rr(0.82, 1.12));
      this.cr[i * 3] = _col.r;
      this.cr[i * 3 + 1] = _col.g;
      this.cr[i * 3 + 2] = _col.b;
    }
    this.material.emissive.setHex(hex).multiplyScalar(0.12);
    this.live = this.n;
    this.mesh.visible = this.n > 0;
    this.mesh.castShadow = !!this.ctx.quality.current.shadows;
  }

  /** The burst: flung outward from (cx, cz) and dropped. */
  drop(cx: number, cz: number, push: number): void {
    for (let i = 0; i < this.n; i++) {
      if (this.st[i] !== 1) continue;
      const dx = this.x[i] - cx, dz = this.z[i] - cz;
      const d = Math.sqrt(dx * dx + dz * dz) || 1;
      const sp = push * rr(0.5, 1.2);
      this.vx[i] = (dx / d) * sp;
      this.vz[i] = (dz / d) * sp;
      this.vy[i] = rr(1, 5);
      this.wx[i] *= 6;
      this.wy[i] *= 4;
      this.wz[i] *= 6;
      this.st[i] = 2;
    }
    this.material.emissive.multiplyScalar(0.3);
  }

  /**
   * Per frame. The rise / hang runs on real time (it is part of the slow-mo shot), the fall on game time (it drops
   * in the burst's slow-mo). cx/cz = where he hovers now.
   */
  update(realDt: number, gameDt: number, cx: number, cz: number): void {
    if (this.live <= 0) return;
    this.t += realDt;
    const dt = Math.min(0.05, realDt);
    const gdt = Math.min(0.05, Math.max(0, gameDt));
    this.cx += (cx - this.cx) * Math.min(1, dt * 2);
    this.cz += (cz - this.cz) * Math.min(1, dt * 2);
    const gr = -9.81;
    let alive = 0;
    let k = 0;
    const arr = this.mesh.instanceMatrix.array as Float32Array;
    for (let i = 0; i < this.n; i++) {
      const s = this.st[i];
      if (s === 0) continue;
      this.rx[i] += this.wx[i] * dt;
      this.ry[i] += this.wy[i] * dt;
      this.rz[i] += this.wz[i] * dt;
      let shrink = 1;
      if (s === 1) {
        // tear out, rise with an ease, then hang and orbit slowly (a gentle bob)
        const u = Math.max(0, this.t - this.delay[i]);
        const rise = 1 - Math.exp(-u * 2.4);
        this.ang[i] += HF.rockOrbit * dt * (0.6 + 0.4 * Math.sin(i * 1.7));
        this.x[i] = this.cx + Math.cos(this.ang[i]) * this.rad[i];
        this.z[i] = this.cz + Math.sin(this.ang[i]) * this.rad[i];
        this.y[i] = this.gy[i] - 0.4 + (this.h[i] + 0.4) * rise + 0.08 * Math.sin(this.t * 1.9 + i);
      } else if (s === 2) {
        this.vy[i] += gr * gdt;
        this.x[i] += this.vx[i] * gdt;
        this.y[i] += this.vy[i] * gdt;
        this.z[i] += this.vz[i] * gdt;
        const floor = this.gy[i] + this.sy[i] * 0.4;
        if (this.y[i] <= floor) {
          this.y[i] = floor;
          this.st[i] = 3;
          this.tt[i] = 0;
          this.wx[i] = this.wy[i] = this.wz[i] = 0;
          this.onLand?.(this.x[i], this.gy[i], this.z[i], this.sx[i]);
        }
      } else if (s === 3) {
        this.tt[i] += realDt;
        if (this.tt[i] > 4 + (i % 5) * 0.4) {
          this.st[i] = 4;
          this.tt[i] = 0;
        }
      } else {
        this.tt[i] += realDt;
        shrink = Math.max(0, 1 - this.tt[i] / 1.2);
        this.y[i] -= dt * 0.25;
        if (shrink <= 0) {
          this.st[i] = 0;
          continue;
        }
      }
      alive++;
      _e.set(this.rx[i], this.ry[i], this.rz[i]);
      _q.setFromEuler(_e);
      _p.set(this.x[i], this.y[i], this.z[i]);
      _s.set(this.sx[i] * shrink, this.sy[i] * shrink, this.sz[i] * shrink);
      _m.compose(_p, _q, _s);
      _m.toArray(arr, k * 16);
      _col.setRGB(this.cr[i * 3], this.cr[i * 3 + 1], this.cr[i * 3 + 2]);
      this.mesh.setColorAt(k, _col);
      k++;
    }
    this.mesh.count = k;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (k > 0 && this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    this.live = alive;
    this.mesh.visible = alive > 0;
  }

  shift(dx: number, dz: number): void {
    this.cx -= dx;
    this.cz -= dz;
    for (let i = 0; i < this.n; i++) {
      this.x[i] -= dx;
      this.z[i] -= dz;
    }
  }

  clear(): void {
    this.st.fill(0);
    this.live = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  get active(): boolean {
    return this.live > 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
