import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { skySurface } from '../../missiles/ground';
import { breakAt, nearestPart, skyPlaneOnSegment, skyPlanes } from '../hero/planeHit';
import { BeamMesh } from '../hero-beams/visuals';
import type { DestructibleHandle } from '../damage/types';
import { STRUGGLE } from './config';

const N = 3;
/** Slot reserved for a finisher's held beam (Nova Overdrive). */
export const HELD = 2;
const MARCH = [0, 10, 25, 50, 85, 130, 190, 270, 370, 480, 600, 760, 960, 1200, 1500, 1900, 2400];
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _e = new THREE.Vector3();
const _found: DestructibleHandle[] = [];

/**
 * H10 · overflow arcs: raw beam spraying off the clash point (H02's BeamMesh, a pool of 3: +1 draw call each while
 * one shows). Each arc lives `life` s, carving like the Nova Beam: a D01 'beam' capsule every 0.1 s (towers sliced),
 * people thrown along it, sky planes it crosses broken (`breakAt`), a bite blast where it lands. LOCAL, shifted.
 */
export class Overflow {
  private readonly meshes: BeamMesh[] = [];
  private readonly o: THREE.Vector3[] = [];
  private readonly d: THREE.Vector3[] = [];
  private readonly len = new Float64Array(N);
  private readonly r = new Float64Array(N);
  private readonly t = new Float64Array(N);
  private readonly life = new Float64Array(N);
  private readonly tick = new Float64Array(N);
  private readonly dp = new Float64Array(N);
  private readonly hit = new Uint8Array(N);
  private readonly col: number[][] = [];
  private readonly ground = new Uint8Array(N);
  private readonly heldA = new Float64Array(1);
  /** Arcs fired / arcs that reached a destructible or a plane (status). */
  fired = 0;
  hits = 0;

  constructor(private ctx: GameContext) {
    for (let i = 0; i < N; i++) {
      this.o.push(new THREE.Vector3());
      this.d.push(new THREE.Vector3(0, 0, 1));
      this.col.push([1, 1, 1]);
      this.t[i] = -1;
    }
  }

  init(): void {
    if (this.meshes.length) return;
    const scene = this.ctx.engine.scene;
    for (let i = 0; i < N; i++) {
      const m = new BeamMesh();
      m.mesh.name = 'heroStruggle-arc';
      m.mesh.userData.owner = 'heroStruggle';
      m.mesh.userData.perfOwner = 'heroStruggle';
      scene.add(m.mesh);
      this.meshes.push(m);
    }
    try {
      warmMaterials(this.ctx, [{ material: this.meshes[0].material, geometry: this.meshes[0].geometry }]);
    } catch (err) {
      reportError('[heroStruggle] arc warm-up failed', err);
    }
  }

  /** Free slot (not HELD), or the oldest. */
  private slot(): number {
    let best = 0;
    let bt = -Infinity;
    for (let i = 0; i < N; i++) {
      if (i === HELD) continue;
      if (this.t[i] < 0) return i;
      if (this.t[i] > bt) {
        bt = this.t[i];
        best = i;
      }
    }
    return best;
  }

  /**
   * Fire an arc from `o` along unit `d`, at most `maxLen` m (cut at the ground), radius r, life s, colour, D01 points
   * per 0.1 s (0 = visual only).
   */
  fire(o: THREE.Vector3, d: THREE.Vector3, maxLen: number, r: number, life: number, col: readonly number[], dp: number): void {
    const i = this.slot();
    this.o[i].copy(o);
    this.d[i].copy(d);
    const g = this.march(o, d, maxLen);
    this.len[i] = g;
    this.ground[i] = g < maxLen - 1 ? 1 : 0;
    this.r[i] = r;
    this.t[i] = 0;
    this.life[i] = life;
    this.tick[i] = 0;
    this.dp[i] = dp;
    this.hit[i] = 0;
    const c = this.col[i];
    c[0] = col[0];
    c[1] = col[1];
    c[2] = col[2];
    this.fired++;
  }

  /**
   * Arcs aimed "away from both casters": a direction within `cone` deg of the plane perpendicular to the clash line
   * `axis`. Prefers a building (D01) or a sky plane within reach in that band, else a random one tilted down.
   */
  pickDir(c: THREE.Vector3, axis: THREE.Vector3, out: THREE.Vector3): void {
    const ctx = this.ctx;
    const L = STRUGGLE.arcLen;
    const band = Math.sin((STRUGGLE.arcCone * 0.5 * Math.PI) / 180);
    const roll = Math.random();
    if (roll < 0.25) {
      // a sky plane in reach
      for (const p of skyPlanes(ctx)) {
        if (p.gone || p.down) continue;
        _p.subVectors(p.pos, c);
        const l = _p.length();
        if (l < 30 || l > L) continue;
        _p.multiplyScalar(1 / l);
        if (Math.abs(_p.dot(axis)) > band) continue;
        out.copy(_p);
        return;
      }
    }
    if (roll < 0.75 && ctx.damage) {
      try {
        const n = ctx.damage.query(c, L, _found, ['building', 'structure', 'wonder']);
        const start = n > 0 ? Math.floor(Math.random() * n) : 0;
        for (let k = 0; k < n; k++) {
          const h = _found[(start + k) % n];
          if (h.dead) continue;
          const sc = h.spec.center;
          // aim at the upper half of the tower: it gets sliced
          const top = sc.y + (h.spec.height ?? 20) * 0.3;
          _p.set(sc.x - c.x, top - c.y, sc.z - c.z);
          const l = _p.length();
          if (l < 25 || l > L) continue;
          _p.multiplyScalar(1 / l);
          if (Math.abs(_p.dot(axis)) > band) continue;
          out.copy(_p);
          _found.length = 0;
          return;
        }
      } catch (err) {
        reportError('[heroStruggle] arc target query failed', err);
      }
      _found.length = 0;
    }
    // random: a perpendicular direction, tilted down 0–35° (it lands in the city), leaning along the line within the band
    _q.set(0, 1, 0);
    if (Math.abs(axis.y) > 0.9) _q.set(1, 0, 0);
    _e.crossVectors(axis, _q).normalize();
    _q.crossVectors(_e, axis).normalize();
    const az = Math.random() * Math.PI * 2;
    out.copy(_e).multiplyScalar(Math.cos(az)).addScaledVector(_q, Math.sin(az));
    out.y = Math.min(out.y, 0) - 0.15 - Math.random() * 0.45;
    out.addScaledVector(axis, (Math.random() * 2 - 1) * band * 0.8);
    out.normalize();
  }

