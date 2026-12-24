import * as THREE from 'three';
import { CONFIG } from '../config';
import type { GameContext } from '../game/contracts';
import { setUpdateRange } from './nogc';
import { warmMaterials } from './warm';

/**
 * Z03 · The shared instancing helper: a crowd of one kind of thing (cars on a highway, people in a stadium, cows,
 * far planes, rubble) = ONE draw call per LOD band, with stable slots and "promote to physical".
 *
 *   const pool = new InstancedPool({ owner: 'traffic', geometry, material, capacity: 2000, colors: true,
 *     lods: [{ geometry: lowGeo, distance: 250 }], maxDistance: 3000, castShadow: true, ctx });
 *   ctx.engine.scene.add(pool.object);          // or pass `parent`
 *   const s = pool.add(matrix, color);           // stable slot (-1 = full)
 *   pool.set(s, matrix);                         // move it (partial upload, flushed once per frame)
 *   const m = pool.promote(s);                   // hit it: hidden THIS frame, its world matrix → build the real body
 *   const s2 = pool.demote(m, color);            // settled / calm again: back into the pool
 *   pool.remove(s2); pool.dispose();
 *
 * Coordinates: matrices are LOCAL world matrices (what the scene uses). The pool's `object` is a top-level Group that
 * core's floating-origin shift moves like any scene child; instances are stored relative to it, so a shift costs
 * nothing per instance (call `onOriginShift(delta.x, delta.z)` only if you flagged `object.userData.noOriginShift`).
 * Far from home (> 4 km) the stored matrices are re-based once (float precision).
 *
 * Bands: without `lods` / `maxDistance` the pool is ONE InstancedMesh drawing its dense array directly (writes upload
 * only the dirty range). With them, every band is its own InstancedMesh, refilled from a distance classification
 * every CONFIG.perf.poolRefillFrames frames (staggered per pool; no per-frame allocation; bounding sphere per band from
 * the refill, so the band is frustum-culled as a whole). Between refills, add / set / remove / promote still show in
 * the same frame (the instance is written into / hidden from its current band). Shadows: bands < `shadowBands` (1).
 *
 * Every live pool is ticked by Engine.render (flush uploads, refill, re-base) right before the frame is drawn.
 * Owner: T1.
 */

export interface InstancedPoolLod {
  geometry: THREE.BufferGeometry;
  /** From this distance (m, to the camera) on, this geometry is drawn instead of the previous band's. */
  distance: number;
}

export interface InstancedPoolOptions {
  /** Draw-call owner (feature / module name): `object.userData.owner`. */
  owner: string;
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  capacity: number;
  lods?: InstancedPoolLod[];
  /** Instances farther than this (m) are not drawn (default: always drawn). */
  maxDistance?: number;
  castShadow?: boolean;
  /** How many bands (nearest first) cast shadows when castShadow (default 1). */
  shadowBands?: number;
  receiveShadow?: boolean;
  /** Per-instance colours (instanceColor); add / demote take a colour. */
  colors?: boolean;
  /** Added to this parent (else add `pool.object` to the scene yourself). A parent that moves with the origin shift
   * (any top-level child) carries the pool with it. */
  parent?: THREE.Object3D;
  name?: string;
  /** Compile the instanced programs (and shadow depth) behind the loading bar / in the background (warmMaterials). */
  ctx?: GameContext;
}

const ZERO16 = new Float32Array(16); // a zero-scale matrix: the instance collapses to a point (hidden)
const REBASE = 4096;

/** Every live pool (Engine.render ticks them). */
const POOLS: InstancedPool[] = [];
let poolIds = 0;
let frameNo = 0;
/** T2 hook (FR-0028): several cameras film one tick: every render refills the distance bands for ITS camera. */
export const poolTick = { everyRender: false };

/** Engine.render: flush uploads, refill distance bands (every N frames, staggered), re-base far pools. */
export function tickPools(camera: THREE.Camera): void {
  frameNo++;
  for (let i = 0; i < POOLS.length; i++) POOLS[i].tick(camera, frameNo);
}

/** Live pools (debug: `draws`, the audit). */
export function poolStats(): { pools: number; instances: number; capacity: number } {
  let instances = 0;
  let capacity = 0;
  for (const p of POOLS) {
    instances += p.count;
    capacity += p.capacity;
  }
  return { pools: POOLS.length, instances, capacity };
}

