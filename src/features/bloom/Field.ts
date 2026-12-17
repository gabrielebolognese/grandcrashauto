import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { CONFIG } from '../../config';
import { Rng } from '../../core/rng';
import { BC, PALETTES, type BloomColor, type BloomSize } from './config';

/**
 * T4-N03 · one bloom field: its spires as SoA arrays in ABSOLUTE coordinates (a field rebuilds the same after an origin
 * shift or a teleport back), the lobed front (arrival time per spire), the building lots it impales and its 64 m tiles
 * (collider streaming entries + D01 destructibles). Generation is sliced (a generator run by ctx.tasks) while the seed
 * falls; the front only starts on spires that exist.
 */

export const S_PENDING = 0;
export const S_GROWING = 1;
export const S_GROWN = 2;
export const S_STUMP = 3;
export const S_GONE = 4;

export const F_RAMP = 1;
export const F_FLOE = 2;
export const F_CROWN = 4;
export const F_PIERCE = 8;
export const F_ROAD = 16;

export const TILE = 64;
const SALT = 0xb1003;

export interface LotRef {
  set: string;
  lot: number;
  ax: number;
  az: number;
  y: number;
  h: number;
  size: number;
  arrive: number;
  done: boolean;
}

export interface Tile {
  key: number;
  tx: number;
  tz: number;
  /** Every spire in the tile (D01 hits resolve to these). */
  all: number[];
  /** Spires with a collider, in build order (index = position in the streamed entry's collider list). */
  col: number[];
  entry: number;
  d01: DestructibleHandle | null;
  minY: number;
  maxY: number;
  trees: boolean;
  /** Spires of `col` still pending / growing (the entry is registered when it reaches 0, then kept in sync). */
  left: number;
}

export type FieldPhase = 'seed' | 'grow' | 'grown' | 'shatter' | 'dead';

const tileKey = (tx: number, tz: number): number => (tx + 0x8000) * 0x10000 + (tz + 0x8000);

export class Field {
  /** Small stable index (slot ownership in the pool: fi · 2^20 + spire). */
  fi = 0;
  phase: FieldPhase = 'seed';
  /** Field clock (game s since impact; frozen with "Freeze growth"). */
  t = 0;
  /** Game time the field was created. */
  born = 0;
  y0 = 0;
  n = 0;
  readonly cap: number;
  readonly ax: Float64Array;
  readonly az: Float64Array;
  readonly by: Float32Array;
  readonly h: Float32Array;
  readonly r: Float32Array;
  readonly yaw: Float32Array;
  readonly lean: Float32Array;
  readonly d: Float32Array;
  readonly arrive: Float32Array;
  readonly growT: Float32Array;
  readonly start: Float32Array;
  readonly stumpF: Float32Array;
  readonly slot: Int32Array;
  readonly state: Uint8Array;
  readonly flags: Uint8Array;
  readonly hue: Uint8Array;
  readonly tile: Int32Array;
  readonly tileK: Int16Array;
  order: Uint32Array = new Uint32Array(0);
  ptr = 0;
  readonly growers: Int32Array;
  growing = 0;
  readonly lots: LotRef[] = [];
  lotPtr = 0;
  readonly tiles: Tile[] = [];
  readonly tileMap = new Map<number, number>();
  genDone = false;
  crown = -1;
  /** Farthest distance the front has reached (m). */
  reach = 0;
  // resonance
  sing = 0;
  singFed = 0;
  trigX = 0;
  trigZ = 0;
  // shatter chain
  chainOrder: Uint32Array | null = null;
  chainDist: Float32Array | null = null;
  chainPtr = 0;
  chainR = 0;
  chainX = 0;
  chainZ = 0;
  crownFell = false;
  readonly lobes = new Float32Array(12);
  readonly palette: readonly number[];
  readonly cell: number;

  constructor(
    readonly id: number,
    readonly size: BloomSize,
    readonly R: number,
    readonly color: BloomColor,
    readonly cx: number,
    readonly cz: number,
    poolCap: number,
  ) {
    this.cap = Math.max(64, Math.floor(poolCap * BC.share[size])) + 64;
    const N = this.cap;
    this.ax = new Float64Array(N);
    this.az = new Float64Array(N);
    this.by = new Float32Array(N);
    this.h = new Float32Array(N);
    this.r = new Float32Array(N);
    this.yaw = new Float32Array(N);
    this.lean = new Float32Array(N);
    this.d = new Float32Array(N);
    this.arrive = new Float32Array(N);
    this.growT = new Float32Array(N);
    this.start = new Float32Array(N);
    this.stumpF = new Float32Array(N);
    this.slot = new Int32Array(N).fill(-1);
    this.state = new Uint8Array(N);
    this.flags = new Uint8Array(N);
    this.hue = new Uint8Array(N);
    this.tile = new Int32Array(N).fill(-1);
    this.tileK = new Int16Array(N).fill(-1);
    this.growers = new Int32Array(N);
    this.palette = PALETTES[color] ?? PALETTES.mixed;
    this.trigX = cx;
    this.trigZ = cz;
    const rng = Rng.from(CONFIG.game.seed, Math.round(cx), Math.round(cz), SALT);
    for (let k = 0; k < 12; k++) this.lobes[k] = rng.range(BC.speed[0], BC.speed[1]);
    // the lattice cell grows with the field so the spire count fits its share of the pool
    const want = Math.PI * R * R * BC.density * 1.6;
    this.cell = Math.max(BC.cell, Math.sqrt(want / (0.866 * (N - 64))));
  }

