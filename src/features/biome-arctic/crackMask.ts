import * as THREE from 'three';
import { BLANK_CRACK, SEA_ICE_UNIFORMS, leadAt } from '../../world/env/seaIce';
import { CFG } from './config';

/** Mask values: 0 solid ice · CRACK a crack line · OPEN open water (leads, blast holes, torn-open cracks). */
export const CRACK = 150;
export const OPEN = 255;
/** A texel at or above this is open water for the ice tiles. */
export const OPEN_AT = 200;

/**
 * B08 · the camera-centred CRACK MASK (spec: 256² R8, 1 texel = 2 m; low quality 128²) in ABSOLUTE toroidal
 * addressing: texel (floor(ax / 2) mod N, floor(az / 2) mod N), so moving the window only fills the strips that
 * entered it (≤ `CFG.mask.budgetMs` per frame) and the floating origin never touches the data (only the LOCAL window
 * uniform). Base = the seeded leads (the shader's CPU twin) + blast holes; crack polylines are stamped on top. The
 * ocean samples it (SEA_ICE_UNIFORMS.uCrack); the ice tiles read it to cut their runs.
 */
export class CrackMask {
  readonly N: number;
  readonly T: number;
  readonly data: Uint8Array;
  readonly texture: THREE.DataTexture;
  /** ABSOLUTE texel index of the window's min corner. */
  i0 = 0;
  j0 = 0;
  placed = false;
  /** The first full fill is done (the shader may use it). */
  valid = false;
  private dirty = false;
  /** Pending fill rects [ia, ja, ib, jb) (ABSOLUTE texel coords) + the next row of the first one. */
  private pend: number[] = [];
  private pendRow = NaN;
  // crack segments (ring): x0 z0 x1 z1 width value (ABSOLUTE m)
  private segs: Float64Array;
  private segN = 0;
  private segHead = 0;
  // holes: x z r seed
  private holes: number[] = [];
  /** Bumped on every write: the tiles compare it (stamps since the last row build). */
  version = 0;

  /**
   * @param far the coarse FAR mask (16 m texels, ~4 km): no leads (the shader draws them), holes + crack lines only,
   *  thin cracks written fainter (a 16 m texel would make them fat), into the far uniforms
   */
  constructor(res: number, readonly far = false, texel = CFG.mask.texel) {
    this.N = res;
    this.T = texel;
    this.data = new Uint8Array(res * res);
    this.texture = new THREE.DataTexture(this.data, res, res, THREE.RedFormat, THREE.UnsignedByteType);
    this.texture.wrapS = this.texture.wrapT = THREE.RepeatWrapping;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.generateMipmaps = false;
    this.texture.colorSpace = THREE.NoColorSpace;
    this.texture.name = far ? 'arctic.crackMaskFar' : 'arctic.crackMask';
    this.segs = new Float64Array(CFG.mask.maxSegs * 6);
  }

  get size(): number {
    return this.N * this.T;
  }

  /** Centre the window on the ABSOLUTE focus (snapped to 16 texels); queues the strips that entered. */
  place(fx: number, fz: number): void {
    const N = this.N;
    const snap = 16;
    const i0 = Math.round((fx / this.T - N / 2) / snap) * snap;
    const j0 = Math.round((fz / this.T - N / 2) / snap) * snap;
    if (this.placed && i0 === this.i0 && j0 === this.j0) return;
    const oi = this.i0;
    const oj = this.j0;
    const had = this.placed;
    this.i0 = i0;
    this.j0 = j0;
    this.placed = true;
    if (!had || Math.abs(i0 - oi) >= N || Math.abs(j0 - oj) >= N) {
      this.pend.length = 0;
      this.pendRow = NaN;
      this.valid = false;
      this.pend.push(i0, j0, i0 + N, j0 + N);
      return;
    }
    // columns that entered (full height), then rows that entered (the overlap's columns)
    if (i0 > oi) this.pend.push(oi + N, j0, i0 + N, j0 + N);
    else if (i0 < oi) this.pend.push(i0, j0, oi, j0 + N);
    const ca = Math.max(i0, oi);
    const cb = Math.min(i0, oi) + N;
    if (j0 > oj) this.pend.push(ca, oj + N, cb, j0 + N);
    else if (j0 < oj) this.pend.push(ca, j0, cb, oj);
  }

  /** Pending texel (not filled yet)? */
  private pending(i: number, j: number): boolean {
    const P = this.pend;
    for (let k = 0; k < P.length; k += 4) if (i >= P[k] && i < P[k + 2] && j >= P[k + 1] && j < P[k + 3]) return true;
    return false;
  }