interface Band {
  mesh: THREE.InstancedMesh;
  mat: Float32Array;
  col: Float32Array | null;
  /** Instances in this band since the last refill (incl. hidden ones). */
  n: number;
  /** Dirty instance range [lo, hi] to upload at the next tick (lo > hi = clean). */
  lo: number;
  hi: number;
  /** min distance² of this band (from its lod.distance). */
  from2: number;
  /** Geometry bounding-sphere radius (for the band sphere). */
  gr: number;
  /** The band's bounding sphere is stale. */
  sphereDirty: boolean;
}

export class InstancedPool {
  readonly id = ++poolIds;
  readonly owner: string;
  readonly capacity: number;
  /** The Group holding every band (top-level scene child unless `parent`). */
  readonly object = new THREE.Group();
  private bands: Band[] = [];
  /** Dense instance data, relative to `object` (group space). */
  private mat: Float32Array;
  private col: Float32Array | null;
  /** dense index → slot, slot → dense index (-1 = free). */
  private slotOf: Int32Array;
  private denseOf: Int32Array;
  private free: Int32Array;
  private freeTop = 0;
  private n = 0;
  /** Band mode: per dense index the band (-1 = not drawn) and its index in that band since the last refill. */
  private bandOf: Int8Array | null = null;
  private bandIdx: Int32Array | null = null;
  private readonly single: boolean;
  private readonly maxD2: number;
  /** Band mode: the camera position at the last refill (group space), for same-frame adds. */
  private cx = 0;
  private cy = 1e9;
  private cz = 0;
  private refillNow = true;
  private disposed = false;

