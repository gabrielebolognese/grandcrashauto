import type { GameContext } from '../../game/contracts';
import { WILDFIRE } from './config';
import { EASE_MAX, isBreak, K_BRUSH, K_BUILDING, K_DIRT, K_FIELD, K_FOREST, K_GRASS, K_NONE, K_PARK, sampleCell, type BldInfo, type CellSample } from './fuel';

/**
 * D05 · the fire grid: a sparse map of 16 m cells keyed by ABSOLUTE cell index (no origin shift needed) into SoA
 * arrays. Cells are created lazily (sampled when a burning neighbour first threatens them, or by an ignition) and
 * live as FRESH → BURNING → BURNT (scar) → freed (scar life / caps / distance). Burning cells are processed
 * round-robin at 4 Hz each (spread to the 8 neighbours, burn-out), clusters are rebuilt at 2 Hz on a 64 m super-grid.
 */

export const CELL = 16;
export const HALF = CELL / 2;
const OFF = 1 << 20;
const MUL = 1 << 21;
export const keyOf = (ix: number, iz: number): number => (ix + OFF) * MUL + (iz + OFF);

export const S_FREE = 0;
export const S_FRESH = 1;
export const S_BURNING = 2;
export const S_BURNT = 3;

/** flags */
export const F_CHARRED = 1;
export const F_DOUSED = 2;
export const F_CORNERS = 4;

const DX = [1, -1, 0, 0, 1, 1, -1, -1];
const DZ = [0, 0, 1, -1, 1, -1, 1, -1];
const DL = [16, 16, 16, 16, 22.627, 22.627, 22.627, 22.627];
const OPP = [1, 0, 3, 2, 7, 6, 5, 4];

/** Per-frame inputs of the spread step (filled by the system, REUSED). */
export interface StepEnv {
  now: number;
  rain: number;
  wet: number;
  /** Spread multiplier from the burning cap (1 = room, → 0.1 at the cap). */
  capScale: number;
  /** Wind term per direction (8). */
  windF: Float32Array;
  /** Focus ABSOLUTE x/z and the freeze distance² (m²). */
  fax: number;
  faz: number;
  freeze2: number;
}

/** Cluster super-grid (64 m) + components. */
const SUP_CAP = 1024;
const SUP_HASH = 4096;
export const CLU_CAP = 256;

export class FireGrid {
  readonly cap: number;
  readonly map = new Map<number, number>();
  readonly ix: Int32Array;
  readonly iz: Int32Array;
  readonly state: Uint8Array;
  readonly kind: Uint8Array;
  readonly tint: Uint8Array;
  readonly flags: Uint8Array;
  readonly edge: Uint16Array;
  readonly fuel: Float32Array;
  readonly ease: Float32Array;
  readonly y: Float32Array;
  readonly inten: Float32Array;
  readonly timer: Float32Array;
  readonly life: Float32Array;
  readonly lastT: Float32Array;
  readonly endT: Float32Array;
  readonly seed: Float32Array;
  readonly dmgT: Float32Array;
  /** Corner ground heights (−x−z, +x−z, +x+z, −x+z), sampled at ignition. */
  readonly cy: Float32Array;
  readonly gen: Uint32Array;
  readonly burnPos: Int32Array;
  readonly burnList: Int32Array;
  nBurning = 0;
  nBurnt = 0;
  nCells = 0;
  /** Buildings standing in cells (by cell index). */
  readonly bld = new Map<number, BldInfo>();
  /** Burnt cells waiting for charTrees (ring of cell indices + gens). */
  readonly charQ: Int32Array;
  readonly charG: Uint32Array;
  charHead = 0;
  charLen = 0;

  private free: Int32Array;
  private nFree: number;
  /** FIFO rings (cell, gen) in creation / burn-out order: eviction of the oldest fresh / burnt cells. */
  private freshQ: Int32Array;
  private freshG: Uint32Array;
  private fqHead = 0;
  private fqLen = 0;
  private burntQ: Int32Array;
  private burntG: Uint32Array;
  private bqHead = 0;
  private bqLen = 0;
  private cursor = 0;
  private stepAcc = 0;
  /** Samples left this frame (lazy cell creation + edge tests). */
  samplesLeft = 0;
  private readonly sample: CellSample = { fuel: 0, ease: 1, kind: 0, y: 0, tint: 0, bld: null };

