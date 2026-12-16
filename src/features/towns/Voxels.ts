import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';

/**
 * S05-b · voxel towns: a building that dies POPS INTO CUBES. ONE InstancedMesh of unit cubes for every town (cap by
 * quality): each pop samples the shell of the building's boxes on a cube grid, the cubes fly off the hit point with a
 * push along the hit direction, tumble, bounce on the ground (floor sampled once per cube on its way down), come to
 * rest lying flat, then shrink away. Positions are ABSOLUTE (Float64 x / z): origin shifts never touch them; matrices
 * are written relative to the current offset every frame while any cube lives (the mesh is `noOriginShift`).
 */

const CAP = 1800;
const GRAV = 17; // a little more than g: snappier toy physics
const HALF_PI = Math.PI / 2;

/** A volume to pop (ABSOLUTE centre x / z, base y, size, yaw) with its colours. */
export interface PopBox {
  x: number;
  z: number;
  y: number;
  w: number;
  h: number;
  d: number;
  yaw: number;
  color: number;
  /** Top layer colour (roof) or −1 = walls. */
  top: number;
  /** Window / door blocks (a share of the side cubes) or −1. */
  accent: number;
}

/** The hit that popped it: ABSOLUTE point, unit push direction (0 = radial only), power 0..1. */
export interface PopHit {
  x: number;
  y: number;
  z: number;
  dx: number;
  dy: number;
  dz: number;
  power: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'XYZ');
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();

export class TownVoxels {
  mesh: THREE.InstancedMesh | null = null;
  material: THREE.MeshStandardMaterial | null = null;
  /** Live cubes (compact: 0..n−1). */
  n = 0;
  pops = 0;
  private readonly x = new Float64Array(CAP);
  private readonly z = new Float64Array(CAP);
  private readonly y = new Float32Array(CAP);
  private readonly vx = new Float32Array(CAP);
  private readonly vy = new Float32Array(CAP);
  private readonly vz = new Float32Array(CAP);
  private readonly rx = new Float32Array(CAP);
  private readonly ry = new Float32Array(CAP);
  private readonly rz = new Float32Array(CAP);
  private readonly wx = new Float32Array(CAP);
  private readonly wy = new Float32Array(CAP);
  private readonly wz = new Float32Array(CAP);
  private readonly s = new Float32Array(CAP);
  /** Spawn ground (m) and the sampled floor under the cube (NaN until it comes down). */
  private readonly gy = new Float32Array(CAP);
  private readonly floor = new Float32Array(CAP);
  private readonly life = new Float32Array(CAP);
  private readonly rest = new Uint8Array(CAP);
  private col: Float32Array = new Float32Array(CAP * 3);
  private colDirty = false;

  constructor(private ctx: GameContext) {}

