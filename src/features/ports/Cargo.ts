import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { setUpdateRange } from '../../core/nogc';
import { PORTS } from './config';
import type { PortKit } from './kit';
import { ballGeo, duckGeo, plankGeo, sneakerGeo, tvGeo } from './models';

/**
 * T5-N03 · Cargo spills: a burst container dumps what's inside. One InstancedMesh per kind (1 draw each, only while
 * used), analytic particles: gravity, drag, ground bounce (`world.groundHeightAt`, sampled sparingly), water float +
 * bob + wind drift. Rubber ducks float FOREVER (the oldest are recycled), balls bounce across the yard, sneakers and
 * planks drift a while then sink, TVs spark when they land. LOCAL positions, shifted on originShift.
 */

export const KINDS = ['ducks', 'balls', 'sneakers', 'planks', 'tvs'] as const;
export type SpillKind = (typeof KINDS)[number];

const FREE = 0, FLY = 1, REST = 2, FLOAT = 3, SINK = 4;
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _c = new THREE.Color();

const BALL_COLORS = [0xff4d6d, 0x3fa7ff, 0xffd43b, 0x51cf66, 0xff922b, 0xcc5de8, 0xffffff];
const SHOE_COLORS = [0xff4d6d, 0xffffff, 0x222222, 0x3fa7ff, 0x51cf66, 0xffd43b, 0xf783ac, 0x845ef7];
const WOOD = [0xe9c79a, 0xd8b07c, 0xf2dcb5, 0xc99a63];
const TV = [0x2a2c30, 0x3a3d44, 0xb9c0c7];

class KindPool {
  readonly mesh: THREE.InstancedMesh;
  readonly cap: number;
  hi = 0;
  next = 0;
  live = 0;
  readonly px: Float32Array;
  readonly py: Float32Array;
  readonly pz: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly vz: Float32Array;
  readonly yaw: Float32Array;
  readonly roll: Float32Array;
  readonly spin: Float32Array;
  readonly st: Uint8Array;
  readonly t: Float32Array;
  readonly gy: Float32Array;
  readonly gx: Float32Array;
  readonly gz: Float32Array;
  readonly scale: number;
  dirtyLo = 1e9;
  dirtyHi = -1;

  constructor(readonly kind: SpillKind, geo: THREE.BufferGeometry, mat: THREE.Material, cap: number, scene: THREE.Scene) {
    this.cap = cap;
    this.mesh = new THREE.InstancedMesh(geo, mat, cap);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = kind === 'planks' || kind === 'tvs';
    this.mesh.userData.owner = 'ports';
    this.mesh.userData.noOriginShift = true;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.setColorAt(0, _c.setHex(0xffffff));
    scene.add(this.mesh);
    const F = () => new Float32Array(cap);
    this.px = F();
    this.py = F();
    this.pz = F();
    this.vx = F();
    this.vy = F();
    this.vz = F();
    this.yaw = F();
    this.roll = F();
    this.spin = F();
    this.st = new Uint8Array(cap);
    this.t = F();
    this.gy = F();
    this.gx = F();
    this.gz = F();
    this.scale = kind === 'ducks' ? 1.15 : 1;
  }

  write(i: number): void {
    const e = this.mesh.instanceMatrix.array as Float32Array;
    const o = i * 16;
    const a = this.yaw[i], b = this.roll[i], s = this.scale;
    const ca = Math.cos(a) * s, sa = Math.sin(a) * s, cb = Math.cos(b), sb = Math.sin(b);
    e[o] = ca;
    e[o + 1] = 0;
    e[o + 2] = -sa;
    e[o + 3] = 0;
    e[o + 4] = sa * sb;
    e[o + 5] = cb * s;
    e[o + 6] = ca * sb;
    e[o + 7] = 0;
    e[o + 8] = sa * cb;
    e[o + 9] = -sb * s;
    e[o + 10] = ca * cb;
    e[o + 11] = 0;
    e[o + 12] = this.px[i];
    e[o + 13] = this.py[i];
    e[o + 14] = this.pz[i];
    e[o + 15] = 1;
    if (i < this.dirtyLo) this.dirtyLo = i;
    if (i > this.dirtyHi) this.dirtyHi = i;
  }

  hide(i: number): void {
    const e = this.mesh.instanceMatrix.array as Float32Array;
    e.fill(0, i * 16, i * 16 + 16);
    if (i < this.dirtyLo) this.dirtyLo = i;
    if (i > this.dirtyHi) this.dirtyHi = i;
  }

  flush(): void {
    if (this.dirtyHi < 0) return;
    const a = this.mesh.instanceMatrix;
    setUpdateRange(a, (this.dirtyHi - this.dirtyLo + 1) * 16, this.dirtyLo * 16);
    a.needsUpdate = true;
    this.dirtyLo = 1e9;
    this.dirtyHi = -1;
  }
}