  // clusters
  readonly supKey: Float64Array = new Float64Array(SUP_CAP);
  readonly supX: Int32Array = new Int32Array(SUP_CAP);
  readonly supZ: Int32Array = new Int32Array(SUP_CAP);
  readonly supN: Int32Array = new Int32Array(SUP_CAP);
  readonly supI: Float32Array = new Float32Array(SUP_CAP);
  readonly supAx: Float64Array = new Float64Array(SUP_CAP);
  readonly supAz: Float64Array = new Float64Array(SUP_CAP);
  readonly supY: Float64Array = new Float64Array(SUP_CAP);
  readonly supC: Int32Array = new Int32Array(SUP_CAP);
  nSup = 0;
  private hKey = new Float64Array(SUP_HASH);
  private hVal = new Int32Array(SUP_HASH);
  private hStamp = new Uint32Array(SUP_HASH);
  private stamp = 1;
  private bfs = new Int32Array(SUP_CAP);
  readonly cluN: Int32Array = new Int32Array(CLU_CAP);
  readonly cluI: Float32Array = new Float32Array(CLU_CAP);
  readonly cluAx: Float64Array = new Float64Array(CLU_CAP);
  readonly cluAz: Float64Array = new Float64Array(CLU_CAP);
  readonly cluY: Float32Array = new Float32Array(CLU_CAP);
  readonly cluR: Float32Array = new Float32Array(CLU_CAP);
  nClu = 0;

  /** Hooks (the system wires them): a cell burnt out / is being freed. */
  onBurnt: ((i: number) => void) | null = null;
  onFree: ((i: number) => void) | null = null;
  onIgnite: ((i: number) => void) | null = null;

  constructor(private ctx: GameContext, cap = 16384) {
    this.cap = cap;
    this.ix = new Int32Array(cap);
    this.iz = new Int32Array(cap);
    this.state = new Uint8Array(cap);
    this.kind = new Uint8Array(cap);
    this.tint = new Uint8Array(cap);
    this.flags = new Uint8Array(cap);
    this.edge = new Uint16Array(cap);
    this.fuel = new Float32Array(cap);
    this.ease = new Float32Array(cap);
    this.y = new Float32Array(cap);
    this.inten = new Float32Array(cap);
    this.timer = new Float32Array(cap);
    this.life = new Float32Array(cap);
    this.lastT = new Float32Array(cap);
    this.endT = new Float32Array(cap);
    this.seed = new Float32Array(cap);
    this.dmgT = new Float32Array(cap);
    this.cy = new Float32Array(cap * 4);
    this.gen = new Uint32Array(cap);
    this.burnPos = new Int32Array(cap).fill(-1);
    this.burnList = new Int32Array(cap);
    this.charQ = new Int32Array(512);
    this.charG = new Uint32Array(512);
    this.free = new Int32Array(cap);
    for (let i = 0; i < cap; i++) this.free[i] = cap - 1 - i;
    this.nFree = cap;
    this.freshQ = new Int32Array(cap);
    this.freshG = new Uint32Array(cap);
    this.burntQ = new Int32Array(cap);
    this.burntG = new Uint32Array(cap);
  }

  /** ABSOLUTE centre of a cell. */
  ax(i: number): number {
    return this.ix[i] * CELL + HALF;
  }
  az(i: number): number {
    return this.iz[i] * CELL + HALF;
  }

  find(ix: number, iz: number): number {
    const i = this.map.get(keyOf(ix, iz));
    return i === undefined ? -1 : i;
  }

  // ─────────────────────────────── cells ───────────────────────────────

