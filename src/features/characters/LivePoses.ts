import * as THREE from 'three';
import { SKIN_ROW_FLOATS, SKIN_ROW_TEXELS, writeSkinRow } from '../../npc/clips';

/**
 * C01 · live pose rows. Two RGBA32F DataTextures of width 42 (14 bones × 3 texels = one pose per row) shared by every
 * pedestrian-style material (NpcUniforms.uNpcLive / uNpcFrozen):
 *  - LIVE rows: CPU-posed characters (Animator, C03 ragdolls in flight), rewritten every frame they move.
 *  - FROZEN rows: poses that stop changing (settled ragdolls, C03), uploaded at most 4×/s.
 * Rows are addressed globally: live = [0, liveRows), frozen = [liveRows, liveRows + frozenRows). An instance uses a
 * row by writing iAnimA.x = -(row + 1). Uploads are per dirty row (texSubImage2D of one row) or one full upload when
 * many rows changed, only when something is dirty. Allocation-free after construction.
 */
export class LivePoses {
  readonly liveRows: number;
  readonly frozenRows: number;
  readonly live: THREE.DataTexture;
  readonly frozen: THREE.DataTexture;
  private liveData: Float32Array;
  private frozenData: Float32Array;
  private used: Uint8Array;
  private liveDirty: Uint8Array;
  private frozenDirty: Uint8Array;
  private liveDirtyN = 0;
  private frozenDirtyN = 0;
  private frozenT = 0;
  private liveUsed = 0;
  private frozenUsed = 0;
  /** Pooled update ranges (three merges in place and clears the array after upload; one object per row). */
  private liveRanges: { start: number; count: number }[];
  private frozenRanges: { start: number; count: number }[];
  private disposed = false;

  constructor(mobile: boolean) {
    this.liveRows = mobile ? 96 : 320;
    this.frozenRows = mobile ? 256 : 1024;
    this.liveData = new Float32Array(this.liveRows * SKIN_ROW_FLOATS);
    this.frozenData = new Float32Array(this.frozenRows * SKIN_ROW_FLOATS);
    this.live = LivePoses.makeTexture(this.liveData, this.liveRows);
    this.frozen = LivePoses.makeTexture(this.frozenData, this.frozenRows);
    this.used = new Uint8Array(this.liveRows + this.frozenRows);
    this.liveDirty = new Uint8Array(this.liveRows);
    this.frozenDirty = new Uint8Array(this.frozenRows);
    this.liveRanges = Array.from({ length: this.liveRows }, (_, r) => ({ start: r * SKIN_ROW_FLOATS, count: SKIN_ROW_FLOATS }));
    this.frozenRanges = Array.from({ length: this.frozenRows }, (_, r) => ({ start: r * SKIN_ROW_FLOATS, count: SKIN_ROW_FLOATS }));
  }

  private static makeTexture(data: Float32Array, rows: number): THREE.DataTexture {
    const t = new THREE.DataTexture(data, SKIN_ROW_TEXELS, rows, THREE.RGBAFormat, THREE.FloatType);
    t.minFilter = THREE.NearestFilter;
    t.magFilter = THREE.NearestFilter;
    t.generateMipmaps = false;
    t.flipY = false;
    t.needsUpdate = true; // first upload: whole texture (identity-free zeros are never sampled: rows are written before use)
    return t;
  }

  /** Rows in use: live / frozen. */
  get liveCount(): number {
    return this.liveUsed;
  }
  get frozenCount(): number {
    return this.frozenUsed;
  }
  /** Global row index → is it a frozen row? */
  isFrozen(row: number): boolean {
    return row >= this.liveRows;
  }

  /** Allocate a row (lowest free index; -1 when the pool is full). `frozen` picks the frozen texture. */
  acquire(frozen = false): number {
    const a = frozen ? this.liveRows : 0;
    const b = frozen ? this.liveRows + this.frozenRows : this.liveRows;
    for (let r = a; r < b; r++) {
      if (this.used[r]) continue;
      this.used[r] = 1;
      if (frozen) this.frozenUsed++;
      else this.liveUsed++;
      return r;
    }
    return -1;
  }

  release(row: number): void {
    if (row < 0 || row >= this.used.length || !this.used[row]) return;
    this.used[row] = 0;
    if (row >= this.liveRows) this.frozenUsed--;
    else this.liveUsed--;
  }

