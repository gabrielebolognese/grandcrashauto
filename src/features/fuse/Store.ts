import { FUSE } from './config';
import type { CordKind } from './types';

/**
 * T6-N12 · the pooled sample store. A sample = LOCAL x y z + surface normal + kind + knot flag, linked to its line
 * neighbours (prev / next) and optionally to one sample of another (or the same) line it crosses (join = a junction:
 * the flame splits there). Freed samples (burnt, cleared, cut by a crater) leave the links consistent: a live sample
 * never points at a freed one. A 4 m spatial hash finds crossings and loop closures. Shifted on originShift.
 */
export const CAP = 6000;
export const MAX_LINES = 64;
export const MAX_RINGS = 12;
const RING_PTS = 256;
const BUCKETS = 8192;
const CELL = 4;

export const F_KNOT = 1;
export const F_LIVE = 2;

export interface Line {
  used: boolean;
  kind: CordKind;
  /** The sample new ones attach to (-1 = the line can't grow any more). */
  tail: number;
  count: number;
  len: number;
  /** Next sample order number (ords grow along the line as it is laid). */
  ordNext: number;
  /** A new ring must start after this ord (successive donuts = successive rings). */
  ringFrom: number;
  ringCool: number;
  joinCool: number;
  hand: boolean;
  lit: boolean;
  born: number;
}

export interface Ring {
  used: boolean;
  fired: boolean;
  /** Samples of the ring still unburnt; 0 → it fires. */
  remaining: number;
  n: number;
  /** Decimated polygon (LOCAL x, z) + ground y at the centroid. */
  px: Float32Array;
  pz: Float32Array;
  cx: number;
  cy: number;
  cz: number;
  area: number;
  /** Bounding radius from the centroid. */
  rMax: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  kind: CordKind;
}

/** Render hooks (the cord / knot pools). */
export interface StoreView {
  segAdd(i: number): void;
  segRemove(i: number): void;
  knotAdd(i: number): void;
  knotRemove(i: number): void;
}

export class Store {
  readonly x = new Float32Array(CAP);
  readonly y = new Float32Array(CAP);
  readonly z = new Float32Array(CAP);
  readonly nx = new Float32Array(CAP);
  readonly ny = new Float32Array(CAP);
  readonly nz = new Float32Array(CAP);
  readonly kind = new Uint8Array(CAP);
  readonly flags = new Uint8Array(CAP);
  readonly line = new Int16Array(CAP);
  readonly prev = new Int32Array(CAP).fill(-1);
  readonly next = new Int32Array(CAP).fill(-1);
  readonly join = new Int32Array(CAP).fill(-1);
  readonly ord = new Int32Array(CAP);
  readonly ring = new Int16Array(CAP).fill(-1);
  readonly gen = new Uint32Array(CAP);
  /** Render slots (owned by the view). */
  readonly segSlot = new Int32Array(CAP).fill(-1);
  readonly knotSlot = new Int32Array(CAP).fill(-1);
  private readonly gnext = new Int32Array(CAP).fill(-1);
  private readonly gprev = new Int32Array(CAP).fill(-1);
  private readonly gcell = new Int32Array(CAP).fill(-1);
  private readonly heads = new Int32Array(BUCKETS).fill(-1);
  private readonly freeList = new Int32Array(CAP);
  private freeTop = 0;
  live = 0;
  knots = 0;
  readonly lines: Line[] = [];
  readonly rings: Ring[] = [];
  view: StoreView | null = null;
  /** Ring hook: a loop closed (index of the new ring). */
  onRing: ((r: number) => void) | null = null;
  /** Effective sample cap (quality). */
  cap = CAP;
  private readonly walk: number[] = [];

  constructor() {
    for (let i = CAP - 1; i >= 0; i--) this.freeList[this.freeTop++] = i;
    for (let i = 0; i < MAX_LINES; i++) this.lines.push({ used: false, kind: 0, tail: -1, count: 0, len: 0, ordNext: 0, ringFrom: 0, ringCool: 0, joinCool: 0, hand: false, lit: false, born: 0 });
    for (let i = 0; i < MAX_RINGS; i++) {
      this.rings.push({ used: false, fired: false, remaining: 0, n: 0, px: new Float32Array(RING_PTS), pz: new Float32Array(RING_PTS), cx: 0, cy: 0, cz: 0, area: 0, rMax: 0, minX: 0, maxX: 0, minZ: 0, maxZ: 0, kind: 0 });
    }
  }