  /** The cell at (ix, iz); created (sampled) when missing and the frame's sample budget allows. −1 = none. */
  cellAt(ix: number, iz: number, create: boolean): number {
    const key = keyOf(ix, iz);
    const got = this.map.get(key);
    if (got !== undefined) return got;
    if (!create || this.samplesLeft <= 0) return -1;
    this.samplesLeft--;
    const i = this.alloc();
    if (i < 0) return -1;
    const off = this.ctx.origin.offset;
    const s = sampleCell(this.ctx, ix * CELL + HALF - off.x, iz * CELL + HALF - off.z, this.sample);
    this.map.set(key, i);
    this.ix[i] = ix;
    this.iz[i] = iz;
    this.state[i] = S_FRESH;
    this.kind[i] = s.kind;
    this.tint[i] = s.tint;
    this.flags[i] = 0;
    this.edge[i] = 0;
    this.fuel[i] = s.fuel;
    this.ease[i] = s.ease;
    this.y[i] = s.y;
    this.inten[i] = 0;
    this.timer[i] = 0;
    this.life[i] = 0;
    this.seed[i] = Math.random();
    if (s.bld) this.bld.set(i, s.bld);
    this.nCells++;
    // FIFO of fresh cells (oldest evicted first when the pool is full)
    const q = (this.fqHead + this.fqLen) % this.cap;
    if (this.fqLen < this.cap) {
      this.freshQ[q] = i;
      this.freshG[q] = this.gen[i];
      this.fqLen++;
    }
    return i;
  }

  private alloc(): number {
    if (this.nFree > 0) return this.free[--this.nFree];
    // full: the oldest fresh cell goes, else the oldest scar
    while (this.fqLen > 0) {
      const i = this.freshQ[this.fqHead];
      const g = this.freshG[this.fqHead];
      this.fqHead = (this.fqHead + 1) % this.cap;
      this.fqLen--;
      if (this.gen[i] === g && this.state[i] === S_FRESH) {
        this.release(i);
        return this.free[--this.nFree];
      }
    }
    if (this.evictOldestBurnt()) return this.free[--this.nFree];
    return -1;
  }

  /** Free the oldest scar (FIFO). false = none. */
  evictOldestBurnt(): boolean {
    while (this.bqLen > 0) {
      const i = this.burntQ[this.bqHead];
      const g = this.burntG[this.bqHead];
      this.bqHead = (this.bqHead + 1) % this.cap;
      this.bqLen--;
      if (this.gen[i] === g && this.state[i] === S_BURNT) {
        this.release(i);
        return true;
      }
    }
    return false;
  }

  /** The oldest scar's burn-out time (−1 = none): scar life expiry. */
  oldestBurntT(): number {
    while (this.bqLen > 0) {
      const i = this.burntQ[this.bqHead];
      if (this.gen[i] === this.burntG[this.bqHead] && this.state[i] === S_BURNT) return this.endT[i];
      this.bqHead = (this.bqHead + 1) % this.cap;
      this.bqLen--;
    }
    return -1;
  }

  /** Free a cell (any state). */
  release(i: number): void {
    const st = this.state[i];
    if (st === S_FREE) return;
    if (st === S_BURNING) this.unlistBurning(i);
    if (st === S_BURNT) this.nBurnt--;
    this.onFree?.(i);
    this.map.delete(keyOf(this.ix[i], this.iz[i]));
    this.state[i] = S_FREE;
    this.gen[i]++;
    this.flags[i] = 0;
    this.edge[i] = 0;
    this.bld.delete(i);
    this.nCells--;
    this.free[this.nFree++] = i;
  }

  private unlistBurning(i: number): void {
    const p = this.burnPos[i];
    if (p < 0) return;
    const last = this.burnList[--this.nBurning];
    this.burnList[p] = last;
    this.burnPos[last] = p;
    this.burnPos[i] = -1;
  }

