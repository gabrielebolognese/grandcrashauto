import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { skyPlaneById, skyPlanes } from '../hero/planeHit';
import { BeamMesh } from '../hero-beams/visuals';
import type { DestructibleHandle } from '../damage/types';
import { CLONES } from './config';

/** Target kinds of a candidate. */
export const T_POINT = 0;
export const T_BUILD = 1;
export const T_CAR = 2;
export const T_PLANE = 3;
export const T_PERSON = 4;
export const T_CREATURE = 5;

const MAXC = 64;
const _bt = { x: 0, y: 0, z: 0 };
const _p = new THREE.Vector3();
const _hits: DestructibleHandle[] = [];
const BUILD_KINDS = ['building', 'structure', 'wonder'] as const;
const CAR_KINDS = ['vehicle', 'trailer'] as const;
const CREATURE_KINDS = ['creature'] as const;

/**
 * Y12 · what the clones can go for around the army's target, refreshed ≤ 1 Hz: D01 buildings / structures, D01
 * vehicles (their push bodies are live), P04 sky planes within planeR, a few people (npcs.nearestPerson samples),
 * D01 creatures (kaiju…). LOCAL positions; buildings carry their top height for the aim.
 */
export class Targets {
  n = 0;
  readonly k = new Uint8Array(MAXC);
  readonly x = new Float64Array(MAXC);
  readonly y = new Float64Array(MAXC);
  readonly z = new Float64Array(MAXC);
  /** Building half height (m) / plane id. */
  readonly h = new Float64Array(MAXC);
  readonly ref = new Float64Array(MAXC);
  readonly hs: (DestructibleHandle | null)[] = new Array(MAXC).fill(null);
  readonly counts = new Int32Array(6);

  private add(k: number, x: number, y: number, z: number, h: number, ref: number, hd: DestructibleHandle | null): void {
    if (this.n >= MAXC) return;
    const i = this.n++;
    this.k[i] = k;
    this.x[i] = x;
    this.y[i] = y;
    this.z[i] = z;
    this.h[i] = h;
    this.ref[i] = ref;
    this.hs[i] = hd;
    this.counts[k]++;
  }

  /** Rebuild around c (LOCAL). hero = buildings + planes too (character clones only want cars and people). */
  scan(ctx: GameContext, c: THREE.Vector3, r: number, hero: boolean): void {
    this.n = 0;
    this.counts.fill(0);
    for (let i = 0; i < MAXC; i++) this.hs[i] = null;
    const dmg = ctx.damage;
    if (dmg) {
      try {
        if (hero) {
          const nb = dmg.query(c, r, _hits, BUILD_KINDS);
          for (let i = 0; i < nb && this.n < 30; i++) {
            const hd = _hits[(i * 7) % nb];
            if (hd.dead) continue;
            const s = hd.spec;
            const hh = s.half ? s.half.y : s.height ? s.height * 0.5 : (s.radius ?? 8);
            this.add(T_BUILD, s.center.x, s.center.y, s.center.z, hh, hd.id, hd);
          }
        }
        const nc = dmg.query(c, hero ? r : Math.min(r, 120), _hits, CAR_KINDS);
        for (let i = 0; i < nc && this.n < 52; i++) {
          const hd = _hits[i];
          if (hd.dead && hero) continue;
          const s = hd.spec;
          const b = s.pushBody;
          if (b) {
            const t = b.translation(_bt);
            this.add(T_CAR, t.x, t.y, t.z, 1, hd.id, hd);
          } else this.add(T_CAR, s.center.x, s.center.y, s.center.z, 1, hd.id, hd);
        }
        const nk = dmg.query(c, CLONES.guardReach + r, _hits, CREATURE_KINDS);
        for (let i = 0; i < nk && this.n < 56; i++) {
          const hd = _hits[i];
          if (hd.dead) continue;
          this.add(T_CREATURE, hd.spec.center.x, hd.spec.center.y, hd.spec.center.z, hd.spec.radius ?? 5, hd.id, hd);
        }
        _hits.length = 0;
      } catch {
        _hits.length = 0;
      }
    }
    if (hero) {
      const R2 = CLONES.planeR * CLONES.planeR;
      for (const p of skyPlanes(ctx)) {
        if (p.gone || this.n >= 60) continue;
        if (p.pos.distanceToSquared(c) > R2) continue;
        this.add(T_PLANE, p.pos.x, p.pos.y, p.pos.z, 0, p.id, null);
      }
    }
    // a few people: the nearest ones around a handful of points
    const near = ctx.npcs.nearestPerson;
    if (near) {
      for (let s = 0; s < 5 && this.n < MAXC; s++) {
        const a = Math.random() * Math.PI * 2;
        const rr = s === 0 ? 0 : Math.random() * r * 0.6;
        const d = near.call(ctx.npcs, c.x + Math.cos(a) * rr, c.y, c.z + Math.sin(a) * rr, 60, 0, 1, -2, _p);
        if (d >= 0) this.add(T_PERSON, _p.x, _p.y, _p.z, 0, 0, null);
      }
    }
  }