  // ───────────────────────────── lines ─────────────────────────────

  newLine(kind: CordKind, hand: boolean, now: number): number {
    for (let i = 0; i < MAX_LINES; i++) {
      const L = this.lines[i];
      if (L.used) continue;
      L.used = true;
      L.kind = kind;
      L.tail = -1;
      L.count = 0;
      L.len = 0;
      L.ordNext = 0;
      L.ringFrom = 0;
      L.ringCool = 0;
      L.joinCool = 0;
      L.hand = hand;
      L.lit = false;
      L.born = now;
      return i;
    }
    return -1;
  }

  handLines(): number {
    let n = 0;
    for (const L of this.lines) if (L.used && L.hand) n++;
    return n;
  }

  /** Oldest hand-laid line (unlit first). */
  oldestHand(): number {
    let best = -1, bt = Infinity, lit = true;
    for (let i = 0; i < MAX_LINES; i++) {
      const L = this.lines[i];
      if (!L.used || !L.hand) continue;
      if ((lit && !L.lit) || (lit === L.lit && L.born < bt)) {
        best = i;
        bt = L.born;
        lit = L.lit;
      }
    }
    return best;
  }

  removeLine(li: number): void {
    for (let i = 0; i < CAP; i++) if (this.flags[i] & F_LIVE && this.line[i] === li) this.free(i);
    this.lines[li].used = false;
  }

  /** Append a sample to a line's tail. Returns its index (-1 = full). */
  append(li: number, x: number, y: number, z: number, nx: number, ny: number, nz: number, knot: boolean): number {
    const L = this.lines[li];
    if (!L.used || this.live >= this.cap || this.freeTop <= 0) return -1;
    const i = this.freeList[--this.freeTop];
    this.x[i] = x;
    this.y[i] = y;
    this.z[i] = z;
    this.nx[i] = nx;
    this.ny[i] = ny;
    this.nz[i] = nz;
    this.kind[i] = L.kind;
    this.flags[i] = F_LIVE | (knot ? F_KNOT : 0);
    this.line[i] = li;
    this.prev[i] = -1;
    this.next[i] = -1;
    this.join[i] = -1;
    this.ring[i] = -1;
    this.ord[i] = L.ordNext++;
    this.live++;
    L.count++;
    const t = L.tail;
    if (t >= 0 && this.flags[t] & F_LIVE) {
      this.prev[i] = t;
      this.next[t] = i;
      L.len += Math.sqrt((x - this.x[t]) ** 2 + (y - this.y[t]) ** 2 + (z - this.z[t]) ** 2);
      this.view?.segAdd(t);
    }
    L.tail = i;
    this.gridAdd(i);
    if (knot) {
      this.knots++;
      this.view?.knotAdd(i);
    }
    return i;
  }

  /** Make a sample a knot (tie one into the cord). */
  setKnot(i: number): void {
    if (!(this.flags[i] & F_LIVE) || this.flags[i] & F_KNOT) return;
    this.flags[i] |= F_KNOT;
    this.knots++;
    this.view?.knotAdd(i);
  }

  /** Free a sample (burnt / cleared / cut): unlink, drop its join, its render slots and the segment ending here. */
  free(i: number): void {
    if (!(this.flags[i] & F_LIVE)) return;
    const v = this.view;
    const p = this.prev[i], n = this.next[i];
    if (p >= 0) {
      v?.segRemove(p);
      this.next[p] = -1;
    }
    if (n >= 0) this.prev[n] = -1;
    v?.segRemove(i);
    if (this.flags[i] & F_KNOT) {
      this.knots--;
      v?.knotRemove(i);
    }
    const j = this.join[i];
    if (j >= 0 && this.join[j] === i) this.join[j] = -1;
    this.join[i] = -1;
    this.prev[i] = this.next[i] = -1;
    this.gridRemove(i);
    const li = this.line[i];
    const L = this.lines[li];
    if (L) {
      L.count--;
      if (L.tail === i) L.tail = -1;
      if (L.count <= 0) L.used = false;
    }
    this.flags[i] = 0;
    this.gen[i]++;
    this.live--;
    this.freeList[this.freeTop++] = i;
  }

  clear(): void {
    for (let i = 0; i < CAP; i++) if (this.flags[i] & F_LIVE) this.free(i);
    for (const L of this.lines) L.used = false;
    for (const R of this.rings) R.used = false;
  }

  // ───────────────────────────── grid ─────────────────────────────