  /** Light a fresh cell. head 0..1 = a head start on the intensity ramp. */
  igniteCell(i: number, now: number, head: number): boolean {
    if (this.state[i] !== S_FRESH || !(this.fuel[i] > 0.02)) return false;
    const F = WILDFIRE;
    const k = this.kind[i];
    this.state[i] = S_BURNING;
    this.timer[i] = Math.max(0, Math.min(1, head)) * this.ramp(k) * 0.6;
    const b0 = F.burnS[0], b1 = F.burnS[1];
    this.life[i] = (b0 + (b1 - b0) * Math.random()) * Math.max(0.35, this.fuel[i]) * (k === K_BUILDING ? F.buildingLifeK : 1);
    this.inten[i] = 0;
    this.lastT[i] = now;
    this.dmgT[i] = now;
    this.burnPos[i] = this.nBurning;
    this.burnList[this.nBurning++] = i;
    if (!(this.flags[i] & F_CORNERS)) this.sampleCorners(i);
    this.onIgnite?.(i);
    return true;
  }

  /** Intensity ramp (s) by kind: grass and wheat flash up, buildings take hold slowly. */
  ramp(k: number): number {
    const r = WILDFIRE.rampS;
    return k === K_GRASS || k === K_FIELD || k === K_PARK ? r * 0.5 : k === K_BUILDING ? r * 1.6 : r;
  }

  sampleCorners(i: number): void {
    const off = this.ctx.origin.offset;
    const x0 = this.ix[i] * CELL - off.x, z0 = this.iz[i] * CELL - off.z;
    const w = this.ctx.world;
    const o = i * 4;
    const y = this.y[i];
    const g = (x: number, z: number): number => {
      try {
        const h = w.groundHeightAt(x, z);
        return Number.isFinite(h) && Math.abs(h - y) < 30 ? h : y;
      } catch {
        return y;
      }
    };
    this.cy[o] = g(x0, z0);
    this.cy[o + 1] = g(x0 + CELL, z0);
    this.cy[o + 2] = g(x0 + CELL, z0 + CELL);
    this.cy[o + 3] = g(x0, z0 + CELL);
    this.flags[i] |= F_CORNERS;
  }

  /** A burning cell burns out (or is put out: doused). */
  burnOut(i: number, now: number, doused: boolean): void {
    if (this.state[i] !== S_BURNING) return;
    this.unlistBurning(i);
    this.state[i] = S_BURNT;
    this.inten[i] = 0;
    this.endT[i] = now;
    if (doused) this.flags[i] |= F_DOUSED;
    this.nBurnt++;
    const q = (this.bqHead + this.bqLen) % this.cap;
    if (this.bqLen < this.cap) {
      this.burntQ[q] = i;
      this.burntG[q] = this.gen[i];
      this.bqLen++;
    }
    const k = this.kind[i];
    if (!doused && (k === K_FOREST || k === K_BRUSH || k === K_GRASS || k === K_PARK)) this.queueChar(i);
    this.onBurnt?.(i);
  }

  queueChar(i: number): void {
    if (this.charLen >= this.charQ.length) return;
    const q = (this.charHead + this.charLen) % this.charQ.length;
    this.charQ[q] = i;
    this.charG[q] = this.gen[i];
    this.charLen++;
  }

  // ─────────────────────────────── spread ───────────────────────────────

  /** Process this frame's share of burning cells (each one ≈ 4×/s). */
  step(dt: number, env: StepEnv): void {
    const n = this.nBurning;
    if (!n) {
      this.stepAcc = 0;
      return;
    }
    this.stepAcc = Math.min(n, this.stepAcc + n * 4 * dt);
    let todo = Math.floor(this.stepAcc);
    this.stepAcc -= todo;
    while (todo-- > 0 && this.nBurning > 0) {
      if (this.cursor >= this.nBurning) this.cursor = 0;
      const i = this.burnList[this.cursor];
      this.process(i, env);
      if (this.cursor < this.nBurning && this.burnList[this.cursor] === i) this.cursor++;
    }
  }