export class Cargo {
  private pools = new Map<SpillKind, KindPool>();
  private geos: THREE.BufferGeometry[] = [];
  private frame = 0;
  private time = 0;
  private sparkBudget = 0;
  readonly stats = { spills: 0, ducks: 0, floating: 0 };
  onSqueak: ((p: THREE.Vector3, n: number) => void) | null = null;

  constructor(private ctx: GameContext, private kit: PortKit) {}

  private pool(kind: SpillKind): KindPool {
    let p = this.pools.get(kind);
    if (p) return p;
    const geo = kind === 'ducks' ? duckGeo() : kind === 'balls' ? ballGeo() : kind === 'sneakers' ? sneakerGeo() : kind === 'planks' ? plankGeo() : tvGeo();
    this.geos.push(geo);
    const cap = Math.max(64, Math.round(PORTS.cargoCap[kind] * (this.ctx.quality.isMobile ? 0.5 : 1)));
    p = new KindPool(kind, geo, this.kit.mat, cap, this.ctx.engine.scene);
    this.pools.set(kind, p);
    return p;
  }

  /** Spill `n` items of a kind out of a burst box at LOCAL p with the box's velocity v. */
  spill(kind: SpillKind, p: THREE.Vector3, v: THREE.Vector3, n = PORTS.spill[kind]): void {
    const P = this.pool(kind);
    n = Math.min(n, Math.round(P.cap * 0.6));
    if (this.ctx.quality.isMobile) n = Math.ceil(n * 0.5);
    const g = this.ctx.world.groundHeightAt(p.x, p.z);
    for (let k = 0; k < n; k++) {
      const i = P.next;
      P.next = (P.next + 1) % P.cap;
      if (P.st[i] === FREE) P.live++;
      if (i >= P.hi) P.hi = i + 1;
      const a = Math.random() * Math.PI * 2;
      const r = Math.random();
      const out = kind === 'balls' ? 7 : kind === 'planks' ? 4 : 5.5;
      P.px[i] = p.x + (Math.random() - 0.5) * 2.4;
      P.py[i] = p.y + (Math.random() - 0.3) * 2;
      P.pz[i] = p.z + (Math.random() - 0.5) * 2.4;
      P.vx[i] = v.x * 0.6 + Math.cos(a) * out * (0.3 + r);
      P.vy[i] = Math.max(0, v.y * 0.5) + 2 + Math.random() * (kind === 'balls' ? 9 : 6);
      P.vz[i] = v.z * 0.6 + Math.sin(a) * out * (0.3 + r);
      P.yaw[i] = a;
      P.roll[i] = Math.random() * 6;
      P.spin[i] = (Math.random() - 0.5) * 12;
      P.st[i] = FLY;
      P.t[i] = 0;
      P.gy[i] = g;
      P.gx[i] = p.x;
      P.gz[i] = p.z;
      const pal = kind === 'balls' ? BALL_COLORS : kind === 'sneakers' ? SHOE_COLORS : kind === 'planks' ? WOOD : kind === 'tvs' ? TV : null;
      if (pal) P.mesh.setColorAt(i, _c.setHex(pal[Math.floor(Math.random() * pal.length)]));
      else P.mesh.setColorAt(i, _c.setRGB(1, 0.98 - Math.random() * 0.05, 0.92 + Math.random() * 0.08));
      P.write(i);
    }
    if (P.mesh.instanceColor) {
      P.mesh.instanceColor.needsUpdate = true;
    }
    P.mesh.count = P.hi;
    this.stats.spills++;
    if (kind === 'ducks') this.onSqueak?.(p, 10);
  }

