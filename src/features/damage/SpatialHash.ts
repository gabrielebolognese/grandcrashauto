/**
 * 2D spatial hash of destructibles keyed by ABSOLUTE 64 m cells: `(ix + 2^20) · 2^21 + (iz + 2^20)` (exact in a
 * double), so the floating origin never needs a rehash. Things wider than `LARGE_EXTENT` (wonders, titan trees,
 * ships) live in a linear `large` list instead. Queries are allocation-free (per-query stamps dedupe items that span
 * several cells).
 */
export const CELL = 64;
const OFF = 2 ** 20;
const MUL = 2 ** 21;
/** Horizontal extent (2 × bounding radius) above which an item goes to the linear list. */
export const LARGE_EXTENT = 96;

export const cellKey = (ix: number, iz: number): number => (ix + OFF) * MUL + (iz + OFF);

export interface HashItem {
  /** ABSOLUTE centre x/z and horizontal bounding radius. */
  ax: number;
  az: number;
  br: number;
  /** Bookkeeping owned by the hash. */
  ix0: number;
  iz0: number;
  ix1: number;
  iz1: number;
  large: boolean;
  inHash: boolean;
  stamp: number;
}

export class SpatialHash<T extends HashItem> {
  private cells = new Map<number, T[]>();
  private spare: T[][] = [];
  readonly large: T[] = [];
  private stampSeq = 1;
  count = 0;

  /** A fresh stamp for a manual multi-step gather (query* with the same stamp never returns an item twice). */
  nextStamp(): number {
    this.stampSeq = (this.stampSeq + 1) | 0 || 1;
    return this.stampSeq;
  }

  insert(it: T): void {
    if (it.inHash) this.remove(it);
    it.inHash = true;
    this.count++;
    if (it.br * 2 > LARGE_EXTENT) {
      it.large = true;
      this.large.push(it);
      return;
    }
    it.large = false;
    it.ix0 = Math.floor((it.ax - it.br) / CELL);
    it.ix1 = Math.floor((it.ax + it.br) / CELL);
    it.iz0 = Math.floor((it.az - it.br) / CELL);
    it.iz1 = Math.floor((it.az + it.br) / CELL);
    for (let ix = it.ix0; ix <= it.ix1; ix++) {
      for (let iz = it.iz0; iz <= it.iz1; iz++) {
        const k = cellKey(ix, iz);
        let list = this.cells.get(k);
        if (!list) {
          list = this.spare.pop() ?? [];
          this.cells.set(k, list);
        }
        list.push(it);
      }
    }
  }

  remove(it: T): void {
    if (!it.inHash) return;
    it.inHash = false;
    this.count--;
    if (it.large) {
      const i = this.large.indexOf(it);
      if (i >= 0) {
        this.large[i] = this.large[this.large.length - 1];
        this.large.pop();
      }
      return;
    }
    for (let ix = it.ix0; ix <= it.ix1; ix++) {
      for (let iz = it.iz0; iz <= it.iz1; iz++) {
        const k = cellKey(ix, iz);
        const list = this.cells.get(k);
        if (!list) continue;
        const i = list.indexOf(it);
        if (i >= 0) {
          list[i] = list[list.length - 1];
          list.pop();
        }
        if (list.length === 0) {
          this.cells.delete(k);
          if (this.spare.length < 256) this.spare.push(list);
        }
      }
    }
  }

  /** Call after ax/az/br changed: re-buckets only when the cell range (or the large flag) changed. */
  update(it: T): void {
    if (!it.inHash) return;
    const large = it.br * 2 > LARGE_EXTENT;
    if (large && it.large) return;
    if (!large && !it.large) {
      const ix0 = Math.floor((it.ax - it.br) / CELL), ix1 = Math.floor((it.ax + it.br) / CELL);
      const iz0 = Math.floor((it.az - it.br) / CELL), iz1 = Math.floor((it.az + it.br) / CELL);
      if (ix0 === it.ix0 && ix1 === it.ix1 && iz0 === it.iz0 && iz1 === it.iz1) return;
    }
    this.remove(it);
    this.insert(it);
  }

