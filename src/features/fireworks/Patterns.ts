import * as THREE from 'three';
import type { ParticlePool } from '../../fx/ParticlePool';
import { Spawn } from '../../fx/ParticlePool';
import { CELL, RAMP } from '../../fx/textures';
import { FW } from './config';
import { HEART, SKY_WORD, SMILEY } from './shapes';

/** Burst patterns (shell kinds). */
export const PAT = {
  PEONY: 0,
  CHRYS: 1,
  WILLOW: 2,
  RING: 3,
  PALM: 4,
  CROSSETTE: 5,
  STROBE: 6,
  HEART: 7,
  SMILEY: 8,
  CRACKLE: 9,
  SALUTE: 10,
  WORD: 11,
} as const;
export const PAT_NAMES = ['peony', 'chrysanthemum', 'willow', 'ring', 'palm', 'crossette', 'strobe', 'heart', 'smiley', 'crackle', 'salute', 'sky writing'];

/** Star colours (linear tints of the white FW_STAR ramp). 4 = gold, 5 = white. */
export const COLORS: readonly (readonly [number, number, number])[] = [
  [1, 0.1, 0.06], // red
  [0.12, 1, 0.22], // green
  [0.18, 0.32, 1], // blue
  [0.72, 0.22, 1], // violet
  [1, 0.6, 0.14], // gold
  [1, 0.93, 0.82], // white
  [0.1, 0.9, 1], // cyan
  [1, 0.26, 0.62], // pink
  [1, 0.36, 0.05], // orange
];
export const GOLD = 4;
export const WHITE = 5;

const _d = new THREE.Vector3();
const _u = new THREE.Vector3();
const _w = new THREE.Vector3();
const _n = new THREE.Vector3();
const _p = new THREE.Vector3();

function randDir(out: THREE.Vector3): THREE.Vector3 {
  const z = Math.random() * 2 - 1;
  const t = Math.random() * Math.PI * 2;
  const r = Math.sqrt(1 - z * z);
  return out.set(r * Math.cos(t), z, r * Math.sin(t));
}

/**
 * Writes one burst's stars into the show's particle pool (GPU closed-form motion: zero CPU per star afterwards).
 * Every star = one Spawn record; tails / crossette splits / crackle pops are records born LATER (future birth times)
 * on the exact closed-form path, so nothing is simulated on the CPU.
 */
export class Burster {
  private readonly s = new Spawn();
  /** Camera basis for shapes / rings (set per frame by the system). */
  readonly right = new THREE.Vector3(1, 0, 0);
  readonly up = new THREE.Vector3(0, 1, 0);
  readonly fwd = new THREE.Vector3(0, 0, -1);
  /** What the last burst wrote: particle count and the longest life (s). */
  count = 0;
  life = 0;
  private budget = 0;
  private now = 0;
  private ix = 0;
  private iy = 0;
  private iz = 0;

  constructor(private readonly pool: ParticlePool) {}

  setView(cam: THREE.Camera): void {
    const m = cam.matrixWorld.elements;
    this.right.set(m[0], m[1], m[2]).normalize();
    this.up.set(m[4], m[5], m[6]).normalize();
    this.fwd.set(-m[8], -m[9], -m[10]).normalize();
  }

  /** One star (LOCAL position) moving along dir × speed + the shell's inherited velocity. False = budget spent. */
  private star(
    px: number, py: number, pz: number, dir: THREE.Vector3, speed: number, c: readonly [number, number, number], life: number,
    size: number, drag: number, ay: number, ramp: number, stretch: number, heat: number, delay = 0, cell: number = CELL.STAR, alpha = 1,
  ): boolean {
    if (this.count >= this.budget) return false;
    const s = this.s;
    s.reset();
    s.x = px;
    s.y = py;
    s.z = pz;
    s.vx = dir.x * speed + this.ix;
    s.vy = dir.y * speed + this.iy;
    s.vz = dir.z * speed + this.iz;
    s.drag = drag;
    s.ay = ay;
    s.delay = delay;
    s.life = life;
    s.size0 = size;
    s.size1 = size * 0.4;
    s.cell = cell;
    s.ramp = ramp;
    s.heat = heat;
    s.stretch = stretch;
    s.tint(c[0], c[1], c[2], alpha);
    this.pool.emit(s, this.now);
    this.count++;
    if (delay + life > this.life) this.life = delay + life;
    return true;
  }

