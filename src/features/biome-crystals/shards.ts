import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { createCrystalMaterial } from '../../terrain/material';
import { pushPrism, soupGeometry, type PrismSoup } from '../../terrain/models/crystalPrism';
import { CFG } from './config';
import type { CrystalSound } from './sound';

/**
 * B13 · the shard rain: ONE instanced pool (≤ 600, by quality) of glittering crystal shards and big chunks. A burst
 * takes crystal segments (LOCAL a → b, radius: the prisms of a shattered giant / arch), seeds shards along them with
 * outward + blow velocities (they fall for ~6 s over ~200 m, spinning, glinting in the sun: the crystal material),
 * 3–5 big chunks per prism (scripted ballistic fall, a D01 crush where they land), then every shard lies on the
 * ground as the glitter carpet for 60 s (shrinking away the last 4 s). Every 40 landings = a D01 'impact' (radius 6)
 * where the shard came down: cars under the rain get dented / shredded. No physics bodies at all. Ground under a
 * burst = a 5 × 5 sample grid (25 queries per burst), the landing height per shard predicted at spawn.
 * Positions LOCAL (mesh flagged noOriginShift, the data shifted on originShift).
 */

const FREE = 0;
const FALL = 1;
const LAND = 2;
const G = 9.81;
const SR = 0.12; // shard geometry radius at scale 1 (length ≈ 1 m)
const COLORS = [0x5ff0ff, 0xff4fd8, 0x8a5aff, 0xf0f6ff, 0x7ad8ff, 0xff8ae8, 0xb8f8ff];
const GRID = 5;

interface Burst {
  cx: number;
  cz: number;
  R: number;
  grid: Float32Array;
  landed: number;
  /** a sound / fx anchor this frame (landing tinkles) */
  tx: number;
  tz: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _e = new THREE.Euler();
const _c = new THREE.Color();
const _h = new THREE.Vector3();
const _d = new THREE.Vector3();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export class ShardRain {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;
  readonly cap: number;
  private st: Uint8Array;
  private big: Uint8Array;
  private bi: Uint8Array;
  private px: Float64Array;
  private py: Float64Array;
  private pz: Float64Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private vz: Float32Array;
  private ax: Float32Array;
  private ay: Float32Array;
  private az: Float32Array;
  private w: Float32Array;
  private ang: Float32Array;
  private sr: Float32Array;
  private sl: Float32Array;
  private gy: Float32Array;
  private age: Float32Array;
  private hi = 0;
  private cursor = 0;
  private bursts: Burst[] = [];
  private burstN = 0;
  private dirty = false;
  stats = { live: 0, falling: 0, bursts: 0, hits: 0, chunks: 0 };

  constructor(private ctx: GameContext, private sound: CrystalSound) {
    const lvl = ctx.quality.level;
    this.cap = CFG.shards.max[lvl] ?? CFG.shards.max.medium ?? 400;
    const o: PrismSoup = { pos: [], col: [] };
    pushPrism(o, 0, -0.5, 0, 0, 1, 0, 0.72, SR, 5, 0xb8bccc, 0xf4f6ff, 0xffffff, 2.2, 0.8, 0);
    const geo = soupGeometry(o);
    this.material = createCrystalMaterial('crystals.shards');
    this.mesh = new THREE.InstancedMesh(geo, this.material, this.cap);
    this.mesh.name = 'crystals.shards';
    this.mesh.userData.owner = 'crystals';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < this.cap; i++) this.mesh.setColorAt(i, _c.set(0xffffff));
    const n = this.cap;
    this.st = new Uint8Array(n);
    this.big = new Uint8Array(n);
    this.bi = new Uint8Array(n);
    this.px = new Float64Array(n);
    this.py = new Float64Array(n);
    this.pz = new Float64Array(n);
    this.vx = new Float32Array(n);
    this.vy = new Float32Array(n);
    this.vz = new Float32Array(n);
    this.ax = new Float32Array(n);
    this.ay = new Float32Array(n);
    this.az = new Float32Array(n);
    this.w = new Float32Array(n);
    this.ang = new Float32Array(n);
    this.sr = new Float32Array(n);
    this.sl = new Float32Array(n);
    this.gy = new Float32Array(n);
    this.age = new Float32Array(n);
    for (let i = 0; i < 16; i++) this.bursts.push({ cx: 0, cz: 0, R: 1, grid: new Float32Array(GRID * GRID), landed: 0, tx: NaN, tz: 0 });
  }

  // ─────────────────────────────── spawning ───────────────────────────────