  update(dt: number): void {
    if (!this.pools.size || dt <= 0) return;
    this.frame++;
    this.sparkBudget = Math.min(8, this.sparkBudget + dt * 10);
    const wind = (this.ctx.env as unknown as { wind?: THREE.Vector3 }).wind;
    const wx = wind ? wind.x * 0.05 : 0.15, wz = wind ? wind.z * 0.05 : 0.08;
    let samples = 60;
    const world = this.ctx.world;
    this.time += dt;
    const time = this.time;
    let floating = 0;
    let ducks = 0;
    for (const P of this.pools.values()) {
      const kind = P.kind;
      const bounce = kind === 'balls' ? 0.72 : kind === 'ducks' ? 0.35 : 0.18;
      const drag = kind === 'planks' ? 0.6 : kind === 'balls' ? 0.12 : 0.25;
      const quarter = Math.ceil(P.hi / 4);
      const q0 = (this.frame % 4) * quarter, q1 = q0 + quarter;
      for (let i = 0; i < P.hi; i++) {
        const st = P.st[i];
        if (st === FREE || st === REST) continue;
        if (st === FLY) {
          P.t[i] += dt;
          P.vy[i] -= 9.81 * dt;
          const k = 1 - drag * dt;
          P.vx[i] *= k;
          P.vz[i] *= k;
          P.px[i] += P.vx[i] * dt;
          P.py[i] += P.vy[i] * dt;
          P.pz[i] += P.vz[i] * dt;
          P.roll[i] += P.spin[i] * dt;
          P.yaw[i] += P.spin[i] * dt * 0.3;
          const dx = P.px[i] - P.gx[i], dz = P.pz[i] - P.gz[i];
          if (dx * dx + dz * dz > 9 && samples > 0) {
            samples--;
            P.gy[i] = world.groundHeightAt(P.px[i], P.pz[i]);
            P.gx[i] = P.px[i];
            P.gz[i] = P.pz[i];
          }
          const gy = P.gy[i];
          if (gy < -0.3 && P.py[i] <= 0) {
            // splash down: float
            P.py[i] = 0;
            P.st[i] = FLOAT;
            P.t[i] = 0;
            P.vx[i] *= 0.3;
            P.vz[i] *= 0.3;
            P.roll[i] = kind === 'ducks' ? 0 : P.roll[i] % 0.5;
          } else if (P.py[i] <= gy) {
            P.py[i] = gy;
            if (kind === 'tvs' && P.t[i] < 9 && P.spin[i] !== 0 && this.sparkBudget >= 1) {
              this.sparkBudget--;
              this.ctx.fx.sparks(_p.set(P.px[i], gy + 0.3, P.pz[i]), UP, 0.7);
            }
            if (Math.abs(P.vy[i]) > 1.6) {
              P.vy[i] = -P.vy[i] * bounce;
              P.vx[i] *= 0.7;
              P.vz[i] *= 0.7;
              P.spin[i] *= 0.6;
            } else {
              P.vy[i] = 0;
              const f = 1 - Math.min(1, (kind === 'balls' ? 0.8 : 4) * dt);
              P.vx[i] *= f;
              P.vz[i] *= f;
              P.spin[i] = 0;
              if (kind !== 'balls') P.roll[i] = kind === 'ducks' ? 0 : kind === 'planks' || kind === 'tvs' ? Math.PI / 2 : 0;
              if (P.vx[i] * P.vx[i] + P.vz[i] * P.vz[i] < 0.04 || P.t[i] > 10) {
                P.st[i] = REST;
                if (kind === 'tvs') P.roll[i] = -Math.PI / 2;
              }
            }
          }
          P.write(i);
          continue;
        }
        if (st === FLOAT) {
          floating++;
          P.t[i] += dt;
          if (i < q0 || i >= q1) continue;
          const kdt = dt * 4;
          P.px[i] += (wx + P.vx[i]) * kdt;
          P.pz[i] += (wz + P.vz[i]) * kdt;
          P.vx[i] *= 1 - Math.min(1, 0.5 * kdt);
          P.vz[i] *= 1 - Math.min(1, 0.5 * kdt);
          const ph = i * 1.37;
          P.py[i] = 0.06 * Math.sin(time * 1.7 + ph) + 0.02;
          P.roll[i] = (kind === 'ducks' ? 0.12 : 0.05) * Math.sin(time * 1.3 + ph);
          P.yaw[i] += 0.05 * kdt * Math.sin(ph);
          // drifting ashore: rest on the beach
          if ((i & 31) === (this.frame & 31) && samples > 0) {
            samples--;
            const g = world.groundHeightAt(P.px[i], P.pz[i]);
            if (g > 0.05) {
              P.py[i] = g;
              P.st[i] = REST;
            }
          }
          if (kind !== 'ducks' && kind !== 'balls' && P.t[i] > (kind === 'tvs' ? 3 : 30)) P.st[i] = SINK;
          P.write(i);
          continue;
        }
        if (st === SINK) {
          P.py[i] -= dt * 0.5;
          if (P.py[i] < -4) {
            P.st[i] = FREE;
            P.live--;
            P.hide(i);
          } else P.write(i);
        }
      }
      if (kind === 'ducks') ducks = P.live;
      P.flush();
    }
    this.stats.floating = floating;
    this.stats.ducks = ducks;
  }

  originShift(dx: number, dz: number): void {
    for (const P of this.pools.values()) {
      for (let i = 0; i < P.hi; i++) {
        if (P.st[i] === FREE) continue;
        P.px[i] -= dx;
        P.pz[i] -= dz;
        P.gx[i] -= dx;
        P.gz[i] -= dz;
        P.write(i);
      }
      P.flush();
    }
  }

  clear(): void {
    for (const P of this.pools.values()) {
      P.st.fill(FREE);
      P.hi = P.next = P.live = 0;
      P.mesh.count = 0;
    }
  }

  dispose(): void {
    for (const P of this.pools.values()) {
      P.mesh.removeFromParent();
      P.mesh.dispose();
    }
    this.pools.clear();
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
  }
}