  /** Where a star launched from p with velocity v (drag k, vertical accel ay) is after t s (the GPU's closed form). */
  private at(p: THREE.Vector3, vx: number, vy: number, vz: number, k: number, ay: number, t: number, out: THREE.Vector3): THREE.Vector3 {
    const e = Math.exp(-k * t);
    const f = (1 - e) / k;
    const term = ay / k;
    return out.set(p.x + vx * f, p.y + term * t + (vy - term) * f, p.z + vz * f);
  }

  /** The white-hot core flash sprite (and the rim glow in the shell's colour). */
  flash(P: THREE.Vector3, c: readonly [number, number, number], size: number, heat: number, now: number): void {
    const s = this.s;
    s.reset();
    s.pos(P);
    s.life = 0.32;
    s.size0 = size * 0.35;
    s.size1 = size;
    s.cell = CELL.GLOW;
    s.ramp = RAMP.FW_FLASH;
    s.heat = heat;
    s.tint(0.5 + 0.5 * c[0], 0.5 + 0.5 * c[1], 0.5 + 0.5 * c[2], 1);
    this.pool.emit(s, now);
    s.life = 0.9;
    s.size0 = size * 0.8;
    s.size1 = size * 1.7;
    s.heat = heat * 0.25;
    s.tint(c[0], c[1], c[2], 0.55);
    this.pool.emit(s, now);
  }