  /** Live position of candidate i → out (false = gone). */
  live(ctx: GameContext, i: number, out: THREE.Vector3): boolean {
    if (i < 0 || i >= this.n) return false;
    const k = this.k[i];
    if (k === T_PLANE) {
      const p = skyPlaneById(ctx, this.ref[i]);
      if (!p || p.gone) return false;
      out.copy(p.pos);
      return true;
    }
    if (k === T_CAR) {
      const hd = this.hs[i];
      const b = hd?.spec.pushBody;
      if (b) {
        try {
          const t = b.translation(_bt);
          out.set(t.x, t.y + 0.5, t.z);
          return true;
        } catch {
          return false;
        }
      }
    }
    out.set(this.x[i], this.y[i], this.z[i]);
    return true;
  }

  /** A random candidate of a kind (−1 = none). */
  random(kind: number): number {
    const c = this.counts[kind];
    if (!c) return -1;
    let m = Math.floor(Math.random() * c);
    for (let i = 0; i < this.n; i++) if (this.k[i] === kind && m-- === 0) return i;
    return -1;
  }

  /** The nearest candidate of a kind (−1 = none) within r of (x, z). */
  nearest(kind: number, x: number, z: number, r: number): number {
    let best = -1;
    let bd = r * r;
    for (let i = 0; i < this.n; i++) {
      if (this.k[i] !== kind) continue;
      const dx = this.x[i] - x, dz = this.z[i] - z;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.x[i] -= dx;
      this.z[i] -= dz;
    }
  }

  clear(): void {
    this.n = 0;
    this.counts.fill(0);
    for (let i = 0; i < MAXC; i++) this.hs[i] = null;
  }
}

/** The global ki-blast budget: a token bucket (24/s desktop, 12/s phones + low) without burst: never above the cap. */
export class BlastGate {
  private tokens = 1;
  sent = 0;
  private secT = 0;
  private secN = 0;
  /** Blasts in the last full second (status: never above the cap). */
  perSecond = 0;
  rate(ctx: GameContext): number {
    return ctx.quality.isMobile || ctx.quality.level === 'low' ? CLONES.blastsPerSLow : CLONES.blastsPerS;
  }
  update(ctx: GameContext, dt: number): void {
    const r = this.rate(ctx);
    this.tokens = Math.min(1, this.tokens + r * dt);
    this.secT += dt;
    if (this.secT >= 1) {
      this.perSecond = this.secN;
      this.secN = 0;
      this.secT -= 1;
    }
  }
  take(): boolean {
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    this.sent++;
    this.secN++;
    return true;
  }
  reset(): void {
    this.tokens = 1;
  }
}

/** A Nova Beam slot: a clone charging / firing, drawn with H02's beam mesh (+1 draw call while it fires). */
export interface BeamSlot {
  clone: number;
  /** 0 idle · 1 charging · 2 firing. */
  phase: number;
  t: number;
  readonly mesh: BeamMesh;
  readonly o: THREE.Vector3;
  readonly d: THREE.Vector3;
  len: number;
  /** Sweep: start yaw offset and rate (rad / s) across the target. */
  sweep: number;
  tick: number;
  bite: number;
  readonly aim: THREE.Vector3;
}

export function makeBeamSlots(ctx: GameContext, n: number): BeamSlot[] {
  const out: BeamSlot[] = [];
  for (let i = 0; i < n; i++) {
    const mesh = new BeamMesh();
    mesh.mesh.userData.owner = 'clones';
    mesh.mesh.userData.perfOwner = 'clones';
    ctx.engine.scene.add(mesh.mesh);
    out.push({ clone: -1, phase: 0, t: 0, mesh, o: new THREE.Vector3(), d: new THREE.Vector3(0, -1, 0), len: 0, sweep: 0, tick: 0, bite: 0, aim: new THREE.Vector3() });
  }
  return out;
}