  /** Mask value at ABSOLUTE (ax, az): the texel when filled, else the base (leads + holes). */
  valueAt(ax: number, az: number): number {
    const i = Math.floor(ax / this.T);
    const j = Math.floor(az / this.T);
    const N = this.N;
    if (this.placed && i >= this.i0 && i < this.i0 + N && j >= this.j0 && j < this.j0 + N && !this.pending(i, j)) {
      return this.data[(((j % N) + N) % N) * N + (((i % N) + N) % N)];
    }
    return this.base(ax, az);
  }

  private base(ax: number, az: number): number {
    const H = this.holes;
    for (let k = 0; k < H.length; k += 4) {
      const dx = ax - H[k];
      const dz = az - H[k + 1];
      const r = H[k + 2];
      const d2 = dx * dx + dz * dz;
      if (d2 > r * r * 1.25) continue;
      const a = Math.atan2(dz, dx);
      const s = H[k + 3];
      const rr = r * (1 + 0.1 * Math.sin(a * 5 + s) + 0.06 * Math.sin(a * 11 - s * 2.3));
      if (d2 < rr * rr) return OPEN;
    }
    return !this.far && leadAt(ax, az) > 0 ? OPEN : 0;
  }

  /** Fill pending strips for up to `budgetMs`. */
  step(budgetMs: number): void {
    if (!this.pend.length) return;
    const t0 = performance.now();
    const N = this.N;
    const T = this.T;
    const D = this.data;
    while (this.pend.length) {
      const ia = this.pend[0];
      const ja = this.pend[1];
      const ib = this.pend[2];
      const jb = this.pend[3];
      if (this.pendRow !== this.pendRow) this.pendRow = ja;
      while (this.pendRow < jb) {
        const j = this.pendRow;
        const row = ((j % N) + N) % N;
        const az = (j + 0.5) * T;
        for (let i = ia; i < ib; i++) D[row * N + (((i % N) + N) % N)] = this.base((i + 0.5) * T, az);
        this.pendRow++;
        if (performance.now() - t0 > budgetMs) {
          this.dirty = true;
          return;
        }
      }
      // the rect is filled: stamp the stored cracks over it
      this.restamp(ia, ja, ib, jb);
      this.pend.splice(0, 4);
      this.pendRow = NaN;
      this.dirty = true;
      if (!this.pend.length) this.valid = true;
    }
  }

  private restamp(ia: number, ja: number, ib: number, jb: number): void {
    const S = this.segs;
    const T = this.T;
    const x0 = ia * T;
    const z0 = ja * T;
    const x1 = ib * T;
    const z1 = jb * T;
    for (let k = 0; k < this.segN; k++) {
      const o = k * 6;
      const w = S[o + 4];
      if (Math.max(S[o], S[o + 2]) + w < x0 || Math.min(S[o], S[o + 2]) - w > x1) continue;
      if (Math.max(S[o + 1], S[o + 3]) + w < z0 || Math.min(S[o + 1], S[o + 3]) - w > z1) continue;
      this.stamp(S[o], S[o + 1], S[o + 2], S[o + 3], w, S[o + 5], ia, ja, ib, jb);
    }
  }

