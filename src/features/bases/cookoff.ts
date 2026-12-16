import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Weapons } from '../weapons/Weapons';
import type { Tracers } from '../weapons/Tracers';
import { BASES } from './config';

/**
 * S09 · ammo dump cook-off: for `cook.seconds` a burning dump sprays tracer bursts in every direction (4–8 bursts / s,
 * drawn into X03's tracer draw call: 0 extra draws), lobs a mortar shell every 0.8 s (ballistic, lands 80–600 m away
 * as a small F01 blast = D01 radius 12 m), pops now and then, and burns; then `onFinal` (the base's big blast).
 * Everything is kept in ABSOLUTE coordinates (no originShift handling); explosions ≤ 2 / s across all cook-offs.
 */

export interface CookSource {
  /** ABSOLUTE top of the dump. */
  ax: number;
  ay: number;
  az: number;
  t: number;
  burstT: number;
  mortarT: number;
  popT: number;
  /** The blast owner (D01 sourceRef: its own blasts don't re-hit it). */
  ref: unknown;
  onFinal: () => void;
  done: boolean;
}

const TCAP = 160;
const MCAP = 24;
const G = 9.81;
const _v = new THREE.Vector3();

export class CookOff {
  readonly fires: CookSource[] = [];
  // tracers: x y z vx vy vz life max
  private tr = new Float64Array(TCAP * 8);
  private tn = 0;
  private tHead = 0;
  // mortars: x y z vx vy vz ground (y of the pad, ABSOLUTE) live
  private mo = new Float64Array(MCAP * 8);
  private mRef: unknown[] = new Array(MCAP).fill(null);
  /** Explosion tokens (≤ 2 / s). */
  private tokens = 2;
  private offRender: (() => void) | null = null;
  shells = 0;
  impacts = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    const w = this.ctx.weapons as Weapons | undefined;
    this.offRender = w?.addRenderHook?.((T) => this.render(T)) ?? null;
  }

  get active(): number {
    let n = 0;
    for (const f of this.fires) if (!f.done) n++;
    return n;
  }

  start(ax: number, ay: number, az: number, ref: unknown, onFinal: () => void): CookSource {
    const f: CookSource = { ax, ay, az, t: 0, burstT: 0, mortarT: 0.6, popT: 1.2, ref, onFinal, done: false };
    this.fires.push(f);
    const o = this.ctx.origin.offset;
    try {
      this.ctx.fx.fuelFire?.({ position: _v.set(ax - o.x, ay - 2.5, az - o.z), size: 6, duration: BASES.cook.seconds + 8, onWater: false });
    } catch {
      /* fx */
    }
    return f;
  }

  /** Stop the cook-offs of `ref` (base reset / unload). */
  cancel(ref: unknown): void {
    for (const f of this.fires) if (f.ref === ref) f.done = true;
    for (let k = 0; k < MCAP; k++) if (this.mRef[k] === ref) this.mo[k * 8 + 7] = 0;
  }

  update(dt: number): void {
    if (dt <= 0) return;
    this.tokens = Math.min(2, this.tokens + dt * 2);
    const C = BASES.cook;
    const low = this.ctx.quality.level === 'low' || this.ctx.quality.isMobile;
    for (let i = this.fires.length - 1; i >= 0; i--) {
      const f = this.fires[i];
      if (f.done) {
        this.fires.splice(i, 1);
        continue;
      }
      f.t += dt;
      // tracer bursts
      f.burstT -= dt;
      while (f.burstT <= 0) {
        const rate = C.bursts[0] + Math.random() * (C.bursts[1] - C.bursts[0]);
        f.burstT += 1 / (rate * (low ? C.lowTracers : 1));
        const n = Math.round(C.rounds[0] + Math.random() * (C.rounds[1] - C.rounds[0]));
        const az0 = Math.random() * Math.PI * 2;
        const el0 = 0.15 + Math.random() * 1.1;
        for (let k = 0; k < n; k++) this.tracer(f.ax, f.ay + 1 + Math.random() * 2, f.az, az0 + (Math.random() - 0.5) * 0.5, el0 + (Math.random() - 0.5) * 0.3, 140 + Math.random() * 120);
      }
      // mortar shells
      f.mortarT -= dt;
      if (f.mortarT <= 0) {
        f.mortarT += C.mortarEvery * (0.75 + Math.random() * 0.5);
        this.mortar(f);
      }
      // pops at the dump (small blasts, budgeted)
      f.popT -= dt;
      if (f.popT <= 0) {
        f.popT = 1.1 + Math.random() * 1.4;
        if (this.tokens >= 1.5) {
          this.tokens -= 1;
          const o = this.ctx.origin.offset;
          this.boom(_v.set(f.ax - o.x + (Math.random() - 0.5) * 10, f.ay - 1, f.az - o.z + (Math.random() - 0.5) * 10), 'small', 6, 3, false, f.ref);
        }
      }
      if (f.t >= C.seconds) {
        f.done = true;
        this.fires.splice(i, 1);
        try {
          f.onFinal();
        } catch (err) {
          console.error('[bases] final blast', err);
        }
      }
    }
    // tracers
    const T = this.tr;
    for (let k = 0; k < TCAP; k++) {
      const b = k * 8;
      if (T[b + 6] <= 0) continue;
      T[b + 6] -= dt;
      T[b + 4] -= G * 0.5 * dt;
      T[b] += T[b + 3] * dt;
      T[b + 1] += T[b + 4] * dt;
      T[b + 2] += T[b + 5] * dt;
    }
    // mortars
    const M = this.mo;
    for (let k = 0; k < MCAP; k++) {
      const b = k * 8;
      if (M[b + 7] <= 0) continue;
      M[b + 4] -= G * dt;
      M[b] += M[b + 3] * dt;
      M[b + 1] += M[b + 4] * dt;
      M[b + 2] += M[b + 5] * dt;
      if (M[b + 4] < 0 && M[b + 1] < M[b + 6] + 60) {
        const o = this.ctx.origin.offset;
        let gy = M[b + 6];
        try {
          const g = this.ctx.world.groundHeightAt(M[b] - o.x, M[b + 2] - o.z);
          if (Number.isFinite(g)) gy = g;
        } catch {
          /* pad level */
        }
        if (M[b + 1] <= gy + 0.5) {
          M[b + 7] = 0;
          this.impacts++;
          if (this.tokens >= 1) {
            this.tokens -= 1;
            this.boom(_v.set(M[b] - o.x, gy + 0.6, M[b + 2] - o.z), 'small', BASES.cook.mortarR, 4, true, this.mRef[k]);
          } else {
            try {
              this.ctx.fx.dust(_v.set(M[b] - o.x, gy + 0.5, M[b + 2] - o.z), 1.2);
              this.ctx.damage?.apply({ position: _v, radius: BASES.cook.mortarR, impulse: 10, kind: 'explosion', source: 'bases.mortar', sourceRef: this.mRef[k] });
            } catch {
              /* fx */
            }
          }
          this.mRef[k] = null;
        }
      }
    }
  }

  private tracer(x: number, y: number, z: number, az: number, el: number, v: number): void {
    const T = this.tr;
    const k = this.tHead;
    this.tHead = (this.tHead + 1) % TCAP;
    const b = k * 8;
    const ce = Math.cos(el);
    T[b] = x;
    T[b + 1] = y;
    T[b + 2] = z;
    T[b + 3] = Math.sin(az) * ce * v;
    T[b + 4] = Math.sin(el) * v;
    T[b + 5] = Math.cos(az) * ce * v;
    T[b + 6] = 0.7 + Math.random() * 1.0;
    T[b + 7] = T[b + 6];
    if (this.tn < TCAP) this.tn++;
  }

  private mortar(f: CookSource): void {
    const M = this.mo;
    let k = -1;
    for (let i = 0; i < MCAP; i++)
      if (M[i * 8 + 7] <= 0) {
        k = i;
        break;
      }
    if (k < 0) return;
    const [r0, r1] = BASES.cook.mortarRange;
    const R = r0 + Math.random() * (r1 - r0);
    const th = 0.95 + Math.random() * 0.35; // 54–75° launch
    const v = Math.sqrt((R * G) / Math.max(0.2, Math.sin(2 * th)));
    const a = Math.random() * Math.PI * 2;
    const b = k * 8;
    M[b] = f.ax;
    M[b + 1] = f.ay + 2;
    M[b + 2] = f.az;
    M[b + 3] = Math.sin(a) * Math.cos(th) * v;
    M[b + 4] = Math.sin(th) * v;
    M[b + 5] = Math.cos(a) * Math.cos(th) * v;
    M[b + 6] = f.ay - 3;
    M[b + 7] = 1;
    this.mRef[k] = f.ref;
    this.shells++;
  }

  private boom(p: THREE.Vector3, tier: 'small' | 'medium', radius: number, fireball: number, damage: boolean, ref: unknown): void {
    const fx = this.ctx.fx;
    try {
      if (fx.blast) fx.blast({ position: p, tier, radius, fireball, impulse: 10, source: 'bases.mortar', sourceRef: ref, damage, legacy: damage, shock: false, chunks: false, fires: damage });
      else fx.explosion(p, fireball / 5);
    } catch {
      /* fx */
    }
  }

  private render(T: Tracers): void {
    const o = this.ctx.origin.offset;
    const night = 1 + 1.5 * (this.ctx.env.nightFactor || 0);
    const tr = this.tr;
    for (let k = 0; k < TCAP; k++) {
      const b = k * 8;
      const life = tr[b + 6];
      if (life <= 0) continue;
      const vx = tr[b + 3], vy = tr[b + 4], vz = tr[b + 5];
      const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (sp < 1) continue;
      const fade = Math.min(1, life / 0.25);
      T.streak(tr[b] - o.x, tr[b + 1], tr[b + 2] - o.z, vx / sp, vy / sp, vz / sp, Math.min(26, sp * 0.07), 0.55, 2.6 * fade * night, 1.5 * fade * night, 0.5 * fade * night);
    }
    const M = this.mo;
    for (let k = 0; k < MCAP; k++) {
      const b = k * 8;
      if (M[b + 7] <= 0) continue;
      const vx = M[b + 3], vy = M[b + 4], vz = M[b + 5];
      const sp = Math.sqrt(vx * vx + vy * vy + vz * vz) || 1;
      const x = M[b] - o.x, y = M[b + 1], z = M[b + 2] - o.z;
      T.streak(x, y, z, vx / sp, vy / sp, vz / sp, 9, 0.9, 2.4 * night, 0.9 * night, 0.3 * night);
      T.sprite(x, y, z, 1.6, 2.2 * night, 1.1 * night, 0.4 * night, k);
    }
  }

  dispose(): void {
    this.offRender?.();
    this.offRender = null;
    this.fires.length = 0;
    this.tr.fill(0);
    this.mo.fill(0);
  }
}
