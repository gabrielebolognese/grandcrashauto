import * as THREE from 'three';
import { warmMaterials } from '../../core/warm';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit } from '../meteors/util';
import type { AshPuffs } from './AshPuffs';
import { groundAbs } from './volcanoes';

/**
 * E02 · the lava crown: up to 160 molten blobs thrown out of the lake by an impact (ONE instanced draw, simulated on
 * the CPU in LOCAL space, shifted on originShift). Each blob is stretched along its velocity, cools from white-yellow
 * to dull red, and splats when it comes down: back into the lake (a glowing plop + sparks, now and then a wisp of
 * steam) or on the crater wall (a glowing splat that fades). The fine glowing spray around the crown goes to the fx
 * glow pool (0 draw calls).
 */

const CAP = 160;
const G = 9.81;

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

export class LavaBlobs {
  private readonly mesh: THREE.InstancedMesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshBasicMaterial;
  private n = 0;
  private cap = CAP;
  private readonly px = new Float32Array(CAP);
  private readonly py = new Float32Array(CAP);
  private readonly pz = new Float32Array(CAP);
  private readonly vx = new Float32Array(CAP);
  private readonly vy = new Float32Array(CAP);
  private readonly vz = new Float32Array(CAP);
  private readonly size = new Float32Array(CAP);
  private readonly age = new Float32Array(CAP);
  private readonly life = new Float32Array(CAP);
  /** Lava surface + lake (LOCAL centre, radius) the blob falls back into; gy = ground under it (re-sampled). */
  private readonly ly = new Float32Array(CAP);
  private readonly lx = new Float32Array(CAP);
  private readonly lz = new Float32Array(CAP);
  private readonly lr = new Float32Array(CAP);
  private readonly gy = new Float32Array(CAP);
  private readonly gt = new Float32Array(CAP);
  /** Splats this session (status). */
  splats = 0;