  /** Front speed toward (dx, dz) from the centre (m/s): 12 seeded lobes, cosine-blended. */
  lobeSpeed(dx: number, dz: number): number {
    let a = Math.atan2(dz, dx) / (Math.PI * 2);
    if (a < 0) a += 1;
    const f = a * 12;
    const k0 = Math.floor(f) % 12;
    const k1 = (k0 + 1) % 12;
    const u = f - Math.floor(f);
    const w = 0.5 - 0.5 * Math.cos(u * Math.PI);
    return this.lobes[k0] * (1 - w) + this.lobes[k1] * w;
  }

  /** Vertical height of spire i (m). */
  vh(i: number): number {
    return this.h[i] * Math.cos(this.lean[i]);
  }

  private arriveAt(dx: number, dz: number, y: number, road: boolean): number {
    const d = Math.sqrt(dx * dx + dz * dz);
    let s = this.lobeSpeed(dx, dz);
    if (road) s *= BC.roadBoost;
    const grade = (y - this.y0) / Math.max(5, d);
    if (grade > 0) s *= Math.max(0.3, 1 - BC.gradePenalty * grade);
    return d / s;
  }

  private add(ax: number, az: number, by: number, h: number, r: number, yaw: number, lean: number, flags: number, hue: number, arrive: number, growT: number): number {
    if (this.n >= this.cap) return -1;
    const i = this.n++;
    this.ax[i] = ax;
    this.az[i] = az;
    this.by[i] = by;
    this.h[i] = h;
    this.r[i] = r;
    this.yaw[i] = yaw;
    this.lean[i] = lean;
    const dx = ax - this.cx, dz = az - this.cz;
    this.d[i] = Math.sqrt(dx * dx + dz * dz);
    this.arrive[i] = arrive;
    this.growT[i] = growT;
    this.state[i] = S_PENDING;
    this.flags[i] = flags;
    this.hue[i] = hue;
    this.slot[i] = -1;
    return i;
  }

  /** Sink so the up-facing face of a leaning spire starts at the ground (ramps). */
  private static sink(r: number, lean: number): number {
    return 0.9 * r * Math.sin(lean) + 0.35;
  }

  private growS(h: number, rng: Rng): number {
    return BC.growS[0] + (BC.growS[1] - BC.growS[0]) * Math.min(1, h / 60) * (0.7 + 0.3 * rng.next());
  }

