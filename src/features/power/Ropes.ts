import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { sharedBasic } from '../../core/materials';
import { POWER } from './config';

/**
 * S11 · snapped power cables: a pool of 8-point verlet ropes (2 sub-steps, gravity, length constraints, ground clamp),
 * drawn as the three wires of a span (± 5.6 m across) in ONE LineSegments. An end stays pinned to a standing pylon's
 * arm until released; a rope with both ends free lies down and goes after `ropeLife` s. Positions LOCAL, shifted on
 * originShift (the mesh is flagged noOriginShift: vertices are rewritten every frame anyway).
 */

const N = 8;
const SEGS = N - 1;
const WIRES = 3;
const WIRE_OFF = [-5.6, 0, 5.6];
const WIRE_DY = [0, -0.9, 0];

interface Rope {
  live: boolean;
  p: Float32Array; // N × 3 current
  q: Float32Array; // N × 3 previous
  pinA: boolean;
  pinB: boolean;
  ax: number; ay: number; az: number;
  bx: number; by: number; bz: number;
  /** Across the span (unit, horizontal) for the side wires. */
  sx: number; sz: number;
  rest: number;
  freeT: number;
  age: number;
  ground: Float32Array; // cached ground per point
  gT: number;
  id: number;
}

export class Ropes {
  readonly lines: THREE.LineSegments;
  private pos: Float32Array;
  private attr: THREE.BufferAttribute;
  private ropes: Rope[] = [];
  private nextId = 1;
  private groundFn: (x: number, z: number) => number;