  constructor(private readonly ctx: GameContext, private readonly puffs: AshPuffs) {
    this.geo = new THREE.IcosahedronGeometry(1, 0);
    this.mat = new THREE.MeshBasicMaterial({ color: 0xffffff, name: 'eruption.lavaBlobs' });
    const m = (this.mesh = new THREE.InstancedMesh(this.geo, this.mat, CAP));
    m.name = 'eruption.lavaBlobs';
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.setColorAt(0, _c.setRGB(1, 0.5, 0.1));
    m.instanceColor!.setUsage(THREE.DynamicDrawUsage);
    m.frustumCulled = false;
    m.count = 0;
    m.visible = false;
    m.userData.noOriginShift = true;
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, instanced: 'color', geometry: this.geo }]);
  }

  setCap(c: number): void {
    this.cap = Math.max(8, Math.min(CAP, Math.round(c)));
  }

  get count(): number {
    return this.n;
  }

  /**
   * Throw `count` blobs out of the lake at a LOCAL point (the crown): speeds in [v0, v1] m/s, mostly steep; the lake
   * (LOCAL centre, radius, surface y) is where they plop back in. Plus the fine glowing spray (fx glow pool).
   */
  crown(x: number, y: number, z: number, count: number, v0: number, v1: number, lakeX: number, lakeZ: number, lakeR: number, lakeY: number, carry = 0, carryX = 0, carryZ = 0): number {
    let k = 0;
    const n = Math.min(count, this.cap);
    for (let i = 0; i < n; i++) {
      if (this.n >= this.cap) break;
      const j = this.n++;
      const a = Math.random() * Math.PI * 2;
      // the crown: a ring thrown up and out, a column in the middle
      const col = Math.random() < 0.3;
      const el = col ? 1.25 + Math.random() * 0.3 : 0.8 + Math.random() * 0.5;
      const sp = v0 + Math.random() * (v1 - v0);
      const c = Math.cos(el);
      const r0 = col ? Math.random() * 4 : 3 + Math.random() * 8;
      this.px[j] = x + Math.cos(a) * r0;
      this.py[j] = y + 0.5;
      this.pz[j] = z + Math.sin(a) * r0;
      // the impact's momentum carries the crown forward a little
      this.vx[j] = Math.cos(a) * c * sp + carryX * carry;
      this.vy[j] = Math.sin(el) * sp;
      this.vz[j] = Math.sin(a) * c * sp + carryZ * carry;
      this.size[j] = (0.6 + Math.random() * 1.6) * (Math.random() < 0.12 ? 2.2 : 1);
      this.age[j] = -Math.random() * 0.25; // a ragged sheet, not one frame
      this.life[j] = 14;
      this.lx[j] = lakeX;
      this.lz[j] = lakeZ;
      this.lr[j] = lakeR;
      this.ly[j] = lakeY;
      this.gy[j] = lakeY;
      this.gt[j] = Math.random() * 0.2;
      k++;
    }
    // the fine spray: glowing droplets raining back (fx glow pool)
    const kit = fxKit(this.ctx);
    if (kit) {
      const ns = Math.round(Math.min(260, 60 + count * 1.4) * kit.q);
      for (let i = 0; i < ns; i++) {
        const s = kit.s.reset();
        const a = Math.random() * Math.PI * 2;
        const el = 0.7 + Math.random() * 0.8;
        const sp = (v0 + Math.random() * (v1 - v0)) * (0.5 + Math.random() * 0.7);
        const c = Math.cos(el);
        s.x = x + Math.cos(a) * 4;
        s.y = y + 1;
        s.z = z + Math.sin(a) * 4;
        s.vx = Math.cos(a) * c * sp + carryX * carry;
        s.vy = Math.sin(el) * sp;
        s.vz = Math.sin(a) * c * sp + carryZ * carry;
        s.ay = kit.gravity;
        s.drag = 0.04;
        s.life = 2.5 + Math.random() * 3.5;
        s.size0 = 1.2 + Math.random() * 2.4;
        s.size1 = s.size0 * 0.35;
        s.cell = CELL.SPARK;
        s.ramp = RAMP.EMBER;
        s.heat = 2.4;
        s.stretch = 0.45;
        s.floor = lakeY;
        s.tint(1, 0.5 + Math.random() * 0.2, 0.15, 1);
        kit.glow.emit(s, kit.time);
      }
    }
    return k;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
      this.lx[i] -= dx;
      this.lz[i] -= dz;
    }
  }

  private kill(i: number): void {
    const last = --this.n;
    if (i === last) return;
    this.px[i] = this.px[last];
    this.py[i] = this.py[last];
    this.pz[i] = this.pz[last];
    this.vx[i] = this.vx[last];
    this.vy[i] = this.vy[last];
    this.vz[i] = this.vz[last];
    this.size[i] = this.size[last];
    this.age[i] = this.age[last];
    this.life[i] = this.life[last];
    this.ly[i] = this.ly[last];
    this.lx[i] = this.lx[last];
    this.lz[i] = this.lz[last];
    this.lr[i] = this.lr[last];
    this.gy[i] = this.gy[last];
    this.gt[i] = this.gt[last];
  }

  /** A blob comes down: into the lake (plop, sparks, steam) or on rock (a glowing splat that fades). */
  private splat(i: number, inLake: boolean, y: number): void {
    this.splats++;
    const kit = fxKit(this.ctx);
    const x = this.px[i], z = this.pz[i];
    const D = this.size[i];
    if (kit) {
      const s = kit.s.reset();
      s.x = x;
      s.y = y + 0.3;
      s.z = z;
      s.life = inLake ? 0.6 + Math.random() * 0.4 : 3 + Math.random() * 3;
      s.size0 = D * (inLake ? 2.4 : 2.8);
      s.size1 = D * (inLake ? 4.2 : 1.6);
      s.cell = CELL.GLOW;
      s.ramp = RAMP.EMBER;
      s.heat = inLake ? 2.6 : 1.8;
      s.tint(1, 0.45, 0.12, 1);
      kit.glow.emit(s, kit.time);
      const ns = inLake ? 3 : 2;
      for (let k = 0; k < ns; k++) {
        const p = kit.s.reset();
        const a = Math.random() * Math.PI * 2;
        p.x = x;
        p.y = y + 0.4;
        p.z = z;
        p.vx = Math.cos(a) * (2 + Math.random() * 5);
        p.vy = 4 + Math.random() * 8;
        p.vz = Math.sin(a) * (2 + Math.random() * 5);
        p.ay = kit.gravity;
        p.life = 0.8 + Math.random() * 0.8;
        p.size0 = 0.5 + Math.random() * 0.6;
        p.size1 = 0.15;
        p.cell = CELL.SPARK;
        p.ramp = RAMP.EMBER;
        p.heat = 2.2;
        p.stretch = 0.4;
        p.floor = y;
        p.tint(1, 0.55, 0.2, 1);
        kit.glow.emit(p, kit.time);
      }
    }
    if (inLake ? Math.random() < 0.18 : Math.random() < 0.35) {
      this.puffs.puff(x, y + 2, z, (Math.random() - 0.5) * 2, 3 + Math.random() * 3, (Math.random() - 0.5) * 2, 6 + D * 3, 2.5, 6 + Math.random() * 5, inLake ? 0.45 : 0.4, inLake ? 0.05 : 0.5, inLake ? 0.6 : 0.2, 0.3, 1.2, 0.5);
    }
  }

  update(dt: number): void {
    if (!this.n) {
      if (this.mesh.visible) {
        this.mesh.visible = false;
        this.mesh.count = 0;
      }
      return;
    }
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    for (let i = 0; i < this.n; ) {
      this.age[i] += dt;
      if (this.age[i] < 0) {
        i++;
        continue;
      }
      // ballistic with a little air drag
      const k = Math.max(0, 1 - 0.02 * dt);
      this.vx[i] *= k;
      this.vz[i] *= k;
      this.vy[i] = this.vy[i] * k - G * dt;
      this.px[i] += this.vx[i] * dt;
      this.py[i] += this.vy[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      const x = this.px[i], y = this.py[i], z = this.pz[i];
      const dlx = x - this.lx[i], dlz = z - this.lz[i];
      const inLake = dlx * dlx + dlz * dlz < this.lr[i] * this.lr[i];
      // the ground under a falling blob, re-sampled every 0.2 s (crater walls)
      if (this.vy[i] < 0 && !inLake && (this.gt[i] -= dt) <= 0) {
        this.gt[i] = 0.2;
        this.gy[i] = groundAbs(ctx, x + off.x, z + off.z);
      }
      const floor = inLake ? this.ly[i] : this.gy[i];
      if ((this.vy[i] < 0 && y <= floor) || this.age[i] > this.life[i]) {
        if (this.age[i] <= this.life[i]) this.splat(i, inLake, floor);
        this.kill(i);
        continue;
      }
      i++;
    }
    // instances: stretched along the velocity, cooling from white-yellow to dull red
    const n = this.n;
    const mesh = this.mesh;
    let w = 0;
    for (let i = 0; i < n; i++) {
      if (this.age[i] < 0) continue;
      const vx = this.vx[i], vy = this.vy[i], vz = this.vz[i];
      const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (sp > 0.5) _q.setFromUnitVectors(UP, _d.set(vx / sp, vy / sp, vz / sp));
      else _q.identity();
      const s = this.size[i];
      const st = Math.min(2.4, 1 + sp * 0.035);
      _s.set(s / Math.sqrt(st), s * st, s / Math.sqrt(st));
      _p.set(this.px[i], this.py[i], this.pz[i]);
      _m.compose(_p, _q, _s);
      mesh.setMatrixAt(w, _m);
      const T = Math.max(0, 1 - this.age[i] / 7);
      const h = 0.8 + 2.6 * T * T;
      _c.setRGB(h, h * (0.18 + 0.42 * T), h * (0.04 + 0.12 * T * T));
      mesh.setColorAt(w, _c);
      w++;
    }
    mesh.count = w;
    mesh.visible = w > 0;
    if (w) {
      setUpdateRange(mesh.instanceMatrix, w * 16);
      if (mesh.instanceColor) setUpdateRange(mesh.instanceColor, w * 3);
    }
  }

  clear(): void {
    this.n = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