  /** Sliced generation (ctx.tasks). Yields every few dozen cells. */
  *generate(ctx: GameContext): Generator<void, void, void> {
    const off = ctx.origin.offset;
    const W = ctx.world;
    const ground = (lx: number, lz: number): number => {
      try {
        const g = W.groundHeightAt(lx, lz);
        return Number.isFinite(g) ? g : 0;
      } catch {
        return 0;
      }
    };
    this.y0 = ground(this.cx - off.x, this.cz - off.z);
    const pal = this.palette.length;
    // ── 1. building lots (D02) inside the field: footprint grid + impale list ──
    const foot: number[] = []; // abs cx, cz, half w, half d, yaw
    const grid = new Map<number, number[]>();
    const lotMap = new Map<string, LotRef>();
    const cd = ctx.cityDamage;
    if (cd) {
      try {
        const cl = new THREE.Vector3(this.cx - off.x, this.y0, this.cz - off.z);
        cd.forEachSection(cl, this.R, (set, lotId, s) => {
          const ax = s.cx + off.x, az = s.cz + off.z;
          const k = foot.length / 5;
          foot.push(ax, az, s.w / 2 + 1, s.d / 2 + 1, s.yaw);
          const hr = Math.max(s.w, s.d) / 2 + 1;
          for (let gx = Math.floor((ax - hr) / 32); gx <= Math.floor((ax + hr) / 32); gx++) {
            for (let gz = Math.floor((az - hr) / 32); gz <= Math.floor((az + hr) / 32); gz++) {
              const key = tileKey(gx, gz);
              let l = grid.get(key);
              if (!l) grid.set(key, (l = []));
              l.push(k);
            }
          }
          const lk = `${set}#${lotId}`;
          const top = s.y + s.h;
          const L = lotMap.get(lk);
          if (!L) {
            lotMap.set(lk, { set, lot: lotId, ax, az, y: s.y, h: top - s.y, size: Math.max(s.w, s.d), arrive: 0, done: false });
          } else {
            L.h = Math.max(L.h, top - L.y);
            L.size = Math.max(L.size, Math.max(s.w, s.d));
          }
        });
      } catch {
        /* no city here */
      }
    }
    yield;
    const inBuilding = (ax: number, az: number): boolean => {
      const l = grid.get(tileKey(Math.floor(ax / 32), Math.floor(az / 32)));
      if (!l) return false;
      for (const k of l) {
        const o = k * 5;
        const dx = ax - foot[o], dz = az - foot[o + 1];
        const c = Math.cos(foot[o + 4]), s = Math.sin(foot[o + 4]);
        const lx = dx * c - dz * s, lz = dx * s + dz * c;
        if (Math.abs(lx) < foot[o + 2] && Math.abs(lz) < foot[o + 3]) return true;
      }
      return false;
    };
    // ── 2. the crown spire ──
    {
      const rng = Rng.from(CONFIG.game.seed, Math.round(this.cx), Math.round(this.cz), SALT + 1);
      const H = this.R >= 450 ? BC.crownBig : BC.crownSmall;
      const r = H * 0.045;
      const lean = rng.range(0.03, 0.08);
      this.crown = this.add(this.cx, this.cz, this.y0 - Field.sink(r, lean) - 2, H, r, rng.range(0, Math.PI * 2), lean, F_CROWN, rng.int(0, pal - 1), 0.4, 3.2);
      // its root cluster
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * Math.PI * 2 + rng.range(-0.3, 0.3);
        const h = H * rng.range(0.15, 0.4);
        const rr = h * 0.06 + 0.5;
        const ln = rng.range(0.3, 0.6);
        this.add(this.cx + Math.sin(a) * r * 0.6, this.cz + Math.cos(a) * r * 0.6, this.y0 - Field.sink(rr, ln), h, rr, a, ln, 0, rng.int(0, pal - 1), 0.6 + k * 0.08, this.growS(h, rng));
      }
    }
    // ── 3. the hex lattice (ABSOLUTE cells, seeded per cell) ──
    const c = this.cell;
    const rowH = c * 0.866;
    const j0 = Math.floor((this.cz - this.R) / rowH), j1 = Math.ceil((this.cz + this.R) / rowH);
    const i0 = Math.floor((this.cx - this.R) / c) - 1, i1 = Math.ceil((this.cx + this.R) / c) + 1;
    let work = 0;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        if (this.n >= this.cap - 8) break;
        const rng = Rng.from(CONFIG.game.seed, i, j, SALT);
        const x0 = (i + (j & 1) * 0.5) * c, z0 = j * rowH;
        const dx0 = x0 - this.cx, dz0 = z0 - this.cz;
        const d0 = Math.sqrt(dx0 * dx0 + dz0 * dz0);
        if (d0 > this.R || d0 < 14) continue;
        if (rng.next() > BC.density) continue;
        const ax = x0 + rng.range(-0.35, 0.35) * c, az = z0 + rng.range(-0.35, 0.35) * c;
        const lx = ax - off.x, lz = az - off.z;
        work++;
        let water = false;
        try {
          water = W.isDeepWater(lx, lz);
        } catch {
          water = false;
        }
        const dx = ax - this.cx, dz = az - this.cz;
        const d = Math.sqrt(dx * dx + dz * dz);
        const hue = rng.int(0, pal - 1);
        if (water) {
          if (rng.next() < 0.6) {
            let wy = 0;
            try {
              const w = ctx.terrain?.waterAt?.(lx, lz);
              if (w !== null && w !== undefined && Number.isFinite(w)) wy = w;
            } catch {
              /* sea level */
            }
            this.add(ax, az, wy - 0.35, rng.range(0.6, 1.1), rng.range(1.8, 3.6), rng.range(0, 6.28), 0, F_FLOE, hue, d / this.lobeSpeed(dx, dz) + rng.next() * 0.3, 0.3);
          }
          continue;
        }
        if (foot.length && inBuilding(ax, az)) continue;
        const gy = ground(lx, lz);
        let road = false;
        try {
          road = W.surfaceAt(lx, lz) === 'asphalt';
        } catch {
          road = false;
        }
        const arrive = this.arriveAt(dx, dz, gy, road) + rng.next() * 0.25;
        const edge = 1 - 0.55 * (d / this.R) * (d / this.R);
        const pickH = (): number => {
          const u = rng.next();
          const h = u < 0.7 ? rng.range(2, 12) : u < 0.95 ? rng.range(12, 45) : rng.range(45, 120);
          return Math.max(2, h * edge);
        };
        const fl = road ? F_ROAD : 0;
        if (rng.next() < BC.clusterChance) {
          const count = rng.int(3, 7);
          const yaw0 = rng.range(0, Math.PI * 2);
          const hMain = pickH() * 1.2;
          for (let k = 0; k < count && this.n < this.cap; k++) {
            const h = k === 0 ? hMain : hMain * rng.range(0.3, 0.85);
            const lean = k === 0 ? rng.range(0, 0.12) : rng.range(0.17, 0.61);
            const r = h * 0.07 + 0.35;
            this.add(ax + rng.range(-0.4, 0.4), az + rng.range(-0.4, 0.4), gy - Field.sink(r, lean), h, r, yaw0 + (k * Math.PI * 2) / count + rng.range(-0.4, 0.4), lean, fl, hue, arrive + k * 0.05, this.growS(h, rng));
          }
        } else if (rng.next() < BC.rampChance) {
          // a ramp: long, wide, leaning 58–72° (an 18–32° slope up its top face)
          const L = rng.range(25, 110) * Math.max(0.5, edge);
          const lean = rng.range(1.01, 1.26);
          const r = rng.range(3.4, 5);
          // lean toward the outside of the field (you drive up from the centre side… or the other way round)
          const out = Math.atan2(dx, dz) + rng.range(-0.6, 0.6) + (rng.next() < 0.5 ? Math.PI : 0);
          this.add(ax, az, gy - Field.sink(r, lean), L, r, out, lean, fl | F_RAMP, hue, arrive, this.growS(L, rng) + 0.2);
        } else {
          const h = pickH();
          const lean = rng.range(0, 0.38);
          const r = h * 0.075 + 0.35;
          this.add(ax, az, gy - Field.sink(r, lean), h, r, rng.range(0, Math.PI * 2), lean, fl, hue, arrive, this.growS(h, rng));
        }
        if (work % 40 === 0) yield;
      }
    }
    // ── 4. impaled lots: a cluster bursts through each ──
    for (const L of lotMap.values()) {
      if (this.n >= this.cap - 6) break;
      const dx = L.ax - this.cx, dz = L.az - this.cz;
      L.arrive = this.arriveAt(dx, dz, L.y, false);
      this.lots.push(L);
      const rng = Rng.from(CONFIG.game.seed, Math.round(L.ax), Math.round(L.az), SALT + 2);
      const count = rng.int(3, 5);
      const yaw0 = rng.range(0, Math.PI * 2);
      for (let k = 0; k < count; k++) {
        const h = (L.h + 20) * (k === 0 ? 1.15 : rng.range(0.55, 0.95)) + rng.range(0, 12);
        const lean = k === 0 ? rng.range(0.02, 0.12) : rng.range(0.15, 0.4);
        const r = Math.max(1.6, Math.min(L.size * 0.12, h * 0.05 + 1));
        const j = L.size * 0.2;
        this.add(L.ax + rng.range(-j, j), L.az + rng.range(-j, j), L.y - Field.sink(r, lean) - 1, h, r, yaw0 + (k * Math.PI * 2) / count, lean, F_PIERCE, rng.int(0, pal - 1), L.arrive + 0.05 + k * 0.07, 0.45 + k * 0.05);
      }
    }
    this.lots.sort((a, b) => a.arrive - b.arrive);
    yield;
    // ── 5. arrival order ──
    const idx: number[] = new Array(this.n);
    for (let i = 0; i < this.n; i++) idx[i] = i;
    const A = this.arrive;
    idx.sort((a, b) => A[a] - A[b]);
    this.order = Uint32Array.from(idx);
    // ── 6. tiles ──
    for (let i = 0; i < this.n; i++) {
      const tx = Math.floor(this.ax[i] / TILE), tz = Math.floor(this.az[i] / TILE);
      const key = tileKey(tx, tz);
      let ti = this.tileMap.get(key);
      if (ti === undefined) {
        ti = this.tiles.length;
        this.tileMap.set(key, ti);
        this.tiles.push({ key, tx, tz, all: [], col: [], entry: -1, d01: null, minY: Infinity, maxY: -Infinity, trees: false, left: 0 });
      }
      const T = this.tiles[ti];
      this.tile[i] = ti;
      T.all.push(i);
      T.minY = Math.min(T.minY, this.by[i]);
      T.maxY = Math.max(T.maxY, this.by[i] + this.vh(i) + 2);
      if (!(this.flags[i] & F_FLOE) && this.vh(i) >= 2.5 && T.col.length < 0x7fff) {
        this.tileK[i] = T.col.length;
        T.col.push(i);
        T.left++;
      }
    }
    this.genDone = true;
  }
}