  constructor(o: InstancedPoolOptions) {
    this.owner = o.owner;
    const cap = (this.capacity = Math.max(1, Math.floor(o.capacity)));
    this.mat = new Float32Array(cap * 16);
    this.col = o.colors ? new Float32Array(cap * 3) : null;
    this.slotOf = new Int32Array(cap);
    this.denseOf = new Int32Array(cap).fill(-1);
    this.free = new Int32Array(cap);
    for (let i = 0; i < cap; i++) this.free[i] = cap - 1 - i; // pop() hands out slot 0 first
    this.freeTop = cap;
    const lods = (o.lods ?? []).slice().sort((a, b) => a.distance - b.distance);
    const maxD = o.maxDistance ?? Infinity;
    this.maxD2 = Number.isFinite(maxD) ? maxD * maxD : Infinity;
    this.single = lods.length === 0 && !Number.isFinite(maxD);
    this.object.name = o.name ?? `pool:${o.owner}`;
    this.object.userData.owner = o.owner;
    const geos = [o.geometry, ...lods.map((l) => l.geometry)];
    const froms = [0, ...lods.map((l) => l.distance)];
    const shadowBands = o.castShadow ? (o.shadowBands ?? 1) : 0;
    for (let b = 0; b < geos.length; b++) {
      const g = geos[b];
      const mesh = new THREE.InstancedMesh(g, o.material, cap);
      mesh.name = `${this.object.name}#${b}`;
      mesh.count = 0;
      mesh.castShadow = b < shadowBands;
      mesh.receiveShadow = !!o.receiveShadow;
      let mat: Float32Array;
      let col: Float32Array | null = null;
      if (this.single) {
        mat = this.mat; // the band draws the dense array itself
        mesh.instanceMatrix = new THREE.InstancedBufferAttribute(mat, 16);
        if (this.col) {
          col = this.col;
          mesh.instanceColor = new THREE.InstancedBufferAttribute(col, 3);
        }
      } else {
        mat = mesh.instanceMatrix.array as Float32Array;
        if (this.col) {
          col = new Float32Array(cap * 3);
          mesh.instanceColor = new THREE.InstancedBufferAttribute(col, 3);
        }
      }
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor?.setUsage(THREE.DynamicDrawUsage);
      if (!g.boundingSphere) g.computeBoundingSphere();
      mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 0);
      this.object.add(mesh);
      // radius around an instance's origin that holds the whole geometry (its sphere may sit off-centre)
      const gs = g.boundingSphere;
      const gr = gs ? gs.center.length() + gs.radius : 1;
      this.bands.push({ mesh, mat, col, n: 0, lo: 1, hi: 0, from2: froms[b] * froms[b], gr, sphereDirty: true });
      this.meshes.push(mesh);
    }
    if (!this.single) {
      this.bandOf = new Int8Array(cap).fill(-1);
      this.bandIdx = new Int32Array(cap);
    }
    if (o.parent) o.parent.add(this.object);
    if (o.ctx) {
      const items = geos.map((geometry, b) => ({ material: o.material, instanced: (o.colors ? 'color' : true) as true | 'color', shadow: b < shadowBands, geometry }));
      warmMaterials(o.ctx, items);
    }
    POOLS.push(this);
  }

  /** Live instances. */
  get count(): number {
    return this.n;
  }

  /** The InstancedMesh of each band (nearest first): raycast them, tweak them (not their counts / matrices). */
  readonly meshes: THREE.InstancedMesh[] = [];

  // ─────────────────────────────── instances ───────────────────────────────
  /** Add one instance (local world matrix). Returns its slot, -1 when full. */
  add(matrix: THREE.Matrix4, color?: THREE.Color): number {
    if (this.freeTop === 0 || this.disposed) return -1;
    const slot = this.free[--this.freeTop];
    const d = this.n++;
    this.slotOf[d] = slot;
    this.denseOf[slot] = d;
    this.write(d, matrix.elements);
    if (this.col) {
      const c = color ?? WHITE;
      const j = d * 3;
      this.col[j] = c.r;
      this.col[j + 1] = c.g;
      this.col[j + 2] = c.b;
    }
    if (this.single) {
      const b = this.bands[0];
      b.mesh.count = this.n;
      this.dirty(b, d);
      this.grow(b, d);
    } else this.place(d);
    return slot;
  }

  /** Move an instance (local world matrix). */
  set(slot: number, matrix: THREE.Matrix4): void {
    const d = this.denseOf[slot] ?? -1;
    if (d < 0) return;
    this.write(d, matrix.elements);
    if (this.single) {
      const b = this.bands[0];
      this.dirty(b, d);
      this.grow(b, d);
    } else this.rewrite(d);
  }

  /** Recolour an instance (pools with `colors`). */
  setColor(slot: number, color: THREE.Color): void {
    const d = this.denseOf[slot] ?? -1;
    if (d < 0 || !this.col) return;
    const j = d * 3;
    this.col[j] = color.r;
    this.col[j + 1] = color.g;
    this.col[j + 2] = color.b;
    if (this.single) this.dirty(this.bands[0], d);
    else this.rewrite(d);
  }

  /** Remove an instance: O(1) swap-remove (the slot becomes free; other slots stay valid). */
  remove(slot: number): void {
    const d = this.denseOf[slot] ?? -1;
    if (d < 0) return;
    if (!this.single) this.hide(d);
    const last = --this.n;
    if (d !== last) {
      // move the last dense instance into the hole
      this.mat.copyWithin(d * 16, last * 16, last * 16 + 16);
      if (this.col) this.col.copyWithin(d * 3, last * 3, last * 3 + 3);
      const ms = this.slotOf[last];
      this.slotOf[d] = ms;
      this.denseOf[ms] = d;
      if (this.bandOf && this.bandIdx) {
        this.bandOf[d] = this.bandOf[last];
        this.bandIdx[d] = this.bandIdx[last];
      }
    }
    if (this.bandOf) this.bandOf[last] = -1;
    this.denseOf[slot] = -1;
    this.free[this.freeTop++] = slot;
    if (this.single) {
      const b = this.bands[0];
      b.mesh.count = this.n;
      if (d !== last) this.dirty(b, d);
      b.sphereDirty = true;
    }
  }

  /** Remove every instance. */
  clear(): void {
    for (let d = this.n - 1; d >= 0; d--) this.remove(this.slotOf[d]);
  }

  /** The instance's local world matrix (into `out`). False if the slot is free. */
  getMatrix(slot: number, out: THREE.Matrix4): boolean {
    const d = this.denseOf[slot] ?? -1;
    if (d < 0) return false;
    out.fromArray(this.mat, d * 16);
    const p = this.object.position;
    out.elements[12] += p.x;
    out.elements[13] += p.y;
    out.elements[14] += p.z;
    return true;
  }

  /** The instance's local world position (into `out`). False if the slot is free. */
  getPosition(slot: number, out: THREE.Vector3): boolean {
    const d = this.denseOf[slot] ?? -1;
    if (d < 0) return false;
    const p = this.object.position;
    const i = d * 16;
    out.set(this.mat[i + 12] + p.x, this.mat[i + 13] + p.y, this.mat[i + 14] + p.z);
    return true;
  }

  /**
   * Promote: the instance disappears from the pool THIS frame and its local world matrix is handed back (build the
   * real physics object there). `out` avoids the allocation. Null if the slot is free.
   */
  promote(slot: number, out?: THREE.Matrix4): THREE.Matrix4 | null {
    const m = out ?? new THREE.Matrix4();
    if (!this.getMatrix(slot, m)) return null;
    this.remove(slot);
    return m;
  }

  /** Demote: a settled wreck / a calm NPC goes back into the pool (local world matrix). Returns its new slot (-1 = full). */
  demote(matrix: THREE.Matrix4, color?: THREE.Color): number {
    return this.add(matrix, color);
  }

  /**
   * The nearest live instance to a LOCAL point within `maxDist` (m), -1 if none: "what did I just hit?" before a
   * promote. O(instances), no allocation.
   */
  nearest(x: number, y: number, z: number, maxDist = Infinity): number {
    const p = this.object.position;
    const lx = x - p.x;
    const ly = y - p.y;
    const lz = z - p.z;
    let best = -1;
    let bd = maxDist * maxDist;
    const a = this.mat;
    for (let d = 0; d < this.n; d++) {
      const i = d * 16;
      const dx = a[i + 12] - lx;
      const dy = a[i + 13] - ly;
      const dz = a[i + 14] - lz;
      const q = dx * dx + dy * dy + dz * dz;
      if (q < bd) {
        bd = q;
        best = d;
      }
    }
    return best < 0 ? -1 : this.slotOf[best];
  }

  /** Call fn(slot) for every live instance within r (m) of a LOCAL point. Don't add / remove inside fn: collect first. */
  forEachNear(x: number, y: number, z: number, r: number, fn: (slot: number) => void): void {
    const p = this.object.position;
    const lx = x - p.x;
    const ly = y - p.y;
    const lz = z - p.z;
    const r2 = r * r;
    const a = this.mat;
    for (let d = 0; d < this.n; d++) {
      const i = d * 16;
      const dx = a[i + 12] - lx;
      const dy = a[i + 13] - ly;
      const dz = a[i + 14] - lz;
      if (dx * dx + dy * dy + dz * dz <= r2) fn(this.slotOf[d]);
    }
  }

  /**
   * Only for pools whose `object` is flagged `userData.noOriginShift` (core shifts every other top-level child):
   * pass the originShift event's delta. O(1).
   */
  onOriginShift(dx: number, dz: number): void {
    if (!this.object.userData.noOriginShift) return; // core already moved it
    this.object.position.x -= dx;
    this.object.position.z -= dz;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const i = POOLS.indexOf(this);
    if (i >= 0) POOLS.splice(i, 1);
    this.object.removeFromParent();
    for (const b of this.bands) b.mesh.dispose(); // instance attributes + the 'dispose' event; geometry / material stay (shared)
    this.n = 0;
  }

  // ─────────────────────────────── internals ───────────────────────────────
  /** Store a local world matrix at dense index d (relative to the group). */
  private write(d: number, e: ArrayLike<number>): void {
    const a = this.mat;
    const i = d * 16;
    for (let k = 0; k < 16; k++) a[i + k] = e[k];
    const p = this.object.position;
    a[i + 12] -= p.x;
    a[i + 13] -= p.y;
    a[i + 14] -= p.z;
  }

  private dirty(b: Band, i: number): void {
    if (b.lo > b.hi) {
      b.lo = i;
      b.hi = i;
    } else {
      if (i < b.lo) b.lo = i;
      if (i > b.hi) b.hi = i;
    }
  }

  /** Single band: widen its sphere at once when an instance lands outside (no culling pop before the next refit). */
  private grow(b: Band, d: number): void {
    const s = b.mesh.boundingSphere!;
    const a = this.mat;
    const i = d * 16;
    const r = b.gr * maxScale(a, i);
    if (b.sphereDirty && s.radius === 0 && this.n === 1) {
      s.center.set(a[i + 12], a[i + 13], a[i + 14]);
      s.radius = r;
      return;
    }
    const dx = a[i + 12] - s.center.x;
    const dy = a[i + 13] - s.center.y;
    const dz = a[i + 14] - s.center.z;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) + r;
    if (dist > s.radius) s.radius = dist;
    b.sphereDirty = true; // refit (shrink) at the next refill frame
  }

  /** Band mode: classify dense instance d by the last refill's camera and append it to that band now. */
  private place(d: number): void {
    const bo = this.bandOf!;
    const a = this.mat;
    const i = d * 16;
    const dx = a[i + 12] - this.cx;
    const dy = a[i + 13] - this.cy;
    const dz = a[i + 14] - this.cz;
    const b = this.bandFor(dx * dx + dy * dy + dz * dz);
    if (b < 0) {
      bo[d] = -1;
      return;
    }
    const band = this.bands[b];
    if (band.n >= this.capacity) {
      bo[d] = -1;
      this.refillNow = true;
      return;
    }
    const k = band.n++;
    bo[d] = b;
    this.bandIdx![d] = k;
    this.copyTo(band, k, d);
    band.mesh.count = band.n;
    this.dirty(band, k);
    // widen the band sphere at once
    const s = band.mesh.boundingSphere!;
    const ex = a[i + 12] - s.center.x;
    const ey = a[i + 13] - s.center.y;
    const ez = a[i + 14] - s.center.z;
    const dist = Math.sqrt(ex * ex + ey * ey + ez * ez) + band.gr * maxScale(a, i);
    if (dist > s.radius) s.radius = dist;
  }

  /** Band mode: an instance moved / recoloured: rewrite its band entry (it stays in that band until the refill). */
  private rewrite(d: number): void {
    const b = this.bandOf![d];
    if (b < 0) return;
    const band = this.bands[b];
    const k = this.bandIdx![d];
    this.copyTo(band, k, d);
    this.dirty(band, k);
    band.sphereDirty = true;
    const s = band.mesh.boundingSphere!;
    const a = this.mat;
    const i = d * 16;
    const ex = a[i + 12] - s.center.x;
    const ey = a[i + 13] - s.center.y;
    const ez = a[i + 14] - s.center.z;
    const dist = Math.sqrt(ex * ex + ey * ey + ez * ez) + band.gr * maxScale(a, i);
    if (dist > s.radius) s.radius = dist;
  }

  /** Band mode: hide dense instance d in its band (zero-scale matrix) until the next refill. */
  private hide(d: number): void {
    const b = this.bandOf![d];
    if (b < 0) return;
    const band = this.bands[b];
    const k = this.bandIdx![d];
    band.mat.set(ZERO16, k * 16);
    this.dirty(band, k);
    this.bandOf![d] = -1;
  }

  private copyTo(band: Band, k: number, d: number): void {
    const src = this.mat;
    const dst = band.mat;
    const i = d * 16;
    const j = k * 16;
    for (let q = 0; q < 16; q++) dst[j + q] = src[i + q];
    if (this.col && band.col) {
      const c = d * 3;
      const e = k * 3;
      band.col[e] = this.col[c];
      band.col[e + 1] = this.col[c + 1];
      band.col[e + 2] = this.col[c + 2];
    }
  }

  private bandFor(d2: number): number {
    if (d2 > this.maxD2) return -1;
    const B = this.bands;
    for (let b = B.length - 1; b > 0; b--) if (d2 >= B[b].from2) return b;
    return 0;
  }

  /** Engine.render, every frame. */
  tick(camera: THREE.Camera, frame: number): void {
    const g = this.object;
    // far from home: re-base the stored matrices once (float32 precision of group-relative positions)
    if (Math.abs(g.position.x) > REBASE || Math.abs(g.position.z) > REBASE) this.rebase();
    const every = Math.max(1, CONFIG.perf.poolRefillFrames | 0);
    if (this.single) {
      const b = this.bands[0];
      if (b.sphereDirty && (frame + this.id) % every === 0) this.refitSingle(b);
      this.flush(b);
      b.mesh.visible = b.mesh.count > 0; // an instanced draw of 0 instances is still a draw call
      return;
    }
    if (this.refillNow || poolTick.everyRender || (frame + this.id) % every === 0) this.refill(camera);
    for (let b = 0; b < this.bands.length; b++) {
      const band = this.bands[b];
      this.flush(band);
      band.mesh.visible = band.mesh.count > 0;
    }
  }

  private flush(b: Band): void {
    if (b.lo > b.hi) return;
    setUpdateRange(b.mesh.instanceMatrix, (b.hi - b.lo + 1) * 16, b.lo * 16);
    if (b.mesh.instanceColor && this.col) setUpdateRange(b.mesh.instanceColor, (b.hi - b.lo + 1) * 3, b.lo * 3);
    b.lo = 1;
    b.hi = 0;
  }

  private refitSingle(b: Band): void {
    b.sphereDirty = false;
    sphereOf(this.mat, 0, this.n, b.gr, b.mesh.boundingSphere!);
  }

  /** Band mode: classify every instance by distance to the camera and refill the bands (whole upload). */
  private refill(camera: THREE.Camera): void {
    this.refillNow = false;
    camera.updateMatrixWorld();
    const ce = camera.matrixWorld.elements;
    const p = this.object.position;
    this.cx = ce[12] - p.x;
    this.cy = ce[13] - p.y;
    this.cz = ce[14] - p.z;
    const B = this.bands;
    for (let b = 0; b < B.length; b++) B[b].n = 0;
    const a = this.mat;
    const bo = this.bandOf!;
    const bi = this.bandIdx!;
    for (let d = 0; d < this.n; d++) {
      const i = d * 16;
      const dx = a[i + 12] - this.cx;
      const dy = a[i + 13] - this.cy;
      const dz = a[i + 14] - this.cz;
      const b = this.bandFor(dx * dx + dy * dy + dz * dz);
      bo[d] = b;
      if (b < 0) continue;
      const band = B[b];
      const k = band.n++;
      bi[d] = k;
      this.copyTo(band, k, d);
    }
    for (let b = 0; b < B.length; b++) {
      const band = B[b];
      band.mesh.count = band.n;
      band.sphereDirty = false;
      sphereOf(band.mat, 0, band.n, band.gr, band.mesh.boundingSphere!);
      band.lo = 1;
      band.hi = 0;
      if (band.n > 0) {
        setUpdateRange(band.mesh.instanceMatrix, band.n * 16, 0);
        if (band.mesh.instanceColor && band.col) setUpdateRange(band.mesh.instanceColor, band.n * 3, 0);
      }
    }
  }

  /** Fold the group position into the stored matrices and put the group back at 0 (rare: every ~4 km of travel). */
  private rebase(): void {
    const p = this.object.position;
    const a = this.mat;
    for (let d = 0; d < this.n; d++) {
      const i = d * 16;
      a[i + 12] += p.x;
      a[i + 13] += p.y;
      a[i + 14] += p.z;
    }
    p.set(0, 0, 0);
    this.object.updateMatrixWorld();
    if (this.single) {
      const b = this.bands[0];
      if (this.n > 0) {
        this.dirty(b, 0);
        this.dirty(b, this.n - 1);
      }
      this.refitSingle(b);
    } else this.refillNow = true;
  }
}