  private bucket(x: number, z: number): number {
    const ix = Math.floor(x / CELL), iz = Math.floor(z / CELL);
    return ((ix * 73856093) ^ (iz * 19349663)) & (BUCKETS - 1);
  }

  private gridAdd(i: number): void {
    const b = this.bucket(this.x[i], this.z[i]);
    this.gcell[i] = b;
    const h = this.heads[b];
    this.gnext[i] = h;
    this.gprev[i] = -1;
    if (h >= 0) this.gprev[h] = i;
    this.heads[b] = i;
  }

  private gridRemove(i: number): void {
    const b = this.gcell[i];
    if (b < 0) return;
    const p = this.gprev[i], n = this.gnext[i];
    if (p >= 0) this.gnext[p] = n;
    else this.heads[b] = n;
    if (n >= 0) this.gprev[n] = p;
    this.gcell[i] = this.gnext[i] = this.gprev[i] = -1;
  }

  /** Every live sample within r of (x, z) (r ≤ 8: 3×3 / 5×5 cells). fn returns true to stop. */
  near(x: number, z: number, r: number, fn: (j: number, d2: number) => boolean | void): void {
    const span = Math.ceil(r / CELL);
    const ix0 = Math.floor(x / CELL), iz0 = Math.floor(z / CELL);
    const r2 = r * r;
    for (let dx = -span; dx <= span; dx++) {
      for (let dz = -span; dz <= span; dz++) {
        const b = (((ix0 + dx) * 73856093) ^ ((iz0 + dz) * 19349663)) & (BUCKETS - 1);
        for (let j = this.heads[b]; j >= 0; j = this.gnext[j]) {
          const ex = this.x[j] - x, ez = this.z[j] - z;
          const d2 = ex * ex + ez * ez;
          if (d2 <= r2 && fn(j, d2) === true) return;
        }
      }
    }
  }

  /** Floating origin: every sample + ring moves by −delta, the hash is rebuilt. */
  shift(dx: number, dz: number): void {
    this.heads.fill(-1);
    for (let i = 0; i < CAP; i++) {
      if (!(this.flags[i] & F_LIVE)) continue;
      this.x[i] -= dx;
      this.z[i] -= dz;
      this.gcell[i] = -1;
      this.gridAdd(i);
    }
    for (const R of this.rings) {
      if (!R.used) continue;
      for (let k = 0; k < R.n; k++) {
        R.px[k] -= dx;
        R.pz[k] -= dz;
      }
      R.cx -= dx;
      R.cz -= dz;
      R.minX -= dx;
      R.maxX -= dx;
      R.minZ -= dz;
      R.maxZ -= dz;
    }
  }

  // ───────────────────────────── junctions & rings ─────────────────────────────

  private _jb = -1;
  private _jd = Infinity;
  private _jLine = -1;
  private _jOrd = 0;

  /** After appending sample i (laying): join a crossing line, close a loop. */
  check(i: number): void {
    const li = this.line[i];
    const L = this.lines[li];
    if (!L) return;
    const x = this.x[i], z = this.z[i], o = this.ord[i];
    // junction with another line / a far part of this one
    if (L.joinCool > 0) L.joinCool--;
    else {
      this._jb = -1;
      this._jd = Infinity;
      this._jLine = li;
      this._jOrd = o;
      this.near(x, z, FUSE.joinDist, this.joinFn);
      const j = this._jb;
      if (j >= 0 && this.join[j] < 0 && Math.abs(this.y[j] - this.y[i]) < 3) {
        this.join[i] = j;
        this.join[j] = i;
        L.joinCool = 4;
      }
    }
    // loop closure → ring charge
    if (L.ringCool > 0) {
      L.ringCool--;
      return;
    }
    if (o - L.ringFrom < 30) return;
    this._jb = -1;
    this._jd = Infinity;
    this._jLine = li;
    this._jOrd = o;
    this.near(x, z, FUSE.closeDist, this.closeFn);
    const q = this._jb;
    if (q < 0) return;
    const r = this.makeRing(q, i);
    if (r >= 0) {
      L.ringFrom = o;
      if (this.join[i] < 0 && this.join[q] < 0) {
        this.join[i] = q;
        this.join[q] = i;
      }
      this.onRing?.(r);
    } else L.ringCool = 6;
  }