  init(): void {
    const g = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.78, metalness: 0.02 });
    mat.name = 'towns-voxels';
    const m = new THREE.InstancedMesh(g, mat, CAP);
    m.instanceColor = new THREE.InstancedBufferAttribute(this.col, 3);
    m.instanceColor.setUsage(THREE.DynamicDrawUsage);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.name = 'towns-voxels';
    m.count = 0;
    m.visible = false;
    m.frustumCulled = false;
    m.castShadow = true;
    m.receiveShadow = true;
    m.matrixAutoUpdate = false;
    m.userData.noOriginShift = true;
    m.userData.perfOwner = 'towns';
    this.ctx.engine.scene.add(m);
    this.mesh = m;
    this.material = mat;
  }

  /** Cubes per pop by quality (the whole cap is shared by every town). */
  private budget(): number {
    const q = this.ctx.quality.level;
    return q === 'low' ? 46 : q === 'high' ? 190 : 120;
  }

  /**
   * Pop a building: `boxes` (the facade box first, then roof cubes / extras) sampled on one cube grid (shell only), so
   * the whole thing comes apart in ~budget cubes whatever its size. `gy` = ground at the lot.
   */
  pop(boxes: readonly PopBox[], hit: PopHit, gy: number): number {
    if (!this.mesh || !boxes.length) return 0;
    // shell area → cube edge for the budget
    let area = 0;
    for (const b of boxes) area += 2 * (b.w * b.h + b.h * b.d + b.w * b.d);
    const want = this.budget();
    const edge = Math.max(0.7, Math.min(2.8, Math.sqrt(area / want)));
    // full? the oldest resting cubes fade out fast to make room
    if (this.n + want > CAP) for (let i = 0; i < this.n; i++) if (this.rest[i] && this.life[i] > 0.6) this.life[i] = 0.6;
    let made = 0;
    for (let k = 0; k < boxes.length; k++) made += this.shell(boxes[k], edge, hit, gy, k === 0);
    if (made) {
      this.pops++;
      this.colDirty = true;
      if (this.mesh) this.mesh.visible = true;
    }
    return made;
  }

  /** A few cubes knocked off the wall at a hit (bullets, light bumps). ABSOLUTE point, outward normal (nx, nz). */
  chip(x: number, y: number, z: number, nx: number, nz: number, color: number, count: number, gy: number): void {
    if (!this.mesh) return;
    for (let k = 0; k < count && this.n < CAP; k++) {
      const i = this.n++;
      const e = 0.35 + Math.random() * 0.35;
      this.spawn(i, x + (Math.random() - 0.5) * 0.8, y + (Math.random() - 0.5) * 0.8, z + (Math.random() - 0.5) * 0.8, e, gy);
      const sp = 2.5 + Math.random() * 3;
      this.vx[i] = nx * sp + (Math.random() - 0.5) * 2.5;
      this.vy[i] = 1.5 + Math.random() * 3;
      this.vz[i] = nz * sp + (Math.random() - 0.5) * 2.5;
      this.life[i] = 3 + Math.random() * 2;
      this.paint(i, color, 0.12);
    }
    this.colDirty = true;
    this.mesh.visible = this.n > 0;
  }

  private shell(b: PopBox, edge: number, hit: PopHit, gy: number, main: boolean): number {
    const nx = Math.max(1, Math.round(b.w / edge)), ny = Math.max(1, Math.round(b.h / edge)), nz = Math.max(1, Math.round(b.d / edge));
    const cw = b.w / nx, ch = b.h / ny, cd = b.d / nz;
    const e = Math.min(cw, ch, cd) * 0.97;
    const c = Math.cos(b.yaw), sn = Math.sin(b.yaw);
    let made = 0;
    for (let j = 0; j < ny; j++) {
      for (let ix = 0; ix < nx; ix++) {
        for (let iz = 0; iz < nz; iz++) {
          const side = ix === 0 || ix === nx - 1 || iz === 0 || iz === nz - 1;
          if (!side && j !== ny - 1 && j !== 0) continue; // hollow inside
          if (!side && j === 0 && ny > 1) continue; // no floor layer (it sits in the ground)
          if (this.n >= CAP) return made;
          const i = this.n++;
          // local cell centre → world (yaw: local X = (c, −sn), local Z = (sn, c))
          const lx = -b.w / 2 + (ix + 0.5) * cw, lz = -b.d / 2 + (iz + 0.5) * cd;
          const wx = b.x + c * lx + sn * lz, wz = b.z - sn * lx + c * lz;
          const wy = b.y + (j + 0.5) * ch;
          this.spawn(i, wx, wy, wz, e, gy);
          this.ry[i] = b.yaw;
          // fly off the hit point (falls off with distance), a push along the hit, up-bias
          let rx = wx - hit.x, ry = wy - hit.y, rz = wz - hit.z;
          const dist = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
          rx /= dist;
          ry /= dist;
          rz /= dist;
          const near = Math.max(0, 1 - dist / 14);
          const sp = (2.5 + 9 * hit.power) / (1 + dist * 0.07) + Math.random() * 2.2;
          const push = hit.power * 9 * near;
          this.vx[i] = rx * sp + hit.dx * push + (Math.random() - 0.5) * 1.6;
          this.vy[i] = Math.max(0, ry) * sp * 0.6 + hit.dy * push + 1.5 + Math.random() * (2 + 4 * hit.power);
          this.vz[i] = rz * sp + hit.dz * push + (Math.random() - 0.5) * 1.6;
          const spin = 3 + 9 * hit.power;
          this.wx[i] = (Math.random() - 0.5) * spin;
          this.wy[i] = (Math.random() - 0.5) * spin;
          this.wz[i] = (Math.random() - 0.5) * spin;
          this.life[i] = 6.5 + Math.random() * 3.5;
          // colours: walls (jittered), the top layer in the roof colour, a share of window / door blocks on the sides
          let col = b.color;
          if (j === ny - 1 && b.top >= 0) col = b.top;
          else if (main && side && b.accent >= 0 && j < ny - 1 && Math.random() < 0.14) col = b.accent;
          this.paint(i, col, 0.1);
          made++;
        }
      }
    }
    return made;
  }

  private spawn(i: number, x: number, y: number, z: number, e: number, gy: number): void {
    this.x[i] = x;
    this.y[i] = y;
    this.z[i] = z;
    this.s[i] = e;
    this.rx[i] = 0;
    this.ry[i] = 0;
    this.rz[i] = 0;
    this.wx[i] = this.wy[i] = this.wz[i] = 0;
    this.gy[i] = gy;
    this.floor[i] = NaN;
    this.rest[i] = 0;
  }

  private paint(i: number, hex: number, jitter: number): void {
    _c.setHex(hex);
    const k = 1 + (Math.random() - 0.5) * 2 * jitter;
    this.col[i * 3] = _c.r * k;
    this.col[i * 3 + 1] = _c.g * k;
    this.col[i * 3 + 2] = _c.b * k;
  }

  /** Move cube j into slot i (swap-remove). */
  private move(i: number, j: number): void {
    this.x[i] = this.x[j];
    this.y[i] = this.y[j];
    this.z[i] = this.z[j];
    this.vx[i] = this.vx[j];
    this.vy[i] = this.vy[j];
    this.vz[i] = this.vz[j];
    this.rx[i] = this.rx[j];
    this.ry[i] = this.ry[j];
    this.rz[i] = this.rz[j];
    this.wx[i] = this.wx[j];
    this.wy[i] = this.wy[j];
    this.wz[i] = this.wz[j];
    this.s[i] = this.s[j];
    this.gy[i] = this.gy[j];
    this.floor[i] = this.floor[j];
    this.life[i] = this.life[j];
    this.rest[i] = this.rest[j];
    this.col[i * 3] = this.col[j * 3];
    this.col[i * 3 + 1] = this.col[j * 3 + 1];
    this.col[i * 3 + 2] = this.col[j * 3 + 2];
  }

  update(dt: number, offX: number, offZ: number): void {
    const m = this.mesh;
    if (!m || this.n === 0) return;
    const w = this.ctx.world;
    const M = m.instanceMatrix.array as Float32Array;
    const h = Math.min(dt, 1 / 20);
    let i = 0;
    while (i < this.n) {
      this.life[i] -= dt;
      if (this.life[i] <= 0) {
        const last = --this.n;
        if (i !== last) this.move(i, last);
        this.colDirty = true;
        continue;
      }
      if (!this.rest[i]) {
        this.vy[i] -= GRAV * h;
        this.x[i] += this.vx[i] * h;
        this.y[i] += this.vy[i] * h;
        this.z[i] += this.vz[i] * h;
        this.rx[i] += this.wx[i] * h;
        this.ry[i] += this.wy[i] * h;
        this.rz[i] += this.wz[i] * h;
        // the ground under it, sampled once on the way down (town pads are level: the spawn ground is close)
        if (this.floor[i] !== this.floor[i] && this.vy[i] < 0 && this.y[i] < this.gy[i] + 7) {
          let f = this.gy[i];
          try {
            const g = w?.groundHeightAt(this.x[i] - offX, this.z[i] - offZ);
            if (g !== undefined && Number.isFinite(g) && Math.abs(g - f) < 25) f = g;
          } catch {
            /* world not ready */
          }
          this.floor[i] = f + 0.12;
        }
        const fl = (this.floor[i] === this.floor[i] ? this.floor[i] : this.gy[i]) + this.s[i] * 0.5;
        if (this.y[i] < fl) {
          this.y[i] = fl;
          if (this.vy[i] < -2.6) {
            // bounce: lose most of it, spin slows
            this.vy[i] = -this.vy[i] * 0.3;
            this.vx[i] *= 0.6;
            this.vz[i] *= 0.6;
            this.wx[i] *= 0.5;
            this.wy[i] *= 0.5;
            this.wz[i] *= 0.5;
          } else {
            this.vy[i] = 0;
            const f = Math.max(0, 1 - 7 * h);
            this.vx[i] *= f;
            this.vz[i] *= f;
            this.wx[i] *= f;
            this.wy[i] *= f;
            this.wz[i] *= f;
            if (this.vx[i] * this.vx[i] + this.vz[i] * this.vz[i] < 0.2) {
              // settle lying flat on a face
              this.rest[i] = 1;
              this.rx[i] = Math.round(this.rx[i] / HALF_PI) * HALF_PI;
              this.rz[i] = Math.round(this.rz[i] / HALF_PI) * HALF_PI;
            }
          }
        }
      }
      const k = this.s[i] * (this.life[i] < 0.8 ? this.life[i] / 0.8 : 1);
      _e.set(this.rx[i], this.ry[i], this.rz[i], 'XYZ');
      _q.setFromEuler(_e);
      _m.compose(_p.set(this.x[i] - offX, this.y[i], this.z[i] - offZ), _q, _s.set(k, k, k));
      _m.toArray(M, i * 16);
      i++;
    }
    m.count = this.n;
    m.visible = this.n > 0;
    if (this.n > 0) {
      setUpdateRange(m.instanceMatrix, this.n * 16);
      m.instanceMatrix.needsUpdate = true;
      if (this.colDirty && m.instanceColor) {
        setUpdateRange(m.instanceColor, this.n * 3);
        m.instanceColor.needsUpdate = true;
      }
    }
    this.colDirty = false;
  }

  clear(): void {
    this.n = 0;
    if (this.mesh) {
      this.mesh.count = 0;
      this.mesh.visible = false;
    }
  }

  dispose(): void {
    const m = this.mesh;
    if (m) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.material?.dispose();
    this.mesh = null;
    this.n = 0;
  }
}