  /**
   * Every item whose cell range overlaps the ABSOLUTE AABB [x0,x1]×[z0,z1], plus every large item whose bounding
   * circle overlaps it. Coarse: callers do the exact test. Appends to out from index n; returns the new count.
   */
  gatherBox(x0: number, z0: number, x1: number, z1: number, out: T[], n: number, stamp: number, max = 4096): number {
    const ix0 = Math.floor(x0 / CELL), ix1 = Math.floor(x1 / CELL);
    const iz0 = Math.floor(z0 / CELL), iz1 = Math.floor(z1 / CELL);
    const cells = (ix1 - ix0 + 1) * (iz1 - iz0 + 1);
    if (cells > this.cells.size * 2 + 16) {
      // a huge query (nuke, moonfall) over a sparse map: walk the occupied cells instead of the empty ones
      for (const [k, list] of this.cells) {
        const ix = Math.floor(k / MUL) - OFF, iz = (k % MUL) - OFF;
        if (ix < ix0 || ix > ix1 || iz < iz0 || iz > iz1) continue;
        n = this.take(list, out, n, stamp, max);
        if (n >= max) return n;
      }
    } else {
      for (let ix = ix0; ix <= ix1; ix++) {
        for (let iz = iz0; iz <= iz1; iz++) {
          const list = this.cells.get(cellKey(ix, iz));
          if (!list) continue;
          n = this.take(list, out, n, stamp, max);
          if (n >= max) return n;
        }
      }
    }
    for (let i = 0; i < this.large.length && n < max; i++) {
      const it = this.large[i];
      if (it.stamp === stamp) continue;
      const cx = Math.max(x0, Math.min(it.ax, x1)), cz = Math.max(z0, Math.min(it.az, z1));
      const dx = it.ax - cx, dz = it.az - cz;
      if (dx * dx + dz * dz > it.br * it.br) continue;
      it.stamp = stamp;
      out[n++] = it;
    }
    return n;
  }

  private take(list: T[], out: T[], n: number, stamp: number, max: number): number {
    for (let i = 0; i < list.length && n < max; i++) {
      const it = list[i];
      if (it.stamp === stamp) continue;
      it.stamp = stamp;
      out[n++] = it;
    }
    return n;
  }

  /** Visit the items of every cell crossed by the ABSOLUTE 2D segment (DDA) + the large list. */
  gatherRay(ox: number, oz: number, dx: number, dz: number, len: number, out: T[], n: number, stamp: number, max = 4096): number {
    let ix = Math.floor(ox / CELL), iz = Math.floor(oz / CELL);
    const stepX = dx > 0 ? 1 : -1, stepZ = dz > 0 ? 1 : -1;
    const adx = Math.abs(dx), adz = Math.abs(dz);
    const tdx = adx > 1e-9 ? CELL / adx : Infinity, tdz = adz > 1e-9 ? CELL / adz : Infinity;
    let tmx = adx > 1e-9 ? ((dx > 0 ? (ix + 1) * CELL - ox : ox - ix * CELL) / adx) : Infinity;
    let tmz = adz > 1e-9 ? ((dz > 0 ? (iz + 1) * CELL - oz : oz - iz * CELL) / adz) : Infinity;
    let t = 0;
    for (let guard = 0; guard < 4096 && t <= len; guard++) {
      // the cell and its 8 neighbours would over-gather; items are bucketed by their AABB so the crossed cell is enough
      const list = this.cells.get(cellKey(ix, iz));
      if (list) n = this.take(list, out, n, stamp, max);
      if (n >= max) return n;
      if (tmx < tmz) {
        t = tmx;
        tmx += tdx;
        ix += stepX;
      } else {
        t = tmz;
        tmz += tdz;
        iz += stepZ;
      }
    }
    for (let i = 0; i < this.large.length && n < max; i++) {
      const it = this.large[i];
      if (it.stamp === stamp) continue;
      it.stamp = stamp;
      out[n++] = it;
    }
    return n;
  }

  clear(): void {
    for (const list of this.cells.values()) {
      for (const it of list) it.inHash = false;
      list.length = 0;
      if (this.spare.length < 256) this.spare.push(list);
    }
    this.cells.clear();
    for (const it of this.large) it.inHash = false;
    this.large.length = 0;
    this.count = 0;
  }
}