  private process(i: number, env: StepEnv): void {
    const F = WILDFIRE;
    const now = env.now;
    const dtc = Math.min(2, Math.max(0, now - this.lastT[i]));
    this.lastT[i] = now;
    const dx = this.ix[i] * CELL + HALF - env.fax, dz = this.iz[i] * CELL + HALF - env.faz;
    if (dx * dx + dz * dz > env.freeze2) return; // frozen far away (its clock stops too)
    const stop = F.rainStop;
    const rate = 1 + Math.max(0, Math.min(1, (env.rain - 0.1) / Math.max(0.05, stop - 0.1)));
    const t = (this.timer[i] += dtc * rate);
    const L = this.life[i];
    if (t >= L) {
      this.burnOut(i, now, false);
      return;
    }
    const k = this.kind[i];
    let I = Math.min(1, t / this.ramp(k));
    const u = t / L;
    if (u > 0.7) I *= 1 - ((u - 0.7) / 0.3) * 0.85;
    I *= 1 - 0.45 * Math.min(1, env.rain);
    this.inten[i] = I;
    if (!(this.flags[i] & F_CHARRED) && I > 0.6 && (k === K_FOREST || k === K_BRUSH)) {
      this.flags[i] |= F_CHARRED;
      this.queueChar(i);
    }
    // spread
    if (env.rain > stop || I < 0.05) return;
    const base = F.p * I * (1 - 0.9 * Math.min(1, env.wet)) * env.capScale * (dtc / 0.25);
    if (!(base > 0)) return;
    const sMax = F.slopeMax;
    const bound = sMax * EASE_MAX;
    const ix = this.ix[i], iz = this.iz[i];
    for (let d = 0; d < 8; d++) {
      if (Math.random() >= base * env.windF[d] * bound) continue;
      const ni = this.cellAt(ix + DX[d], iz + DZ[d], true);
      if (ni < 0 || this.state[ni] !== S_FRESH || !(this.fuel[ni] > 0.02)) continue;
      if (this.blocked(i, ni, d)) continue;
      const slope = Math.max(F.slopeMin, Math.min(sMax, 1 + (F.slopeK * (this.y[ni] - this.y[i])) / DL[d]));
      if (Math.random() * bound < this.fuel[ni] * this.ease[ni] * slope) this.igniteCell(ni, now, 0);
    }
  }

  /** A road / river / bare rock between cell i and its neighbour ni (direction d)? Cached per edge. */
  private blocked(i: number, ni: number, d: number): boolean {
    const e = this.edge[i];
    if (e & (1 << d)) return (e & (256 << d)) !== 0;
    if (this.samplesLeft <= 0) return true; // no budget this frame: try again later
    this.samplesLeft--;
    const off = this.ctx.origin.offset;
    const x0 = this.ix[i] * CELL + HALF - off.x, z0 = this.iz[i] * CELL + HALF - off.z;
    const bSide = this.kind[i] === K_BUILDING || this.kind[ni] === K_BUILDING;
    const w = this.ctx.world;
    let b = false;
    // samples between the centres ≤ 5.7 m apart: a 2-lane road (≥ 6 m) can't slip between them
    const ns = d < 4 ? 2 : 3;
    for (let k = 1; k <= ns && !b; k++) {
      const t = (k / (ns + 1)) * CELL;
      let s = 'grass';
      try {
        s = w.surfaceAt(x0 + DX[d] * t, z0 + DZ[d] * t);
      } catch {
        /* grass */
      }
      b = isBreak(s, bSide);
    }
    this.edge[i] |= (1 << d) | (b ? 256 << d : 0);
    this.edge[ni] |= (1 << OPP[d]) | (b ? 256 << OPP[d] : 0);
    return b;
  }

  /** The burning cell that has burnt the longest (share of its life), −1 = none. */
  oldestBurning(): number {
    let best = -1, bu = -1;
    for (let k = 0; k < this.nBurning; k++) {
      const i = this.burnList[k];
      const u = this.timer[i] / Math.max(1e-3, this.life[i]);
      if (u > bu) {
        bu = u;
        best = i;
      }
    }
    return best;
  }

  /** Every cell gone (restore). */
  clear(): void {
    for (let i = 0; i < this.cap; i++) if (this.state[i] !== S_FREE) this.release(i);
    this.map.clear();
    this.nBurning = 0;
    this.nBurnt = 0;
    this.nCells = 0;
    this.fqHead = this.fqLen = 0;
    this.bqHead = this.bqLen = 0;
    this.charHead = this.charLen = 0;
    this.cursor = 0;
    this.stepAcc = 0;
    this.nSup = 0;
    this.nClu = 0;
  }

