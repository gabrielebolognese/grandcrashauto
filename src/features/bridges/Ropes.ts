import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';

/** Points per rope, ropes in the pool (S08 spec: 8-point verlet ropes, pooled 8; 12 points read smoother at 300 m). */
export const ROPE_N = 12;
export const ROPE_CAP = 8;
const SEGS = ROPE_N - 1;
const ITER = 10;
const LIFE = 16;
const FADE = 1.2;

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _Y = new THREE.Vector3(0, 1, 0);

/**
 * S08-b · cut suspension cables: verlet ropes (ROPE_CAP pooled, ROPE_N points each, LOCAL coordinates, shifted with the
 * floating origin) drawn as ONE InstancedMesh of thick cylinders. A rope pinned at a standing tower's saddle recoils
 * from the cut like a whip and swings down; an unpinned one (the fallen tower's half) slumps into the water. Points
 * clamp to a per-rope floor (valley / sea bed) and get water drag under the surface. Each lives LIFE s, then thins out.
 */
export class Ropes {
  readonly mesh: THREE.InstancedMesh;
  private readonly mat: THREE.MeshStandardMaterial;
  private readonly px = new Float64Array(ROPE_CAP * ROPE_N);
  private readonly py = new Float64Array(ROPE_CAP * ROPE_N);
  private readonly pz = new Float64Array(ROPE_CAP * ROPE_N);
  private readonly qx = new Float64Array(ROPE_CAP * ROPE_N);
  private readonly qy = new Float64Array(ROPE_CAP * ROPE_N);
  private readonly qz = new Float64Array(ROPE_CAP * ROPE_N);
  private readonly rest = new Float64Array(ROPE_CAP);
  private readonly floor = new Float64Array(ROPE_CAP);
  private readonly wl = new Float64Array(ROPE_CAP);
  private readonly radius = new Float32Array(ROPE_CAP);
  private readonly life = new Float32Array(ROPE_CAP);
  private readonly pinned = new Uint8Array(ROPE_CAP);
  private readonly pin = new Float64Array(ROPE_CAP * 3);
  /** splashed once (the free end hit the water) */
  private readonly wet = new Uint8Array(ROPE_CAP);
  private live = 0;
  private next = 0;
  stats = { spawned: 0 };

  constructor(private ctx: GameContext) {
    this.mat = new THREE.MeshStandardMaterial({ color: 0x3b3f48, roughness: 0.45, metalness: 0.55 });
    const geo = new THREE.CylinderGeometry(1, 1, 1, 6, 1, true);
    this.mesh = new THREE.InstancedMesh(geo, this.mat, ROPE_CAP * SEGS);
    this.mesh.name = 'bridges.ropes';
    this.mesh.userData.owner = 'bridges';
    this.mesh.userData.noOriginShift = true; // points are shifted in onOriginShift
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    this.mesh.count = 0;
    this.mesh.visible = false;
    ctx.engine.scene.add(this.mesh);
  }

  init(): void {
    try {
      warmMaterials(this.ctx, [{ material: this.mat, instanced: true, shadow: true, geometry: this.mesh.geometry }]);
    } catch {
      /* best effort */
    }
  }

  get count(): number {
    return this.live;
  }

  /**
   * A rope along the LOCAL points pts (x, y, z × ROPE_N). pinned: point 0 stays put. kick(j, out) = initial velocity
   * of point j (m/s). floor = lowest y the rope may reach, wl = water surface (NaN = dry).
   */
  spawn(pts: ArrayLike<number>, pinned: boolean, radius: number, floor: number, wl: number, kick: (j: number, out: THREE.Vector3) => void): void {
    // the oldest one is recycled when the pool is full
    let k = -1;
    for (let i = 0; i < ROPE_CAP; i++) {
      if (this.life[i] <= 0) {
        k = i;
        break;
      }
    }
    if (k < 0) {
      k = this.next;
      this.next = (this.next + 1) % ROPE_CAP;
    }
    const b = k * ROPE_N;
    let len = 0;
    const dt0 = 1 / 60;
    for (let j = 0; j < ROPE_N; j++) {
      const x = pts[j * 3], y = pts[j * 3 + 1], z = pts[j * 3 + 2];
      if (j > 0) {
        const dx = x - pts[j * 3 - 3], dy = y - pts[j * 3 - 2], dz = z - pts[j * 3 - 1];
        len += Math.sqrt(dx * dx + dy * dy + dz * dz);
      }
      kick(j, _d);
      this.px[b + j] = x;
      this.py[b + j] = y;
      this.pz[b + j] = z;
      this.qx[b + j] = x - _d.x * dt0;
      this.qy[b + j] = y - _d.y * dt0;
      this.qz[b + j] = z - _d.z * dt0;
    }
    // a cut cable under tension is a touch shorter than the sag it hung in: it pulls taut as it recoils
    this.rest[k] = (len / SEGS) * 0.985;
    this.pinned[k] = pinned ? 1 : 0;
    this.pin[k * 3] = pts[0];
    this.pin[k * 3 + 1] = pts[1];
    this.pin[k * 3 + 2] = pts[2];
    this.floor[k] = floor;
    this.wl[k] = wl;
    this.radius[k] = radius;
    this.life[k] = LIFE;
    this.wet[k] = 0;
    this.stats.spawned++;
  }