  /** A finisher's held beam (slot HELD): every frame while it shows; a = 0 hides it. */
  hold(o: THREE.Vector3, d: THREE.Vector3, len: number, r: number, a: number, col: readonly number[]): void {
    this.heldA[0] = a;
    const m = this.meshes[HELD];
    if (!m) return;
    if (a <= 0.002) m.hide();
    else m.set(o, d, len, r, a, col, false, this.ctx.quality.level !== 'low', 1.3);
  }

  private march(o: THREE.Vector3, d: THREE.Vector3, max: number): number {
    const ctx = this.ctx;
    let prevT = 0;
    for (let i = 1; i < MARCH.length; i++) {
      const t = Math.min(MARCH[i], max);
      if (o.y + d.y * t <= skySurface(ctx, o.x + d.x * t, o.z + d.z * t)) {
        let lo = prevT, hi = t;
        for (let k = 0; k < 5; k++) {
          const m = (lo + hi) * 0.5;
          if (o.y + d.y * m <= skySurface(ctx, o.x + d.x * m, o.z + d.z * m)) hi = m;
          else lo = m;
        }
        return hi;
      }
      prevT = t;
      if (t >= max) break;
    }
    return max;
  }

  /** Per frame (real time): damage ticks, visuals. */
  update(realDt: number): void {
    const ctx = this.ctx;
    for (let i = 0; i < N; i++) {
      if (i === HELD) continue;
      const m = this.meshes[i];
      if (this.t[i] < 0) {
        m?.hide();
        continue;
      }
      this.t[i] += realDt;
      const u = this.t[i] / Math.max(0.05, this.life[i]);
      if (u >= 1) {
        this.t[i] = -1;
        m?.hide();
        continue;
      }
      const o = this.o[i], d = this.d[i];
      // it shoots out in 0.08 s, holds, thins out
      const reach = this.len[i] * Math.min(1, this.t[i] / 0.08);
      if (this.dp[i] > 0) {
        this.tick[i] -= realDt;
        if (this.tick[i] <= 0) {
          this.tick[i] += 0.1;
          this.damage(i, reach);
        }
      }
      const a = u < 0.7 ? 1 : 1 - (u - 0.7) / 0.3;
      m?.set(o, d, reach, this.r[i] * (1 - 0.4 * u), a, this.col[i], !this.ground[i], ctx.quality.level !== 'low', 1.2);
    }
  }

  private damage(i: number, len: number): void {
    const ctx = this.ctx;
    const o = this.o[i], d = this.d[i], R = this.r[i];
    try {
      const n = ctx.damage?.apply({ position: o, dir: d, length: len, radius: R * 1.6, impulse: 14, kind: 'beam', damage: this.dp[i], source: 'hero.clash.arc' }) ?? 0;
      _e.copy(o).addScaledVector(d, len);
      ctx.npcs.ragdollBeam?.(o.x, o.y, o.z, _e.x, _e.y, _e.z, R * 2, 30);
      ctx.ragdolls?.alongSegment?.(o, d, len, R * 2, 30);
      const p = skyPlaneOnSegment(ctx, o, d, len, R + 2, _q);
      let plane = false;
      if (p) {
        const part = nearestPart(p.visual, _q);
        breakAt(ctx, { tracked: p.tracked, sky: p }, _q, part, 10, 3200, { middle: part.startsWith('fuselage') });
        ctx.fx.explosionEx?.({ position: _q, velocity: p.vel, radius: 12, kind: 'impact', light: true });
        plane = true;
      }
      if (!this.hit[i] && (n > 0 || plane)) {
        this.hit[i] = 1;
        this.hits++;
      }
      // the landing point bites once
      if (this.ground[i] && this.tick[i] > 0.05 && this.t[i] < 0.12) ctx.fx.explosionEx?.({ position: _e, radius: 7, kind: 'impact', nearSurface: 'ground', light: false });
    } catch (err) {
      reportError('[heroStruggle] arc damage failed', err);
    }
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < N; i++) {
      this.o[i].x -= dx;
      this.o[i].z -= dz;
    }
  }

  clear(): void {
    for (let i = 0; i < N; i++) {
      this.t[i] = -1;
      this.meshes[i]?.hide();
    }
  }

  dispose(): void {
    for (const m of this.meshes) m.dispose();
    this.meshes.length = 0;
  }
}