  constructor(private ctx: GameContext, cap: number) {
    for (let i = 0; i < cap; i++) {
      this.ropes.push({
        live: false, p: new Float32Array(N * 3), q: new Float32Array(N * 3), pinA: false, pinB: false,
        ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, sx: 0, sz: 0, rest: 1, freeT: 0, age: 0,
        ground: new Float32Array(N), gT: 0, id: 0,
      });
    }
    this.pos = new Float32Array(cap * WIRES * SEGS * 2 * 3);
    const g = new THREE.BufferGeometry();
    this.attr = new THREE.BufferAttribute(this.pos, 3);
    this.attr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.attr);
    g.setDrawRange(0, 0);
    this.lines = new THREE.LineSegments(g, sharedBasic({ color: 0x2a2d33 }));
    this.lines.frustumCulled = false;
    this.lines.userData.owner = 'power';
    this.lines.userData.noOriginShift = true;
    this.lines.name = 'power.ropes';
    this.groundFn = (x, z) => {
      try {
        return ctx.world.groundHeightAt(x, z);
      } catch {
        return -1e9;
      }
    };
  }

  get active(): number {
    let n = 0;
    for (const r of this.ropes) if (r.live) n++;
    return n;
  }

  /**
   * A snapped span from A (pinned while `pinA`) to B (LOCAL attach points). `kick` = horizontal whip direction of the
   * free end(s). Returns the rope id (0 = none: quality low / pool off).
   */
  add(ax: number, ay: number, az: number, bx: number, by: number, bz: number, pinA: boolean, pinB: boolean, kx: number, kz: number): number {
    if (this.ctx.quality.level === 'low' || POWER.ropes <= 0) return 0;
    let r: Rope | null = null;
    let oldest: Rope | null = null;
    const cap = Math.min(this.ropes.length, POWER.ropes | 0);
    for (let i = 0; i < cap; i++) {
      const c = this.ropes[i];
      if (!c.live) {
        r = c;
        break;
      }
      if (!oldest || c.age > oldest.age) oldest = c;
    }
    if (!r) r = oldest;
    if (!r) return 0;
    const dx = bx - ax, dz = bz - az;
    const L = Math.sqrt(dx * dx + (by - ay) * (by - ay) + dz * dz) || 1;
    const lh = Math.sqrt(dx * dx + dz * dz) || 1;
    r.live = true;
    r.pinA = pinA;
    r.pinB = pinB;
    r.ax = ax; r.ay = ay; r.az = az;
    r.bx = bx; r.by = by; r.bz = bz;
    r.sx = -dz / lh;
    r.sz = dx / lh;
    r.rest = (L * 1.03) / SEGS;
    r.freeT = 0;
    r.age = 0;
    r.gT = 0;
    r.id = this.nextId++;
    for (let k = 0; k < N; k++) {
      const u = k / SEGS;
      const sag = 7 * 4 * u * (1 - u);
      const x = ax + dx * u, y = ay + (by - ay) * u - sag, z = az + dz * u;
      r.p[k * 3] = x;
      r.p[k * 3 + 1] = y;
      r.p[k * 3 + 2] = z;
      // the free end whips: previous position behind the kick (verlet velocity), strongest at the free end
      const wA = pinA ? 0 : 1 - u, wB = pinB ? 0 : u;
      const w = Math.max(wA, wB) * (1 / 60);
      r.q[k * 3] = x - kx * w;
      r.q[k * 3 + 1] = y + 6 * w;
      r.q[k * 3 + 2] = z - kz * w;
    }
    return r.id;
  }

  /** The pylon at a rope end fell: let that end go (match by its LOCAL attach point). */
  releaseNear(x: number, z: number, r2 = 9): void {
    for (const r of this.ropes) {
      if (!r.live) continue;
      if (r.pinA && (r.ax - x) ** 2 + (r.az - z) ** 2 < r2) r.pinA = false;
      if (r.pinB && (r.bx - x) ** 2 + (r.bz - z) ** 2 < r2) r.pinB = false;
    }
  }

  update(dt: number): void {
    let v = 0;
    const P = this.pos;
    const h = Math.min(dt, 1 / 30) / 2;
    const g = -9.8 * h * h;
    for (const r of this.ropes) {
      if (!r.live) continue;
      r.age += dt;
      if (!r.pinA && !r.pinB) {
        r.freeT += dt;
        if (r.freeT > POWER.ropeLife) {
          r.live = false;
          continue;
        }
      }
      // ground cache every ~0.5 s
      r.gT -= dt;
      if (r.gT <= 0) {
        r.gT = 0.5;
        for (let k = 0; k < N; k++) r.ground[k] = this.groundFn(r.p[k * 3], r.p[k * 3 + 2]) + 0.15;
      }
      const p = r.p, q = r.q;
      for (let s = 0; s < 2; s++) {
        for (let k = 0; k < N; k++) {
          const i = k * 3;
          const x = p[i], y = p[i + 1], z = p[i + 2];
          p[i] += (x - q[i]) * 0.985;
          p[i + 1] += (y - q[i + 1]) * 0.985 + g;
          p[i + 2] += (z - q[i + 2]) * 0.985;
          q[i] = x;
          q[i + 1] = y;
          q[i + 2] = z;
          if (p[i + 1] < r.ground[k]) {
            p[i + 1] = r.ground[k];
            // ground friction
            q[i] = p[i] - (p[i] - q[i]) * 0.4;
            q[i + 2] = p[i + 2] - (p[i + 2] - q[i + 2]) * 0.4;
          }
        }
        if (r.pinA) {
          p[0] = r.ax; p[1] = r.ay; p[2] = r.az;
        }
        if (r.pinB) {
          const i = SEGS * 3;
          p[i] = r.bx; p[i + 1] = r.by; p[i + 2] = r.bz;
        }
        for (let it = 0; it < 3; it++) {
          for (let k = 0; k < SEGS; k++) {
            const i = k * 3, j = i + 3;
            const dx = p[j] - p[i], dy = p[j + 1] - p[i + 1], dz = p[j + 2] - p[i + 2];
            const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
            const diff = (d - r.rest) / d;
            const wi = k === 0 && r.pinA ? 0 : 1;
            const wj = k + 1 === SEGS && r.pinB ? 0 : 1;
            const tw = wi + wj;
            if (tw <= 0) continue;
            const ki = (wi / tw) * diff, kj = (wj / tw) * diff;
            p[i] += dx * ki;
            p[i + 1] += dy * ki;
            p[i + 2] += dz * ki;
            p[j] -= dx * kj;
            p[j + 1] -= dy * kj;
            p[j + 2] -= dz * kj;
          }
        }
      }
      // three wires
      for (let w = 0; w < WIRES; w++) {
        const ox = r.sx * WIRE_OFF[w], oz = r.sz * WIRE_OFF[w], oy = WIRE_DY[w];
        for (let k = 0; k < SEGS; k++) {
          const i = k * 3;
          P[v++] = p[i] + ox; P[v++] = p[i + 1] + oy; P[v++] = p[i + 2] + oz;
          P[v++] = p[i + 3] + ox; P[v++] = p[i + 4] + oy; P[v++] = p[i + 5] + oz;
        }
      }
    }
    const geo = this.lines.geometry;
    geo.setDrawRange(0, v / 3);
    this.lines.visible = v > 0;
    if (v > 0) {
      this.attr.needsUpdate = true;
    }
  }

  shift(dx: number, dz: number): void {
    for (const r of this.ropes) {
      if (!r.live) continue;
      r.ax -= dx; r.az -= dz;
      r.bx -= dx; r.bz -= dz;
      for (let k = 0; k < N; k++) {
        r.p[k * 3] -= dx;
        r.p[k * 3 + 2] -= dz;
        r.q[k * 3] -= dx;
        r.q[k * 3 + 2] -= dz;
      }
    }
  }

  clear(): void {
    for (const r of this.ropes) r.live = false;
    this.lines.geometry.setDrawRange(0, 0);
    this.lines.visible = false;
  }

  dispose(): void {
    this.lines.removeFromParent();
    this.lines.geometry.dispose();
  }
}