  private readonly joinFn = (j: number, d2: number): void => {
    if (this.line[j] === this._jLine && Math.abs(this.ord[j] - this._jOrd) < 12) return;
    if (this.join[j] >= 0) return;
    if (d2 < this._jd) {
      this._jd = d2;
      this._jb = j;
    }
  };

  private readonly closeFn = (j: number, d2: number): void => {
    if (this.line[j] !== this._jLine || this.ring[j] >= 0) return;
    const L = this.lines[this._jLine];
    if (this.ord[j] < L.ringFrom || this._jOrd - this.ord[j] < 30) return;
    // the earliest point wins (the biggest loop)
    const score = this.ord[j] + d2 * 0.01;
    if (score < this._jd) {
      this._jd = score;
      this._jb = j;
    }
  };

  /** A ring over the samples from q to i along the line (walking next). Returns the ring index or -1. */
  makeRing(q: number, i: number): number {
    const w = this.walk;
    w.length = 0;
    let k = q, guard = 0;
    while (k >= 0 && guard++ < CAP) {
      w.push(k);
      if (k === i) break;
      k = this.next[k];
    }
    if (w[w.length - 1] !== i || w.length < 8) return -1;
    // shoelace on x / z
    let a = 0, cx = 0, cz = 0;
    const n = w.length;
    for (let m = 0; m < n; m++) {
      const p0 = w[m], p1 = w[(m + 1) % n];
      const cr = this.x[p0] * this.z[p1] - this.x[p1] * this.z[p0];
      a += cr;
      cx += (this.x[p0] + this.x[p1]) * cr;
      cz += (this.z[p0] + this.z[p1]) * cr;
    }
    a *= 0.5;
    const area = Math.abs(a);
    if (area < FUSE.ringArea || Math.abs(a) < 1e-6) return -1;
    cx /= 6 * a;
    cz /= 6 * a;
    let ri = -1;
    for (let r = 0; r < MAX_RINGS; r++) if (!this.rings[r].used) {
      ri = r;
      break;
    }
    if (ri < 0) {
      // recycle a fired one
      for (let r = 0; r < MAX_RINGS; r++) if (this.rings[r].fired) {
        ri = r;
        break;
      }
    }
    if (ri < 0) return -1;
    const R = this.rings[ri];
    R.used = true;
    R.fired = false;
    R.kind = this.kind[q] as CordKind;
    R.area = area;
    R.cx = cx;
    R.cz = cz;
    let ys = 0;
    const step = Math.max(1, Math.ceil(n / RING_PTS));
    let c = 0;
    R.minX = R.minZ = Infinity;
    R.maxX = R.maxZ = -Infinity;
    R.rMax = 0;
    for (let m = 0; m < n; m++) {
      const p = w[m];
      ys += this.y[p];
      if (this.ring[p] < 0) this.ring[p] = ri;
      if (m % step === 0 && c < RING_PTS) {
        const px = this.x[p], pz = this.z[p];
        R.px[c] = px;
        R.pz[c] = pz;
        c++;
        if (px < R.minX) R.minX = px;
        if (px > R.maxX) R.maxX = px;
        if (pz < R.minZ) R.minZ = pz;
        if (pz > R.maxZ) R.maxZ = pz;
        const d = Math.sqrt((px - cx) ** 2 + (pz - cz) ** 2);
        if (d > R.rMax) R.rMax = d;
      }
    }
    R.n = c;
    R.cy = ys / n;
    let rem = 0;
    for (let m = 0; m < n; m++) if (this.ring[w[m]] === ri) rem++;
    R.remaining = rem;
    w.length = 0;
    return ri;
  }

  /** Point in a ring's polygon (x / z, LOCAL). */
  inside(R: Ring, x: number, z: number): boolean {
    if (x < R.minX || x > R.maxX || z < R.minZ || z > R.maxZ) return false;
    let c = false;
    const n = R.n;
    for (let a = 0, b = n - 1; a < n; b = a++) {
      const za = R.pz[a], zb = R.pz[b];
      if (za > z !== zb > z && x < ((R.px[b] - R.px[a]) * (z - za)) / (zb - za) + R.px[a]) c = !c;
    }
    return c;
  }

  /** Live ends (a sample with a missing neighbour). fn returns true to stop. */
  forEachEnd(fn: (i: number) => boolean | void): void {
    for (let i = 0; i < CAP; i++) {
      if (!(this.flags[i] & F_LIVE)) continue;
      if ((this.prev[i] < 0 || this.next[i] < 0) && fn(i) === true) return;
    }
  }
}
