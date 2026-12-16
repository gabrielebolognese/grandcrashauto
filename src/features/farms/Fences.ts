import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { FENCE_SPAN, fencePanel } from './models';

/**
 * S03 · Farm fences (pens + the long lines along the road side, 0.6–2 km per farm): ONE InstancedMesh of 4 m post-
 * and-rail panels for every farm in full detail. No colliders (they are soft): a vehicle sweeping through one, a blast
 * or a stampede (`breakNear`, C05) snaps it into flying planks (D01 debris) and it stays broken until `farms reset`.
 * Panel state is per farm, ABSOLUTE.
 */

export interface FenceSet {
  n: number;
  /** ABSOLUTE ends: x0 z0 x1 z1 per panel; y0 y1 (NaN = not on the ground yet). */
  p: Float64Array;
  y: Float64Array;
  broken: Uint8Array;
  slot: Int32Array;
  attached: boolean;
  /** ABSOLUTE bounds (sweeps / blasts skip far sets). */
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _c = new THREE.Vector3();

/** Panels along every polyline (equal parts ≤ 4.2 m). */
export function newFenceSet(polys: Float64Array[]): FenceSet {
  const p: number[] = [];
  for (const L of polys) {
    for (let k = 2; k < L.length; k += 2) {
      const ax = L[k - 2], az = L[k - 1], bx = L[k], bz = L[k + 1];
      const len = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2);
      const n = Math.max(1, Math.ceil(len / 4.2));
      for (let j = 0; j < n; j++) {
        p.push(ax + ((bx - ax) * j) / n, az + ((bz - az) * j) / n, ax + ((bx - ax) * (j + 1)) / n, az + ((bz - az) * (j + 1)) / n);
      }
    }
  }
  const n = p.length / 4;
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    minX = Math.min(minX, p[i * 4], p[i * 4 + 2]);
    maxX = Math.max(maxX, p[i * 4], p[i * 4 + 2]);
    minZ = Math.min(minZ, p[i * 4 + 1], p[i * 4 + 3]);
    maxZ = Math.max(maxZ, p[i * 4 + 1], p[i * 4 + 3]);
  }
  return {
    n, p: Float64Array.from(p), y: new Float64Array(n * 2).fill(NaN), broken: new Uint8Array(n), slot: new Int32Array(n).fill(-1),
    attached: false, minX, minZ, maxX, maxZ,
  };
}

export class Fences {
  mesh: THREE.InstancedMesh | null = null;
  private cap = 2400;
  private free: number[] = [];
  private high = 0;
  private sets: FenceSet[] = [];
  private dirty = false;
  private lastX = NaN;
  private lastZ = NaN;
  private lastY = 0;
  private offs: (() => void)[] = [];
  readonly stats = { panels: 0, broken: 0 };

  constructor(private ctx: GameContext) {}