  /** Write a pose (model-space bone matrices from fkPose / the Animator) into a row. */
  write(row: number, world: readonly THREE.Matrix4[]): void {
    if (row < 0) return;
    if (row < this.liveRows) {
      writeSkinRow(world, this.liveData, row);
      this.markLive(row);
    } else {
      const r = row - this.liveRows;
      if (r >= this.frozenRows) return;
      writeSkinRow(world, this.frozenData, r);
      this.markFrozen(r);
    }
  }

  /** H08: copy one row's texels into another (live or frozen, global indices). False when either is out of range. */
  copyRow(src: number, dst: number): boolean {
    const total = this.liveRows + this.frozenRows;
    if (src < 0 || dst < 0 || src >= total || dst >= total || src === dst) return false;
    const sd = src < this.liveRows ? this.liveData : this.frozenData;
    const so = (src < this.liveRows ? src : src - this.liveRows) * SKIN_ROW_FLOATS;
    const dd = dst < this.liveRows ? this.liveData : this.frozenData;
    const d0 = (dst < this.liveRows ? dst : dst - this.liveRows) * SKIN_ROW_FLOATS;
    if (sd === dd) dd.copyWithin(d0, so, so + SKIN_ROW_FLOATS);
    else for (let i = 0; i < SKIN_ROW_FLOATS; i++) dd[d0 + i] = sd[so + i];
    if (dst < this.liveRows) this.markLive(dst);
    else this.markFrozen(dst - this.liveRows);
    return true;
  }

  /** Write precomputed skin texels (SKIN_ROW_FLOATS floats: per bone rows 0..2 of world · T(-pivot)). */
  writeRaw(row: number, src: Float32Array, srcOffset = 0): void {
    if (row < 0) return;
    // a row-sized source at offset 0 (C03's per-frame ragdoll skin) is copied without a subarray view (no garbage)
    const whole = srcOffset === 0 && src.length === SKIN_ROW_FLOATS;
    if (row < this.liveRows) {
      this.liveData.set(whole ? src : src.subarray(srcOffset, srcOffset + SKIN_ROW_FLOATS), row * SKIN_ROW_FLOATS);
      this.markLive(row);
    } else {
      const r = row - this.liveRows;
      if (r >= this.frozenRows) return;
      this.frozenData.set(whole ? src : src.subarray(srcOffset, srcOffset + SKIN_ROW_FLOATS), r * SKIN_ROW_FLOATS);
      this.markFrozen(r);
    }
  }

  private markLive(r: number): void {
    if (this.liveDirty[r]) return;
    this.liveDirty[r] = 1;
    this.liveDirtyN++;
  }
  private markFrozen(r: number): void {
    if (this.frozenDirty[r]) return;
    this.frozenDirty[r] = 1;
    this.frozenDirtyN++;
  }

  /** Once per frame (after every writer): upload dirty rows. Frozen rows at most 4×/s. Returns bytes uploaded. */
  update(realDt: number): number {
    if (this.disposed) return 0;
    let bytes = 0;
    if (this.liveDirtyN > 0) {
      bytes += LivePoses.flush(this.live, this.liveDirty, this.liveDirtyN, this.liveRanges, this.liveRows);
      this.liveDirtyN = 0;
    }
    this.frozenT -= realDt;
    if (this.frozenDirtyN > 0 && this.frozenT <= 0) {
      this.frozenT = 0.25;
      bytes += LivePoses.flush(this.frozen, this.frozenDirty, this.frozenDirtyN, this.frozenRanges, this.frozenRows);
      this.frozenDirtyN = 0;
    }
    return bytes;
  }

  private static flush(tex: THREE.DataTexture, dirty: Uint8Array, n: number, ranges: { start: number; count: number }[], rows: number): number {
    const rowBytes = SKIN_ROW_FLOATS * 4;
    tex.clearUpdateRanges();
    if (n > 24) {
      // many rows: one full upload is cheaper than many texSubImage2D calls
      dirty.fill(0);
      tex.needsUpdate = true;
      return rows * rowBytes;
    }
    for (let r = 0; r < rows; r++) {
      if (!dirty[r]) continue;
      dirty[r] = 0;
      const rg = ranges[r];
      rg.start = r * SKIN_ROW_FLOATS;
      rg.count = SKIN_ROW_FLOATS;
      tex.updateRanges.push(rg);
    }
    tex.needsUpdate = true;
    return n * rowBytes;
  }

  dispose(): void {
    this.disposed = true;
    this.live.dispose();
    this.frozen.dispose();
  }
}