  /** Rasterize a segment (ABSOLUTE m, width m) into the window, clipped to the texel rect. */
  private stamp(x0: number, z0: number, x1: number, z1: number, w: number, v: number, ia: number, ja: number, ib: number, jb: number): void {
    const T = this.T;
    const N = this.N;
    const D = this.data;
    const dx = x1 - x0;
    const dz = z1 - z0;
    const L = Math.sqrt(dx * dx + dz * dz);
    const steps = Math.max(1, Math.ceil(L / (T * 0.5)));
    const hw = Math.max(0, w * 0.5) / T;
    const r = Math.ceil(hw);
    const lo = Math.max(ia, this.i0);
    const hi = Math.min(ib, this.i0 + N);
    const loJ = Math.max(ja, this.j0);
    const hiJ = Math.min(jb, this.j0 + N);
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const px = (x0 + dx * t) / T;
      const pz = (z0 + dz * t) / T;
      const ci = Math.floor(px);
      const cj = Math.floor(pz);
      for (let dj = -r; dj <= r; dj++) {
        const j = cj + dj;
        if (j < loJ || j >= hiJ) continue;
        for (let di = -r; di <= r; di++) {
          const i = ci + di;
          if (i < lo || i >= hi) continue;
          if (r > 0) {
            const ex = i + 0.5 - px;
            const ez = j + 0.5 - pz;
            if (ex * ex + ez * ez > (hw + 0.5) * (hw + 0.5)) continue;
          }
          const k = (((j % N) + N) % N) * N + (((i % N) + N) % N);
          if (D[k] < v) D[k] = v;
        }
      }
    }
    this.dirty = true;
  }

  /** A crack segment (ABSOLUTE): stored (re-stamped when the window moves over it) + stamped now. */
  addSegment(x0: number, z0: number, x1: number, z1: number, width: number, value: number): void {
    const o = this.segHead * 6;
    const S = this.segs;
    S[o] = x0;
    S[o + 1] = z0;
    S[o + 2] = x1;
    S[o + 3] = z1;
    S[o + 4] = width;
    S[o + 5] = value;
    this.segHead = (this.segHead + 1) % CFG.mask.maxSegs;
    this.segN = Math.min(CFG.mask.maxSegs, this.segN + 1);
    if (this.placed) this.stamp(x0, z0, x1, z1, width, value, this.i0, this.j0, this.i0 + this.N, this.j0 + this.N);
    this.version++;
  }

  /** The value a segment of this width writes into the far mask (thin cracks fainter, wide open ones open). */
  static farValue(width: number, value: number): number {
    if (value >= OPEN) return width >= 10 ? OPEN : Math.round(70 + 80 * Math.min(1, width / 10));
    return Math.round(Math.min(value, 50 + 90 * Math.min(1, width / 3)));
  }

  /** An open hole (ABSOLUTE centre, radius m, ragged edge). */
  addHole(x: number, z: number, r: number): void {
    if (r <= 0) return;
    const H = this.holes;
    if (H.length >= CFG.mask.maxHoles * 4) H.splice(0, 4);
    const seed = Math.random() * 6.28;
    H.push(x, z, r, seed);
    if (this.placed) {
      const T = this.T;
      const N = this.N;
      const ia = Math.max(this.i0, Math.floor((x - r * 1.2) / T));
      const ib = Math.min(this.i0 + N, Math.ceil((x + r * 1.2) / T));
      const ja = Math.max(this.j0, Math.floor((z - r * 1.2) / T));
      const jb = Math.min(this.j0 + N, Math.ceil((z + r * 1.2) / T));
      for (let j = ja; j < jb; j++) {
        const row = ((j % N) + N) % N;
        for (let i = ia; i < ib; i++) {
          const dx = (i + 0.5) * T - x;
          const dz = (j + 0.5) * T - z;
          const d2 = dx * dx + dz * dz;
          if (d2 > r * r * 1.25) continue;
          const a = Math.atan2(dz, dx);
          const rr = r * (1 + 0.1 * Math.sin(a * 5 + seed) + 0.06 * Math.sin(a * 11 - seed * 2.3));
          if (d2 < rr * rr) this.data[row * N + (((i % N) + N) % N)] = OPEN;
        }
      }
      this.dirty = true;
    }
    this.version++;
  }

  /** Forget every crack and hole (cleanup): the window refills from the leads. */
  clear(): void {
    this.segN = 0;
    this.segHead = 0;
    this.holes.length = 0;
    if (this.placed) {
      this.pend.length = 0;
      this.pendRow = NaN;
      this.pend.push(this.i0, this.j0, this.i0 + this.N, this.j0 + this.N);
    }
    this.version++;
  }

  get segments(): number {
    return this.segN;
  }
  get holeCount(): number {
    return this.holes.length / 4;
  }

  /** Per frame: upload when written, the LOCAL window for the shader. */
  sync(ox: number, oz: number, on: boolean): void {
    if (this.dirty) {
      this.dirty = false;
      this.texture.needsUpdate = true;
    }
    const U = SEA_ICE_UNIFORMS;
    if (this.far) {
      U.uCrackFar.value = this.texture;
      U.uCrackFarWin.value.set(this.i0 * this.T - ox, this.j0 * this.T - oz, this.N * this.T, on && this.valid && this.segN + this.holes.length > 0 ? 1 : 0);
      return;
    }
    U.uCrack.value = this.texture;
    U.uCrackWin.value.set(this.i0 * this.T - ox, this.j0 * this.T - oz, this.N * this.T, on && this.valid ? 1 : 0);
  }

  dispose(): void {
    const U = SEA_ICE_UNIFORMS;
    if (U.uCrack.value === this.texture) {
      U.uCrackWin.value.w = 0;
      U.uCrack.value = BLANK_CRACK;
    }
    if (U.uCrackFar.value === this.texture) {
      U.uCrackFarWin.value.w = 0;
      U.uCrackFar.value = BLANK_CRACK;
    }
    this.texture.dispose();
  }
}