  /** A new burst record around (cx, cz) LOCAL covering R m: samples the ground grid once. Returns its index. */
  private newBurst(cx: number, cz: number, R: number): number {
    const k = this.burstN++ % this.bursts.length;
    const b = this.bursts[k];
    b.cx = cx;
    b.cz = cz;
    b.R = R;
    b.landed = 0;
    for (let j = 0; j < GRID; j++) {
      for (let i = 0; i < GRID; i++) {
        const x = cx - R + (2 * R * i) / (GRID - 1);
        const z = cz - R + (2 * R * j) / (GRID - 1);
        let y = 0;
        try {
          y = this.ctx.world.groundHeightAt(x, z);
        } catch {
          y = 0;
        }
        b.grid[j * GRID + i] = Number.isFinite(y) ? y : 0;
      }
    }
    return k;
  }

  private groundOf(b: Burst, x: number, z: number): number {
    const u = Math.max(0, Math.min(GRID - 1.001, ((x - b.cx + b.R) / (2 * b.R)) * (GRID - 1)));
    const v = Math.max(0, Math.min(GRID - 1.001, ((z - b.cz + b.R) / (2 * b.R)) * (GRID - 1)));
    const i = Math.floor(u);
    const j = Math.floor(v);
    const fu = u - i;
    const fv = v - j;
    const g = b.grid;
    const a = g[j * GRID + i] + (g[j * GRID + i + 1] - g[j * GRID + i]) * fu;
    const c = g[(j + 1) * GRID + i] + (g[(j + 1) * GRID + i + 1] - g[(j + 1) * GRID + i]) * fu;
    return a + (c - a) * fv;
  }

  /** A slot: a free one, else the oldest-landed glitter (never a falling shard). -1 = full of falling shards. */
  private slot(): number {
    const n = this.cap;
    for (let k = 0; k < n; k++) {
      const i = (this.cursor + k) % n;
      if (this.st[i] === FREE) {
        this.cursor = (i + 1) % n;
        return i;
      }
    }
    let best = -1;
    let ba = -1;
    for (let i = 0; i < this.hi; i++) {
      if (this.st[i] === LAND && this.age[i] > ba) {
        ba = this.age[i];
        best = i;
      }
    }
    return best;
  }

  private spawn(b: number, x: number, y: number, z: number, vx: number, vy: number, vz: number, sr: number, sl: number, big: boolean, color: number): boolean {
    const i = this.slot();
    if (i < 0) return false;
    const B = this.bursts[b];
    this.st[i] = FALL;
    this.big[i] = big ? 1 : 0;
    this.bi[i] = b;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    _ax.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();
    this.ax[i] = _ax.x;
    this.ay[i] = _ax.y;
    this.az[i] = _ax.z;
    this.w[i] = (big ? 0.3 + Math.random() * 0.9 : 3 + Math.random() * 9) * (Math.random() < 0.5 ? -1 : 1);
    this.ang[i] = Math.random() * 6.283;
    this.sr[i] = sr;
    this.sl[i] = sl;
    this.age[i] = 0;
    // predicted landing height (ballistic from here onto the burst's ground grid, refined once)
    let g0 = this.groundOf(B, x, z);
    for (let it = 0; it < 2; it++) {
      const h = Math.max(0, y - g0);
      const T = (vy + Math.sqrt(vy * vy + 2 * G * h)) / G;
      g0 = this.groundOf(B, x + vx * T, z + vz * T);
    }
    this.gy[i] = g0;
    this.mesh.setColorAt(i, _c.set(color));
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    if (i >= this.hi) this.hi = i + 1;
    this.dirty = true;
    return true;
  }

  /**
   * Shatter crystal segments (flat array of a.x, a.y, a.z, b.x, b.y, b.z, radius per segment, LOCAL) into the rain:
   * `count` shards spread along them by length, 3–5 big chunks per segment of radius ≥ 2.5 m (≤ maxChunks), blown
   * toward (dirX, dirZ). `nova` = blasted out radially from the top (a lightning rod) instead of raining.
   */
  burst(segs: readonly number[], count: number, dirX: number, dirZ: number, nova = false, maxChunks = 24): void {
    try {
      this.burstImpl(segs, count, dirX, dirZ, nova, maxChunks);
    } catch (err) {
      reportError('[crystals] shard burst failed', err);
    }
  }