  /**
   * One burst at P (LOCAL). `inherit` = the shell's velocity (stars keep 30 %), q = star share (quality), budget = max
   * records to write, big = calibre (1 = normal, 1.3 finale, 0.6 stray). Returns the records written (`count`).
   */
  burst(kind: number, P: THREE.Vector3, inherit: THREE.Vector3, c1: number, c2: number, q: number, big: number, budget: number, now: number): number {
    this.count = 0;
    this.life = 0;
    this.budget = Math.max(0, budget);
    this.now = now;
    this.ix = inherit.x * 0.3;
    this.iy = inherit.y * 0.3;
    this.iz = inherit.z * 0.3;
    const C = FW.patterns;
    const A = COLORS[c1] ?? COLORS[0];
    const B = COLORS[c2] ?? COLORS[GOLD];
    const sp = C.speed * Math.sqrt(big);
    const k = C.drag;
    const sz = C.size * big;
    const heat = C.heat;
    const L = C.life;
    const N = C.stars;
    const n = (base: number) => Math.max(3, Math.round(base * q));
    const x = P.x, y = P.y, z = P.z;
    switch (kind) {
      case PAT.CHRYS: {
        const m = n(N.chrys / 3);
        for (let i = 0; i < m; i++) {
          randDir(_d);
          const v = sp * (0.9 + Math.random() * 0.15);
          const life = L.chrys * (0.9 + Math.random() * 0.2);
          if (!this.star(x, y, z, _d, v, A, life, sz, k, -4.5, RAMP.FW_STAR, 0.04, heat)) break;
          // the trailing tails: the same path, born later (they hang behind the star)
          this.star(x, y, z, _d, v, COLORS[GOLD], life * 0.7, sz * 0.5, k, -4.5, RAMP.SPARK, 0.12, 3, 0.08, CELL.SPARK);
          this.star(x, y, z, _d, v, COLORS[GOLD], life * 0.55, sz * 0.35, k, -4.5, RAMP.SPARK, 0.12, 2.5, 0.17, CELL.SPARK);
        }
        break;
      }
      case PAT.WILLOW: {
        const m = n(N.willow / 3);
        for (let i = 0; i < m; i++) {
          randDir(_d);
          if (_d.y < -0.3) _d.y = -_d.y * 0.5;
          const v = sp * 0.85 * (0.85 + Math.random() * 0.2);
          const life = L.willow * (0.8 + Math.random() * 0.4);
          if (!this.star(x, y, z, _d, v, COLORS[WHITE], life, sz * 0.9, 2.1, -3.2, RAMP.EMBER, 0.3, 4.5, 0, CELL.SPARK)) break;
          this.star(x, y, z, _d, v, COLORS[WHITE], life * 0.85, sz * 0.6, 2.1, -3.2, RAMP.EMBER, 0.3, 3, 0.18, CELL.SPARK);
          this.star(x, y, z, _d, v, COLORS[WHITE], life * 0.7, sz * 0.4, 2.1, -3.2, RAMP.EMBER, 0.3, 2.2, 0.4, CELL.SPARK);
        }
        break;
      }
      case PAT.RING: {
        // a disc that mostly faces the camera (so it reads as a ring), tilted at random
        _n.copy(this.fwd).multiplyScalar(-1).addScaledVector(randDir(_p), 0.65).normalize();
        _u.set(0, 1, 0).cross(_n);
        if (_u.lengthSq() < 1e-4) _u.set(1, 0, 0);
        _u.normalize();
        _w.copy(_n).cross(_u).normalize();
        const m = n(N.ring);
        for (let i = 0; i < m; i++) {
          const a = (i / m) * Math.PI * 2;
          _d.copy(_u).multiplyScalar(Math.cos(a)).addScaledVector(_w, Math.sin(a));
          if (!this.star(x, y, z, _d, sp * 1.05, A, L.ring * (0.95 + Math.random() * 0.1), sz, k, -3.5, RAMP.FW_STAR, 0.03, heat)) break;
        }
        for (let i = 0; i < 8; i++) this.star(x, y, z, randDir(_d), sp * 0.15, B, L.ring * 0.8, sz, k, -3, RAMP.FW_STAR, 0, heat);
        break;
      }
      case PAT.PALM: {
        // thick gold comets curving out and down like palm fronds
        const m = Math.max(5, Math.round(N.palm * (0.6 + 0.4 * q)));
        const a0 = Math.random() * Math.PI * 2;
        for (let i = 0; i < m; i++) {
          const a = a0 + (i / m) * Math.PI * 2;
          const el = 0.25 + Math.random() * 0.35;
          _d.set(Math.cos(a) * Math.cos(el), Math.sin(el), Math.sin(a) * Math.cos(el));
          const v = sp * 0.95;
          if (!this.star(x, y, z, _d, v, COLORS[GOLD], L.palm, sz * 1.9, 0.95, -9, RAMP.FW_STAR, 0.06, heat * 1.2)) break;
          for (let t = 1; t <= 9; t++) this.star(x, y, z, _d, v, COLORS[GOLD], L.palm * (1 - t * 0.06), sz * (1.4 - t * 0.12), 0.95, -9, RAMP.SPARK, 0.1, 3, t * 0.045, CELL.SPARK);
        }
        // the coconut: a puff of colour in the crown
        for (let i = 0; i < 10; i++) this.star(x, y, z, randDir(_d), sp * 0.3, A, L.palm * 0.6, sz, k, -4, RAMP.FW_STAR, 0, heat);
        break;
      }
      case PAT.CROSSETTE: {
        // primaries fly out, then each splits into 4 at `ts` (children born at the closed-form point)
        const m = Math.max(6, Math.round(N.crossette * (0.6 + 0.4 * q)));
        const ts = 0.8;
        for (let i = 0; i < m; i++) {
          randDir(_d);
          const v = sp * 0.9;
          if (!this.star(x, y, z, _d, v, A, ts + 0.05, sz * 1.2, k, -4, RAMP.FW_STAR, 0.05, heat)) break;
          const vx = _d.x * v + this.ix, vy = _d.y * v + this.iy, vz = _d.z * v + this.iz;
          this.at(P, vx, vy, vz, k, -4, ts, _p);
          const e = Math.exp(-k * ts);
          // a frame around the primary's direction of travel
          _u.set(0, 1, 0).cross(_d);
          if (_u.lengthSq() < 1e-4) _u.set(1, 0, 0);
          _u.normalize();
          _w.copy(_d).cross(_u).normalize();
          const sx = this.ix, sy = this.iy, sz2 = this.iz;
          this.ix = vx * e;
          this.iy = vy * e;
          this.iz = vz * e;
          for (let c = 0; c < 4; c++) {
            const s = c < 2 ? 1 : -1;
            _n.copy(c % 2 ? _u : _w).multiplyScalar(s);
            this.star(_p.x, _p.y, _p.z, _n, sp * 0.45, c % 2 ? A : B, L.crossette, sz, k, -4.5, RAMP.FW_STAR, 0.05, heat, ts);
          }
          this.ix = sx;
          this.iy = sy;
          this.iz = sz2;
        }
        break;
      }
      case PAT.STROBE: {
        const m = n(N.strobe);
        for (let i = 0; i < m; i++) {
          if (!this.star(x, y, z, randDir(_d), sp * (0.45 + Math.random() * 0.25), COLORS[WHITE], L.strobe * (0.8 + Math.random() * 0.4), sz * 1.1, k, -2, RAMP.FW_STROBE, 0, heat * 1.3, 0.15 + Math.random() * 0.4, CELL.STAR)) break;
        }
        break;
      }
      case PAT.HEART:
      case PAT.SMILEY:
      case PAT.WORD: {
        const pts = kind === PAT.HEART ? HEART : kind === PAT.SMILEY ? SMILEY : SKY_WORD;
        const word = kind === PAT.WORD;
        // final size R m ≈ speed / drag: stars grow the shape from the centre, then hang
        const R = (word ? 70 : 55) * Math.sqrt(big);
        const kk = word ? 2.6 : 1.9;
        const col = word ? COLORS[GOLD] : A;
        const life = word ? 5 : L.shape;
        for (let i = 0; i < pts.length; i += 2) {
          const sx = pts[i], sy = pts[i + 1];
          _d.copy(this.right).multiplyScalar(sx).addScaledVector(this.up, sy);
          const len = _d.length();
          if (len > 1e-4) _d.multiplyScalar(1 / len);
          const delay = word ? (sx + 1.6) * 0.32 : 0;
          if (!this.star(x, y, z, _d, R * kk * len, col, life, sz * (word ? 1.5 : 1.15), kk, word ? -0.5 : -1.2, RAMP.FW_STAR, 0, heat * 1.2, delay)) break;
          if (word) this.star(x, y, z, _d, R * kk * len, COLORS[GOLD], life * 0.8, sz * 0.6, kk, -2.6, RAMP.EMBER, 0.2, 3, delay + 0.5, CELL.SPARK);
        }
        break;
      }
      case PAT.CRACKLE: {
        const m = n(N.crackle / 2);
        for (let i = 0; i < m; i++) {
          randDir(_d);
          const v = sp * (0.8 + Math.random() * 0.2);
          if (!this.star(x, y, z, _d, v, COLORS[GOLD], L.crackle, sz * 0.9, k, -4.5, RAMP.FW_STAR, 0.05, heat)) break;
          // the pop where that star burns out (closed form at its end), a beat later
          const life = L.crackle * (0.9 + Math.random() * 0.5);
          this.at(P, _d.x * v + this.ix, _d.y * v + this.iy, _d.z * v + this.iz, k, -4.5, life, _p);
          randDir(_n);
          this.star(_p.x, _p.y, _p.z, _n, 4, COLORS[WHITE], 0.3 + Math.random() * 0.25, sz * 1.3, 2, -2, RAMP.GLINT, 0, heat * 1.4, life, CELL.STAR);
        }
        break;
      }
      case PAT.SALUTE: {
        for (let i = 0; i < n(24); i++) this.star(x, y, z, randDir(_d), sp * 0.6, COLORS[WHITE], 0.45, sz * 1.2, 2.5, -3, RAMP.GLINT, 0.05, heat * 1.5);
        break;
      }
      default: {
        // PEONY: a sphere of stars + a pistil of the second colour inside (two-colour on bigger shells)
        const m = n(N.peony);
        const pistil = big >= 1 ? Math.round(m * 0.3) : 0;
        for (let i = 0; i < m - pistil; i++) {
          if (!this.star(x, y, z, randDir(_d), sp * (0.92 + Math.random() * 0.12), A, L.peony * (0.85 + Math.random() * 0.3), sz, k, -4, RAMP.FW_STAR, 0.04, heat)) break;
        }
        for (let i = 0; i < pistil; i++) {
          if (!this.star(x, y, z, randDir(_d), sp * 0.5, B, L.peony * 0.8, sz * 0.9, k, -4, RAMP.FW_STAR, 0.03, heat)) break;
        }
      }
    }
    return this.count;
  }

