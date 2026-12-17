import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { STR, type StringKind } from './config';

const MAXP = 12;
const GRAV = -9.81;

/** One loose cable end after a snap: verlet points, point 0 = the root (pinned to a body anchor or a fixed point). */
export class Strand {
  alive = false;
  kind: StringKind = 'rope';
  n = MAXP;
  readonly p = new Float32Array(MAXP * 3);
  readonly q = new Float32Array(MAXP * 3);
  seg = 1;
  age = 0;
  /** Root: a Rapier body (handle, NaN = a fixed point) + its local anchor. */
  rootBody = NaN;
  readonly rootLocal = new THREE.Vector3();
  readonly rootFixed = new THREE.Vector3();
  /** Clothesline whip: seconds left of slicing what the tip sweeps through. */
  sweep = 0;
  sweepT = 0;
}

const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _v = new THREE.Vector3();
const _qq = new THREE.Quaternion();

/**
 * T2-N09 · the loose ends: a pool of verlet strands (Float32Array, no allocation), gravity + air drag, 2 constraint
 * passes, fading after STR.strandLife s. A clothesline's halves sweep for STR.whipSweep s: `onSweep` gets the tip
 * points (the system slices props there). LOCAL coords: `shift()` on origin shifts.
 */
export class Strands {
  readonly list: Strand[] = [];
  onSweep: ((x: number, y: number, z: number, speed: number) => void) | null = null;

  constructor(private readonly ctx: GameContext, cap: number) {
    for (let i = 0; i < cap; i++) this.list.push(new Strand());
  }

  /**
   * A new loose end from (rx, ry, rz) (the root) toward (tx, ty, tz) (the free tip), whipping back toward the root at
   * `recoil` m/s with a sideways kick. Root follows body `rootBody` (+ local) when it is a number.
   */
  spawn(kind: StringKind, rx: number, ry: number, rz: number, tx: number, ty: number, tz: number, recoil: number, rootBody: number, rootLocal: THREE.Vector3 | null, sweep: number): void {
    let s: Strand | null = null;
    let oldest: Strand | null = null;
    for (const c of this.list) {
      if (!c.alive) {
        s = c;
        break;
      }
      if (!oldest || c.age > oldest.age) oldest = c;
    }
    s = s ?? oldest;
    if (!s) return;
    const n = Math.max(3, Math.min(MAXP, this.ctx.quality.level === 'low' ? STR.strandPointsPhone : STR.strandPoints));
    s.alive = true;
    s.kind = kind;
    s.n = n;
    s.age = 0;
    s.sweep = sweep;
    s.sweepT = 0;
    s.rootBody = rootBody;
    if (rootLocal) s.rootLocal.copy(rootLocal);
    else s.rootLocal.set(0, 0, 0);
    s.rootFixed.set(rx, ry, rz);
    const dx = tx - rx, dy = ty - ry, dz = tz - rz;
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    s.seg = L / (n - 1);
    // a sideways kick perpendicular to the cable (the whip)
    let kx = -dz, kz = dx;
    const kl = Math.sqrt(kx * kx + kz * kz) || 1;
    kx /= kl;
    kz /= kl;
    const side = Math.random() < 0.5 ? -1 : 1;
    const dt = 1 / 60;
    for (let i = 0; i < n; i++) {
      const f = i / (n - 1);
      const o = i * 3;
      s.p[o] = rx + dx * f;
      s.p[o + 1] = ry + dy * f;
      s.p[o + 2] = rz + dz * f;
      // velocity: toward the root ∝ f (the tip whips hardest), + the sideways kick and a hop
      const vr = recoil * f;
      const vx = (-dx / L) * vr + kx * side * recoil * 0.35 * f * f;
      const vy = (-dy / L) * vr + recoil * 0.15 * f;
      const vz = (-dz / L) * vr + kz * side * recoil * 0.35 * f * f;
      s.q[o] = s.p[o] - vx * dt;
      s.q[o + 1] = s.p[o + 1] - vy * dt;
      s.q[o + 2] = s.p[o + 2] - vz * dt;
    }
  }