  private burstImpl(segs: readonly number[], count: number, dirX: number, dirZ: number, nova: boolean, maxChunks: number): void {
    const ns = Math.floor(segs.length / 7);
    if (!ns) return;
    let total = 0;
    let cx = 0;
    let cz = 0;
    let top = -Infinity;
    for (let s = 0; s < ns; s++) {
      const o = s * 7;
      total += _d.set(segs[o + 3] - segs[o], segs[o + 4] - segs[o + 1], segs[o + 5] - segs[o + 2]).length();
      cx += segs[o];
      cz += segs[o + 2];
      top = Math.max(top, segs[o + 1], segs[o + 4]);
    }
    cx /= ns;
    cz /= ns;
    const spread = CFG.shards.spread * (nova ? 1.6 : 1);
    const b = this.newBurst(cx, cz, spread + 60);
    const lv = this.ctx.quality.level;
    const n = Math.max(8, Math.min(this.cap, Math.round(count * (lv === 'low' ? 0.35 : lv === 'medium' ? 0.75 : 1))));
    // shards along the segments (by length)
    for (let k = 0; k < n; k++) {
      let r = Math.random() * total;
      let s = 0;
      for (; s < ns - 1; s++) {
        const o = s * 7;
        const L = _d.set(segs[o + 3] - segs[o], segs[o + 4] - segs[o + 1], segs[o + 5] - segs[o + 2]).length();
        if (r < L) break;
        r -= L;
      }
      const o = s * 7;
      const t = Math.random();
      const R = segs[o + 6];
      const x = segs[o] + (segs[o + 3] - segs[o]) * t;
      const y = segs[o + 1] + (segs[o + 4] - segs[o + 1]) * t;
      const z = segs[o + 2] + (segs[o + 5] - segs[o + 2]) * t;
      // outward from the cluster's centre line + the blow
      let ox = x - cx;
      let oz = z - cz;
      const ol = Math.sqrt(ox * ox + oz * oz);
      const a = Math.random() * 6.283;
      if (ol > 1) {
        ox /= ol;
        oz /= ol;
      } else {
        ox = Math.cos(a);
        oz = Math.sin(a);
      }
      const sp = nova ? 25 + Math.random() * 45 : 3 + Math.random() * 24;
      const jx = Math.cos(a) * 0.6;
      const jz = Math.sin(a) * 0.6;
      const vx = (ox + jx) * sp + dirX * 6;
      const vz = (oz + jz) * sp + dirZ * 6;
      const vy = nova ? 8 + Math.random() * 30 : -2 + Math.random() * 9;
      const sz = 0.5 + 1.7 * Math.pow(Math.random(), 2.2) * Math.min(2, Math.sqrt(R / 6));
      if (!this.spawn(b, x + (Math.random() - 0.5) * R, y, z + (Math.random() - 0.5) * R, vx, vy, vz, sz * (0.8 + Math.random() * 0.5), sz, false, COLORS[(Math.random() * COLORS.length) | 0])) break; // pool full of falling shards
    }
    // big chunks: 3–5 per thick segment, from its body
    let chunks = 0;
    const [c0, c1] = CFG.shards.chunks;
    for (let s = 0; s < ns && chunks < maxChunks; s++) {
      const o = s * 7;
      const R = segs[o + 6];
      if (R < 2.5) continue;
      const L = _d.set(segs[o + 3] - segs[o], segs[o + 4] - segs[o + 1], segs[o + 5] - segs[o + 2]).length();
      const m = Math.min(maxChunks - chunks, c0 + Math.floor(Math.random() * (c1 - c0 + 1)));
      for (let k = 0; k < m; k++) {
        const t = (k + 0.3 + Math.random() * 0.4) / m;
        const x = segs[o] + (segs[o + 3] - segs[o]) * t;
        const y = segs[o + 1] + (segs[o + 4] - segs[o + 1]) * t;
        const z = segs[o + 2] + (segs[o + 5] - segs[o + 2]) * t;
        const a = Math.random() * 6.283;
        const sp = nova ? 10 + Math.random() * 15 : 1 + Math.random() * 6;
        const len = Math.min(L / m, R * 3.2) * (0.8 + Math.random() * 0.4);
        this.spawn(b, x, y, z, Math.cos(a) * sp + dirX * 3, nova ? 6 : Math.random() * 3, Math.sin(a) * sp + dirZ * 3, (R * (0.7 + Math.random() * 0.3)) / SR, len, true, COLORS[(Math.random() * 4) | 0]);
        chunks++;
      }
    }
    this.stats.bursts++;
    this.stats.chunks += chunks;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    if (this.hi === 0) return;
    const S = CFG.shards;
    const life = S.life;
    const fade = Math.max(0.1, S.fade);
    let falling = 0;
    let live = 0;
    let top = 0;
    for (let i = 0; i < this.hi; i++) {
      const st = this.st[i];
      if (st === FREE) continue;
      live++;
      top = i + 1;
      if (st === FALL) {
        falling++;
        this.vy[i] -= G * dt;
        if (!this.big[i]) {
          // a little air drag on the small ones (flutter)
          const k = 1 - 0.08 * dt;
          this.vx[i] *= k;
          this.vz[i] *= k;
        }
        this.px[i] += this.vx[i] * dt;
        this.py[i] += this.vy[i] * dt;
        this.pz[i] += this.vz[i] * dt;
        this.ang[i] += this.w[i] * dt;
        const rest = this.gy[i] + SR * this.sr[i] * (this.big[i] ? 0.6 : 0.9);
        if (this.py[i] <= rest && this.vy[i] < 0) {
          this.py[i] = rest;
          this.land(i);
        } else {
          _q.setFromAxisAngle(_ax.set(this.ax[i], this.ay[i], this.az[i]), this.ang[i]);
          this.mesh.setMatrixAt(i, _m.compose(_p.set(this.px[i], this.py[i], this.pz[i]), _q, _s.set(this.sr[i], this.sl[i], this.sr[i])));
        }
        this.dirty = true;
      } else {
        const a0 = this.age[i];
        const a = (this.age[i] = a0 + dt);
        if (a >= life) {
          this.st[i] = FREE;
          this.mesh.setMatrixAt(i, ZERO);
          this.dirty = true;
        } else if (a > life - fade) {
          this.writeLanded(i, (life - a) / fade);
          this.dirty = true;
        }
      }
    }
    this.hi = top;
    this.mesh.count = top;
    this.stats.live = live;
    this.stats.falling = falling;
    if (this.dirty) {
      this.dirty = false;
      this.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  private writeLanded(i: number, k: number): void {
    // lying on its side, yaw = its spin angle at the landing
    _e.set(1.45 + (this.big[i] ? 0 : 0.2 * Math.sin(this.ang[i] * 3.1)), this.ang[i], 0, 'YXZ');
    _q.setFromEuler(_e);
    this.mesh.setMatrixAt(i, _m.compose(_p.set(this.px[i], this.py[i], this.pz[i]), _q, _s.set(this.sr[i] * k, this.sl[i] * k, this.sr[i] * k)));
  }

  private land(i: number): void {
    this.st[i] = LAND;
    this.age[i] = 0;
    this.writeLanded(i, 1);
    const ctx = this.ctx;
    const B = this.bursts[this.bi[i]];
    B.landed++;
    const cam = ctx.engine.camera.position;
    const dist = Math.sqrt((this.px[i] - cam.x) ** 2 + (this.pz[i] - cam.z) ** 2);
    _h.set(this.px[i], this.py[i] + 0.5, this.pz[i]);
    if (this.big[i]) {
      // a big chunk: a crush where it lands, dust, glittering debris, a crash
      const size = this.sr[i] * SR;
      try {
        ctx.damage?.apply({ position: _h, radius: Math.max(4, size * CFG.shards.chunkCrush * 2), impulse: 9000, kind: 'crush', damage: 400, source: 'crystals.chunk' });
      } catch (err) {
        reportError('[crystals] chunk crush failed', err);
      }
      ctx.fx.dust(_h, Math.min(3, 0.8 + size * 0.15), 0xe8e4f4);
      ctx.damage?.debris.burst(_h, { count: 6, size: Math.min(4, 0.6 + size * 0.2), look: 'crystal', speed: 10 });
      if (dist < 900) this.sound.crack(dist);
      this.stats.hits++;
      return;
    }
    if (dist < 400) this.sound.tinkle(dist);
    if (B.landed % Math.max(1, CFG.shards.hitEvery) === 0) {
      try {
        ctx.damage?.apply({ position: _h, radius: CFG.shards.hitRadius, impulse: CFG.shards.hitImpulse, kind: 'impact', damage: CFG.shards.hitDamage, source: 'crystals.shards' });
      } catch (err) {
        reportError('[crystals] shard hit failed', err);
      }
      if (dist < 700) ctx.fx.glassShards(_h, 6);
      this.stats.hits++;
    }
  }

  get busy(): boolean {
    return this.hi > 0;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.hi; i++) {
      if (this.st[i] === FREE) continue;
      this.px[i] -= dx;
      this.pz[i] -= dz;
      if (this.st[i] === LAND) this.writeLanded(i, 1);
    }
    for (const b of this.bursts) {
      b.cx -= dx;
      b.cz -= dz;
    }
    this.dirty = true;
  }

  /** Everything gone (world restored / cleanup). */
  clear(): void {
    for (let i = 0; i < this.hi; i++) {
      this.st[i] = FREE;
      this.mesh.setMatrixAt(i, ZERO);
    }
    this.hi = 0;
    this.mesh.count = 0;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