  /** A rising shell's trail puff (LOCAL), born now: gold sparks drifting down. */
  trail(px: number, py: number, pz: number, vx: number, vy: number, vz: number, now: number, heavy: boolean): void {
    const s = this.s;
    s.reset();
    s.x = px;
    s.y = py;
    s.z = pz;
    s.vx = vx * 0.08 + (Math.random() - 0.5) * 2;
    s.vy = vy * 0.08 - 1 - Math.random() * 2;
    s.vz = vz * 0.08 + (Math.random() - 0.5) * 2;
    s.ay = -4;
    s.drag = 1.2;
    s.life = 0.5 + Math.random() * 0.5;
    s.size0 = heavy ? 1.6 : 1;
    s.size1 = 0.2;
    s.cell = CELL.SPARK;
    s.ramp = RAMP.EMBER;
    s.heat = 3.5;
    s.stretch = 0.05;
    s.tint(1, 1, 1, 1);
    this.pool.emit(s, now);
  }

  /** The rising head: one hot spark on the shell's exact closed-form path (drag k, gravity g) until the burst. */
  head(P: THREE.Vector3, vx: number, vy: number, vz: number, k: number, g: number, life: number, now: number, heavy: boolean): void {
    const s = this.s;
    s.reset();
    s.pos(P);
    s.vx = vx;
    s.vy = vy;
    s.vz = vz;
    s.drag = k;
    s.ay = -g;
    s.life = life;
    s.size0 = heavy ? 2.2 : 1.5;
    s.size1 = heavy ? 1.6 : 1.1;
    s.cell = CELL.SPARK;
    s.ramp = RAMP.SPARK;
    s.heat = 6;
    s.stretch = 0.035;
    s.tint(1, 0.95, 0.8, 1);
    this.pool.emit(s, now);
    // the muzzle flash at the mortar
    s.reset();
    s.pos(P);
    s.life = 0.22;
    s.size0 = 3;
    s.size1 = 6;
    s.cell = CELL.GLOW;
    s.ramp = RAMP.FLASH;
    s.heat = 4;
    this.pool.emit(s, now);
  }

  /** Reflection streak on the water: soft ground-aligned glows from the mirror point toward the camera. */
  streak(mx: number, my: number, mz: number, dx: number, dz: number, c: readonly [number, number, number], life: number, now: number): number {
    const s = this.s;
    let w = 0;
    for (let i = 0; i < 5; i++) {
      const f = (i - 1) * (6 + i * 3);
      s.reset();
      s.x = mx + dx * f;
      s.y = my;
      s.z = mz + dz * f;
      s.life = life * (1 - i * 0.12);
      s.size0 = 7 + i * 2.5;
      s.size1 = s.size0 * 1.15;
      s.rot = Math.random() * 6.28;
      s.cell = CELL.GLOW;
      s.ramp = RAMP.FW_FLASH;
      s.heat = 2.2 - i * 0.3;
      s.stretch = -1;
      s.tint(c[0], c[1], c[2], 0.8);
      this.pool.emit(s, now);
      w++;
    }
    return w;
  }
}