  // ─────────────────────────────── clusters (64 m super-grid) ───────────────────────────────

  private hFind(key: number, sx: number, sz: number, insert: boolean): number {
    const mask = SUP_HASH - 1;
    let h = (Math.imul(sx, 73856093) ^ Math.imul(sz, 19349663)) & mask;
    for (let n = 0; n < SUP_HASH; n++) {
      if (this.hStamp[h] !== this.stamp) {
        if (!insert || this.nSup >= SUP_CAP) return -1;
        const s = this.nSup++;
        this.hStamp[h] = this.stamp;
        this.hKey[h] = key;
        this.hVal[h] = s;
        this.supKey[s] = key;
        this.supX[s] = sx;
        this.supZ[s] = sz;
        this.supN[s] = 0;
        this.supI[s] = 0;
        this.supAx[s] = 0;
        this.supAz[s] = 0;
        this.supY[s] = 0;
        this.supC[s] = -1;
        return s;
      }
      if (this.hKey[h] === key) return this.hVal[h];
      h = (h + 1) & mask;
    }
    return -1;
  }

  /** Rebuild supers + connected clusters from the burning list. */
  clusters(): void {
    this.stamp = (this.stamp + 1) >>> 0 || 1;
    this.nSup = 0;
    for (let k = 0; k < this.nBurning; k++) {
      const i = this.burnList[k];
      const sx = this.ix[i] >> 2, sz = this.iz[i] >> 2;
      const s = this.hFind(keyOf(sx, sz), sx, sz, true);
      if (s < 0) continue;
      this.supN[s]++;
      this.supI[s] += this.inten[i];
      this.supAx[s] += this.ix[i] * CELL + HALF;
      this.supAz[s] += this.iz[i] * CELL + HALF;
      this.supY[s] += this.y[i];
    }
    for (let s = 0; s < this.nSup; s++) {
      const n = this.supN[s];
      this.supAx[s] /= n;
      this.supAz[s] /= n;
      this.supY[s] /= n;
      this.supI[s] /= n;
    }
    // connected components (8-neighbourhood)
    let nc = 0;
    for (let s0 = 0; s0 < this.nSup; s0++) {
      if (this.supC[s0] >= 0) continue;
      if (nc >= CLU_CAP) break;
      const c = nc++;
      let top = 0;
      this.bfs[top++] = s0;
      this.supC[s0] = c;
      let cnt = 0, sI = 0, sx = 0, sz = 0, sy = 0;
      while (top > 0) {
        const s = this.bfs[--top];
        const n = this.supN[s];
        cnt += n;
        sI += this.supI[s] * n;
        sx += this.supAx[s] * n;
        sz += this.supAz[s] * n;
        sy += this.supY[s] * n;
        for (let d = 0; d < 8; d++) {
          const nx = this.supX[s] + DX[d], nz = this.supZ[s] + DZ[d];
          const t = this.hFind(keyOf(nx, nz), nx, nz, false);
          if (t < 0 || this.supC[t] >= 0) continue;
          this.supC[t] = c;
          if (top < SUP_CAP) this.bfs[top++] = t;
        }
      }
      this.cluN[c] = cnt;
      this.cluI[c] = cnt ? sI / cnt : 0;
      this.cluAx[c] = cnt ? sx / cnt : 0;
      this.cluAz[c] = cnt ? sz / cnt : 0;
      this.cluY[c] = cnt ? sy / cnt : 0;
      this.cluR[c] = 0;
    }
    for (let s = 0; s < this.nSup; s++) {
      const c = this.supC[s];
      if (c < 0) continue;
      const d = Math.sqrt((this.supAx[s] - this.cluAx[c]) ** 2 + (this.supAz[s] - this.cluAz[c]) ** 2) + 32;
      if (d > this.cluR[c]) this.cluR[c] = d;
    }
    this.nClu = nc;
  }
}

export { K_BRUSH, K_BUILDING, K_DIRT, K_FIELD, K_FOREST, K_GRASS, K_NONE, K_PARK };
