import * as THREE from 'three';
import { addUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';

/**
 * E07-b · cooled lava ribbons merged into STATIC chunks: one mesh per source (tag = generation·4 + slot), so the ring
 * (LavaMesh) only holds the living, hot part of every flow and the basalt fields stay for the whole session instead
 * of vanishing when the ring wraps. A chunk shares the ribbon's material (same program, no compile) and draws cold
 * basalt: birth −1e6 → the shader ages it past black. Lobed edges stay (the side attribute is copied).
 *
 * Every chunk is a top-level scene child (core's floating origin moves it); its vertices are relative to its own
 * position. Buffers grow by doubling up to MAX_ROWS rows (then a new chunk for the same source starts, duplicating
 * the shared row so no seam opens). At most `maxChunks` chunks: the oldest goes first.
 */

/** Vertices across the flow (LavaMesh uses the same rows). FR-0021: 5 left up to 36 m between two of them. */
export const ACROSS = 9;
const QUADS = ACROSS - 1;
const IPR = QUADS * 6;
/** 7200 rows × 9 vertices = 64 800 < 65 536: Uint16 indices. */
const MAX_ROWS = 7200;
const COLD_BIRTH = -1e6;

export class LavaChunk {
  readonly mesh: THREE.Mesh;
  private geo: THREE.BufferGeometry;
  private pos: THREE.BufferAttribute;
  private dat: THREE.BufferAttribute;
  private idx: THREE.BufferAttribute;
  rows = 0;
  private nIdx = 0;
  private cap = 0;
  private dirtyRow = -1;
  private dirtyIdx = -1;
  private readonly lo = new THREE.Vector3(Infinity, Infinity, Infinity);
  private readonly hi = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  private readonly sphere = new THREE.Sphere();

  constructor(
    readonly key: number,
    readonly serial: number,
    private readonly mat: THREE.Material,
    x: number,
    y: number,
    z: number,
  ) {
    this.geo = new THREE.BufferGeometry();
    this.pos = this.dat = this.idx = null as unknown as THREE.BufferAttribute;
    this.mesh = new THREE.Mesh(this.geo, mat);
    this.mesh.name = 'lava.basalt';
    this.mesh.userData.owner = 'lava';
    this.mesh.position.set(x, y, z);
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.matrixAutoUpdate = true;
    this.build(256);
  }

  /** (Re)allocate the buffers for `cap` rows, copying what exists (a new geometry: GL buffers can't grow). */
  private build(cap: number): void {
    const old = this.pos ? this.geo : null;
    const P = new Float32Array(cap * ACROSS * 3);
    const D = new Float32Array(cap * ACROSS * 3);
    const I = new Uint16Array(cap * IPR);
    if (old) {
      P.set((this.pos.array as Float32Array).subarray(0, this.rows * ACROSS * 3));
      D.set((this.dat.array as Float32Array).subarray(0, this.rows * ACROSS * 3));
      I.set((this.idx.array as Uint16Array).subarray(0, this.nIdx));
    }
    const g = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(P, 3).setUsage(THREE.DynamicDrawUsage);
    this.dat = new THREE.BufferAttribute(D, 3).setUsage(THREE.DynamicDrawUsage);
    this.idx = new THREE.BufferAttribute(I, 1).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.pos);
    g.setAttribute('aLava', this.dat);
    g.setIndex(this.idx);
    g.setDrawRange(0, this.nIdx);
    g.boundingSphere = this.sphere;
    this.geo = g;
    this.mesh.geometry = g;
    this.cap = cap;
    // the new buffers upload whole on their first draw
    this.dirtyRow = this.dirtyIdx = -1;
    if (old) {
      old.boundingSphere = null; // shared sphere object: keep it out of the old geometry's dispose
      old.dispose();
    }
  }

  /** Room for `n` more rows? Grows if it can. */
  room(n: number): boolean {
    const need = this.rows + n;
    if (need <= this.cap) return true;
    if (need > MAX_ROWS) return false;
    this.build(Math.min(MAX_ROWS, Math.max(this.cap * 2, need)));
    return true;
  }

  /**
   * Copy one ring row: ring vertex positions `P` from float offset `o` (relative to the ring mesh at `rp`), sides from
   * `D`. Returns the row's base vertex in this chunk.
   */
  pushRow(P: Float32Array, D: Float32Array, o: number, rp: THREE.Vector3): number {
    const r = this.rows++;
    const mp = this.mesh.position;
    const dx = rp.x - mp.x, dy = rp.y - mp.y, dz = rp.z - mp.z;
    const Q = this.pos.array as Float32Array;
    const E = this.dat.array as Float32Array;
    let q = r * ACROSS * 3;
    for (let j = 0; j < ACROSS; j++, q += 3, o += 3) {
      const x = P[o] + dx, y = P[o + 1] + dy, z = P[o + 2] + dz;
      Q[q] = x;
      Q[q + 1] = y;
      Q[q + 2] = z;
      E[q] = D[o];
      E[q + 1] = COLD_BIRTH;
      E[q + 2] = -1; // tag −1: no source feeds it
      if (x < this.lo.x) this.lo.x = x;
      if (y < this.lo.y) this.lo.y = y;
      if (z < this.lo.z) this.lo.z = z;
      if (x > this.hi.x) this.hi.x = x;
      if (y > this.hi.y) this.hi.y = y;
      if (z > this.hi.z) this.hi.z = z;
    }
    if (this.dirtyRow < 0) this.dirtyRow = r;
    return r * ACROSS;
  }

  /** The 4 quads between two rows of this chunk (a = the row behind, same winding as the ring). */
  quads(a: number, b: number): void {
    const I = this.idx.array as Uint16Array;
    if (this.nIdx + IPR > I.length) return;
    if (this.dirtyIdx < 0) this.dirtyIdx = this.nIdx;
    let k = this.nIdx;
    for (let j = 0; j < QUADS; j++, k += 6) {
      const a0 = a + j, a1 = a0 + 1, b0 = b + j, b1 = b0 + 1;
      I[k] = a0;
      I[k + 1] = b0;
      I[k + 2] = a1;
      I[k + 3] = a1;
      I[k + 4] = b0;
      I[k + 5] = b1;
    }
    this.nIdx = k;
  }

  /** Upload what changed since the last flush (one range per attribute), refresh the culling sphere. */
  flush(): void {
    if (this.dirtyRow >= 0) {
      const s = this.dirtyRow * ACROSS * 3, n = (this.rows - this.dirtyRow) * ACROSS * 3;
      addUpdateRange(this.pos, s, n);
      addUpdateRange(this.dat, s, n);
      this.pos.needsUpdate = true;
      this.dat.needsUpdate = true;
      this.dirtyRow = -1;
    }
    if (this.dirtyIdx >= 0) {
      addUpdateRange(this.idx, this.dirtyIdx, this.nIdx - this.dirtyIdx);
      this.idx.needsUpdate = true;
      this.dirtyIdx = -1;
    }
    this.geo.setDrawRange(0, this.nIdx);
    if (this.rows > 0) {
      this.sphere.center.addVectors(this.lo, this.hi).multiplyScalar(0.5);
      this.sphere.radius = this.lo.distanceTo(this.hi) * 0.5 + 4;
    }
    this.mesh.visible = this.nIdx > 0;
  }

  get tris(): number {
    return this.nIdx / 3;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.boundingSphere = null;
    this.geo.dispose();
  }
}

export class LavaChunks {
  readonly list: LavaChunk[] = [];
  private serial = 1;

  constructor(
    private readonly ctx: GameContext,
    private readonly mat: THREE.Material,
    private readonly maxChunks: number,
  ) {}

  /** The chunk for source `key` with room for `need` rows (a new one placed at local x/y/z when none has room). */
  target(key: number, need: number, x: number, y: number, z: number): LavaChunk {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const c = this.list[i];
      if (c.key === key && c.room(need)) return c;
    }
    if (this.list.length >= this.maxChunks) this.list.shift()?.dispose();
    const c = new LavaChunk(key, this.serial++, this.mat, x, y, z);
    this.ctx.engine.scene.add(c.mesh);
    this.list.push(c);
    return c;
  }

  flush(): void {
    for (const c of this.list) c.flush();
  }

  rows(): number {
    let n = 0;
    for (const c of this.list) n += c.rows;
    return n;
  }

  clear(): void {
    for (const c of this.list) c.dispose();
    this.list.length = 0;
  }
}