  clear(): void {
    this.life.fill(0);
    this.live = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  onOriginShift(dx: number, dz: number): void {
    for (let i = 0; i < ROPE_CAP * ROPE_N; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
      this.qx[i] -= dx;
      this.qz[i] -= dz;
    }
    for (let k = 0; k < ROPE_CAP; k++) {
      this.pin[k * 3] -= dx;
      this.pin[k * 3 + 2] -= dz;
    }
  }

  /** Game-time step (dt ≤ 1/20 per sub-step) + instance matrices. */
  update(dt: number): void {
    let live = 0;
    for (let k = 0; k < ROPE_CAP; k++) if (this.life[k] > 0) live++;
    if (!live) {
      if (this.live) this.clear();
      return;
    }
    const steps = Math.min(4, Math.max(1, Math.ceil(dt / (1 / 60))));
    const h = Math.min(dt, 0.2) / steps;
    for (let s = 0; s < steps; s++) for (let k = 0; k < ROPE_CAP; k++) if (this.life[k] > 0) this.step(k, h);
    let n = 0;
    for (let k = 0; k < ROPE_CAP; k++) {
      if (this.life[k] <= 0) continue;
      this.life[k] -= dt;
      const fade = Math.min(1, Math.max(0, this.life[k] / FADE));
      const rad = this.radius[k] * fade;
      if (rad <= 0.01) continue;
      const b = k * ROPE_N;
      for (let j = 0; j < SEGS; j++) {
        const a = b + j, c = a + 1;
        _d.set(this.px[c] - this.px[a], this.py[c] - this.py[a], this.pz[c] - this.pz[a]);
        const L = _d.length();
        if (L < 1e-4) continue;
        _p.set((this.px[a] + this.px[c]) * 0.5, (this.py[a] + this.py[c]) * 0.5, (this.pz[a] + this.pz[c]) * 0.5);
        _q.setFromUnitVectors(_Y, _d.multiplyScalar(1 / L));
        _m.compose(_p, _q, _s.set(rad, L + rad, rad));
        this.mesh.setMatrixAt(n++, _m);
      }
    }
    this.live = live;
    this.mesh.count = n;
    this.mesh.visible = n > 0;
    if (n) this.mesh.instanceMatrix.needsUpdate = true;
  }

  private step(k: number, h: number): void {
    const b = k * ROPE_N;
    const g = 9.81 * h * h;
    const wl = this.wl[k];
    const fl = this.floor[k];
    for (let j = 0; j < ROPE_N; j++) {
      const i = b + j;
      const x = this.px[i], y = this.py[i], z = this.pz[i];
      const under = wl === wl && y < wl;
      const damp = under ? 0.9 : 0.997;
      const vx = (x - this.qx[i]) * damp, vy = (y - this.qy[i]) * damp, vz = (z - this.qz[i]) * damp;
      this.qx[i] = x;
      this.qy[i] = y;
      this.qz[i] = z;
      this.px[i] = x + vx;
      this.py[i] = y + vy - (under ? g * 0.35 : g);
      this.pz[i] = z + vz;
      if (!this.wet[k] && under && j === ROPE_N - 1 && vy < -0.15) {
        this.wet[k] = 1;
        try {
          this.ctx.fx.splash?.({ position: _p.set(x, wl, z), velocity: _d.set(vx / h, vy / h, vz / h), size: 5 });
        } catch {
          /* fx */
        }
      }
    }
    const R = this.rest[k];
    const pinned = this.pinned[k] === 1;
    for (let it = 0; it < ITER; it++) {
      if (pinned) {
        this.px[b] = this.pin[k * 3];
        this.py[b] = this.pin[k * 3 + 1];
        this.pz[b] = this.pin[k * 3 + 2];
      }
      for (let j = 0; j < SEGS; j++) {
        const a = b + j, c = a + 1;
        const dx = this.px[c] - this.px[a], dy = this.py[c] - this.py[a], dz = this.pz[c] - this.pz[a];
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
        const diff = (d - R) / d;
        // the pinned end moves nothing; else half each
        const wa = pinned && j === 0 ? 0 : 0.5;
        const wc = pinned && j === 0 ? 1 : 0.5;
        this.px[a] += dx * diff * wa;
        this.py[a] += dy * diff * wa;
        this.pz[a] += dz * diff * wa;
        this.px[c] -= dx * diff * wc;
        this.py[c] -= dy * diff * wc;
        this.pz[c] -= dz * diff * wc;
      }
    }
    // the valley / sea bed: rest on it with friction
    for (let j = 0; j < ROPE_N; j++) {
      const i = b + j;
      if (this.py[i] < fl) {
        this.py[i] = fl;
        this.qy[i] = fl;
        this.qx[i] = this.px[i] - (this.px[i] - this.qx[i]) * 0.5;
        this.qz[i] = this.pz[i] - (this.pz[i] - this.qz[i]) * 0.5;
      }
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