const WHITE = new THREE.Color(1, 1, 1);

/** Largest axis scale of the matrix at a[i..i+16] (column lengths). */
function maxScale(a: Float32Array, i: number): number {
  const sx = a[i] * a[i] + a[i + 1] * a[i + 1] + a[i + 2] * a[i + 2];
  const sy = a[i + 4] * a[i + 4] + a[i + 5] * a[i + 5] + a[i + 6] * a[i + 6];
  const sz = a[i + 8] * a[i + 8] + a[i + 9] * a[i + 9] + a[i + 10] * a[i + 10];
  return Math.sqrt(Math.max(sx, sy, sz));
}

/** Bounding sphere of instances [from, to) of a matrix array: AABB of the translations + geometry radius × scale. */
function sphereOf(a: Float32Array, from: number, to: number, gr: number, out: THREE.Sphere): void {
  if (to <= from) {
    out.center.set(0, 0, 0);
    out.radius = 0;
    return;
  }
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity, s = 0;
  for (let d = from; d < to; d++) {
    const i = d * 16;
    const x = a[i + 12], y = a[i + 13], z = a[i + 14];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
    const m = maxScale(a, i);
    if (m > s) s = m;
  }
  out.center.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
  const hx = (x1 - x0) / 2, hy = (y1 - y0) / 2, hz = (z1 - z0) / 2;
  out.radius = Math.sqrt(hx * hx + hy * hy + hz * hz) + gr * s;
}