  get active(): number {
    let k = 0;
    for (const s of this.list) if (s.alive) k++;
    return k;
  }

  update(dt: number): void {
    if (dt <= 0) return;
    const h = Math.min(dt, 1 / 30);
    const world = this.ctx.physics.world;
    const drag = Math.exp(-1.2 * h);
    for (const s of this.list) {
      if (!s.alive) continue;
      s.age += dt;
      if (s.age > STR.strandLife) {
        s.alive = false;
        continue;
      }
      // root
      if (s.rootBody === s.rootBody) {
        const b = world.getRigidBody(s.rootBody);
        if (b) {
          b.translation(_t);
          b.rotation(_r);
          _qq.set(_r.x, _r.y, _r.z, _r.w);
          _v.copy(s.rootLocal).applyQuaternion(_qq);
          s.rootFixed.set(_t.x + _v.x, _t.y + _v.y, _t.z + _v.z);
        } else s.rootBody = NaN;
      }
      const P = s.p, Q = s.q, n = s.n;
      P[0] = Q[0] = s.rootFixed.x;
      P[1] = Q[1] = s.rootFixed.y;
      P[2] = Q[2] = s.rootFixed.z;
      for (let i = 1; i < n; i++) {
        const o = i * 3;
        const x = P[o], y = P[o + 1], z = P[o + 2];
        P[o] = x + (x - Q[o]) * drag;
        P[o + 1] = y + (y - Q[o + 1]) * drag + GRAV * h * h;
        P[o + 2] = z + (z - Q[o + 2]) * drag;
        Q[o] = x;
        Q[o + 1] = y;
        Q[o + 2] = z;
      }
      for (let it = 0; it < 2; it++) {
        for (let i = 1; i < n; i++) {
          const a = (i - 1) * 3, b = i * 3;
          const dx = P[b] - P[a], dy = P[b + 1] - P[a + 1], dz = P[b + 2] - P[a + 2];
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
          if (d <= s.seg) continue;
          const k = (d - s.seg) / d;
          if (i === 1) {
            P[b] -= dx * k;
            P[b + 1] -= dy * k;
            P[b + 2] -= dz * k;
          } else {
            P[a] += dx * k * 0.5;
            P[a + 1] += dy * k * 0.5;
            P[a + 2] += dz * k * 0.5;
            P[b] -= dx * k * 0.5;
            P[b + 1] -= dy * k * 0.5;
            P[b + 2] -= dz * k * 0.5;
          }
        }
      }
      // the clothesline whip: the outer half slices what it sweeps through (≈ 20 Hz)
      if (s.sweep > 0 && this.onSweep) {
        s.sweep -= dt;
        s.sweepT -= dt;
        if (s.sweepT <= 0) {
          s.sweepT = 0.05;
          for (let i = n - 1; i >= n >> 1; i -= 2) {
            const o = i * 3;
            const sp = Math.sqrt((P[o] - Q[o]) ** 2 + (P[o + 1] - Q[o + 1]) ** 2 + (P[o + 2] - Q[o + 2]) ** 2) / h;
            this.onSweep(P[o], P[o + 1], P[o + 2], sp);
          }
        }
      }
    }
  }

  shift(dx: number, dz: number): void {
    for (const s of this.list) {
      if (!s.alive) continue;
      for (let i = 0; i < s.n; i++) {
        s.p[i * 3] -= dx;
        s.p[i * 3 + 2] -= dz;
        s.q[i * 3] -= dx;
        s.q[i * 3 + 2] -= dz;
      }
      s.rootFixed.x -= dx;
      s.rootFixed.z -= dz;
    }
  }

  clear(): void {
    for (const s of this.list) s.alive = false;
  }
}