  /** `mat` = the bales' material (same program: instanced + colour). */
  init(mat: THREE.Material): void {
    const mesh = new THREE.InstancedMesh(fencePanel(), mat, this.cap);
    mesh.name = 'farms-fences';
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 3).fill(1), 3);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.visible = false;
    mesh.userData.perfOwner = 'farms';
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    this.offs.push(
      this.ctx.events.on('damage.hit', (e) => {
        const k = e.input.kind;
        if ((k === 'explosion' || k === 'shake' || k === 'crush') && e.input.radius >= 2) this.breakNear(e.input.position, e.input.radius * 1.1, null);
      }),
    );
  }

  attach(set: FenceSet, ground: (ax: number, az: number) => number): void {
    if (set.attached || !this.mesh) return;
    set.attached = true;
    this.sets.push(set);
    for (let i = 0; i < set.n; i++) {
      if (!(set.y[i * 2] === set.y[i * 2])) {
        set.y[i * 2] = ground(set.p[i * 4], set.p[i * 4 + 1]);
        set.y[i * 2 + 1] = ground(set.p[i * 4 + 2], set.p[i * 4 + 3]);
      }
      if (set.broken[i]) continue;
      const s = this.alloc();
      set.slot[i] = s;
      this.write(set, i);
    }
    this.count();
  }

  detach(set: FenceSet): void {
    if (!set.attached) return;
    set.attached = false;
    const k = this.sets.indexOf(set);
    if (k >= 0) this.sets.splice(k, 1);
    for (let i = 0; i < set.n; i++) {
      this.release(set.slot[i]);
      set.slot[i] = -1;
    }
    this.count();
  }

  private count(): void {
    let p = 0, b = 0;
    for (const s of this.sets) {
      p += s.n;
      for (let i = 0; i < s.n; i++) b += s.broken[i];
    }
    this.stats.panels = p;
    this.stats.broken = b;
  }

  private alloc(): number {
    const m = this.mesh;
    if (!m) return -1;
    const f = this.free.pop();
    if (f !== undefined) return f;
    if (this.high >= this.cap) return -1;
    const i = this.high++;
    m.count = this.high;
    m.visible = true;
    return i;
  }

  private release(slot: number): void {
    const m = this.mesh;
    if (!m || slot < 0) return;
    (m.instanceMatrix.array as Float32Array).fill(0, slot * 16, slot * 16 + 16);
    this.free.push(slot);
    this.dirty = true;
  }

  private write(set: FenceSet, i: number): void {
    const m = this.mesh;
    const slot = set.slot[i];
    if (!m || slot < 0) return;
    const o = this.ctx.origin.offset;
    const mp = m.position;
    const x0 = set.p[i * 4], z0 = set.p[i * 4 + 1], x1 = set.p[i * 4 + 2], z1 = set.p[i * 4 + 3];
    const dx = x1 - x0, dz = z1 - z0;
    const L = Math.sqrt(dx * dx + dz * dz) || 1;
    const dy = set.y[i * 2 + 1] - set.y[i * 2];
    _e.set(0, Math.atan2(-dz, dx), Math.atan2(dy, L), 'YZX');
    _q.setFromEuler(_e);
    _p.set(x0 - o.x - mp.x, set.y[i * 2] - 0.05 - mp.y, z0 - o.z - mp.z);
    _s.set(Math.sqrt(L * L + dy * dy) / FENCE_SPAN, 1, 1);
    _m.compose(_p, _q, _s);
    _m.toArray(m.instanceMatrix.array as Float32Array, slot * 16);
    this.dirty = true;
  }

  /** Snap panel i: hide it, planks fly (`vel` = what hit it, LOCAL m/s; null = a blast from `from`). */
  private snap(set: FenceSet, i: number, vel: THREE.Vector3 | null, from: THREE.Vector3 | null): void {
    if (set.broken[i]) return;
    set.broken[i] = 1;
    this.release(set.slot[i]);
    set.slot[i] = -1;
    this.stats.broken++;
    if (!set.attached) return;
    const o = this.ctx.origin.offset;
    _c.set((set.p[i * 4] + set.p[i * 4 + 2]) / 2 - o.x, (set.y[i * 2] + set.y[i * 2 + 1]) / 2 + 0.8, (set.p[i * 4 + 1] + set.p[i * 4 + 3]) / 2 - o.z);
    if (vel) _v.copy(vel).multiplyScalar(0.7);
    else if (from) _v.subVectors(_c, from).setY(0).normalize().multiplyScalar(9).setY(5);
    else _v.set(0, 3, 0);
    const low = this.ctx.quality.level === 'low';
    try {
      this.ctx.damage?.debris.burst(_c, { count: low ? 2 : 3, size: 0.9, look: 'wood', color: 0xf4f1ea, velocity: _v, speed: 3 });
      this.ctx.events.emit('propHit', { position: _c, kind: 'fence', speed: vel ? vel.length() : 12 });
    } catch {
      /* damage / audio not ready */
    }
  }

  /** Break every panel within r of a LOCAL point (blasts, stampedes). Returns how many snapped. */
  breakNear(p: THREE.Vector3, r: number, vel: THREE.Vector3 | null): number {
    const o = this.ctx.origin.offset;
    const ax = p.x + o.x, az = p.z + o.z;
    let n = 0;
    for (const set of this.sets) {
      if (ax < set.minX - r || ax > set.maxX + r || az < set.minZ - r || az > set.maxZ + r) continue;
      for (let i = 0; i < set.n; i++) {
        if (set.broken[i]) continue;
        const d = segDist(ax, az, set.p[i * 4], set.p[i * 4 + 1], set.p[i * 4 + 2], set.p[i * 4 + 3]);
        if (d < r) {
          this.snap(set, i, vel, vel ? null : p);
          n++;
        }
      }
    }
    return n;
  }

  /** Per frame: the controlled thing sweeping through panels (≥ 7 m/s, near the ground). */
  update(dt: number): void {
    const m = this.mesh;
    if (!m) return;
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus;
    const o = ctx.origin.offset;
    if (f && this.sets.length && dt > 0) {
      const ax = f.x + o.x, az = f.z + o.z;
      const px = this.lastX, pz = this.lastZ;
      this.lastX = ax;
      this.lastZ = az;
      const vy = f.y - this.lastY;
      this.lastY = f.y;
      if (px === px) {
        const dx = ax - px, dz = az - pz;
        const step = Math.sqrt(dx * dx + dz * dz);
        const speed = step / dt;
        if (step < 60 && speed > 7) {
          for (const set of this.sets) {
            if (Math.max(ax, px) < set.minX - 3 || Math.min(ax, px) > set.maxX + 3 || Math.max(az, pz) < set.minZ - 3 || Math.min(az, pz) > set.maxZ + 3) continue;
            for (let i = 0; i < set.n; i++) {
              if (set.broken[i]) continue;
              const gy = set.y[i * 2];
              if (f.y > gy + 4.5) continue; // flying over
              if (segSegDist(px, pz, ax, az, set.p[i * 4], set.p[i * 4 + 1], set.p[i * 4 + 2], set.p[i * 4 + 3]) < 1.3) {
                _v.set(dx / dt, vy / dt, dz / dt);
                this.snap(set, i, _v, null);
              }
            }
          }
        }
      }
    }
    const mp = m.position;
    if (Math.abs(mp.x) > 4000 || Math.abs(mp.z) > 4000) {
      mp.set(0, 0, 0);
      for (const set of this.sets) for (let i = 0; i < set.n; i++) this.write(set, i);
    }
    if (this.dirty) {
      m.instanceMatrix.needsUpdate = true;
      this.dirty = false;
    }
    m.visible = this.high > this.free.length;
  }

  /** Every panel back (farms reset). */
  reset(set: FenceSet): void {
    for (let i = 0; i < set.n; i++) {
      if (!set.broken[i]) continue;
      set.broken[i] = 0;
      if (set.attached) {
        set.slot[i] = this.alloc();
        this.write(set, i);
      }
    }
    this.count();
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const set of [...this.sets]) this.detach(set);
    const m = this.mesh;
    if (m) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.mesh = null;
  }
}

function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const vx = bx - ax, vz = bz - az;
  const vv = vx * vx + vz * vz;
  const t = vv > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / vv)) : 0;
  const dx = ax + vx * t - px, dz = az + vz * t - pz;
  return Math.sqrt(dx * dx + dz * dz);
}

/** Distance between segments PQ and AB (2D). */
function segSegDist(px: number, pz: number, qx: number, qz: number, ax: number, az: number, bx: number, bz: number): number {
  // proper intersection → 0
  const d1x = qx - px, d1z = qz - pz, d2x = bx - ax, d2z = bz - az;
  const den = d1x * d2z - d1z * d2x;
  if (Math.abs(den) > 1e-9) {
    const t = ((ax - px) * d2z - (az - pz) * d2x) / den;
    const u = ((ax - px) * d1z - (az - pz) * d1x) / den;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0;
  }
  return Math.min(segDist(px, pz, ax, az, bx, bz), segDist(qx, qz, ax, az, bx, bz), segDist(ax, az, px, pz, qx, qz), segDist(bx, bz, px, pz, qx, qz));
}
