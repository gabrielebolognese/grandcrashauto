import * as THREE from 'three';
import { CONFIG } from '../config';
import type { TileMesh } from './gen/tile';
import { tileSize } from './gen/tile';
import { genKey, genOf, needsRegen, type WorkerPool } from './WorkerPool';
import { modsTouch, modsVersion } from './gen/mods';

/**
 * Render tiles: a quadtree of LOD levels (level L = 2·2^L m cells, 32×32 cells per tile), selected by distance from
 * the camera, all drawn by ONE BatchedMesh (one multi-draw call). Each slot holds one tile; slots are reserved lazily
 * and recycled (LRU). While a tile streams in, its nearest ready ancestor (or its ready children) keeps the area
 * covered, so there are never holes or overlaps. Visibility uses our own frustum without the far plane (the terrain
 * shader squashes distant vertices inside the far plane).
 */

interface TileRec {
  key: number;
  level: number;
  tx: number;
  tz: number;
  slot: number;
  data: TileMesh | null;
  minY: number;
  maxY: number;
  lastDrawn: number;
  lastWanted: number;
  lakes: TileMesh['lakes'] | null;
  /** W03: generation version of the data shown (reality wave). */
  gen: number;
  /** W06 Slice C: runtime-modifier version of the data shown (a newer crater / trench reaching it = regenerate). */
  modV: number;
}

const OFF = 1 << 20;
export const tileKey = (level: number, tx: number, tz: number) => (level * 2 * OFF + (tx + OFF)) * 2 * OFF + (tz + OFF);

const _box = new THREE.Box3();
const _m = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
const _proj = new THREE.Matrix4();
const _pv = new THREE.Matrix4();

export class TileManager {
  readonly mesh: THREE.BatchedMesh;
  private recs = new Map<number, TileRec>();
  private slots: (TileRec | null)[] = [];
  private slotGeom: number[] = [];
  private slotInst: number[] = [];
  private slotVis: number[] = [];
  private visScratch: number[] = [];
  private uploadQueue: TileRec[] = [];
  private frame = 0;
  private drawList: TileRec[] = [];
  private leafList: TileRec[] = [];
  private readonly VPT: number;
  private readonly IPT: number;
  private dummy: THREE.BufferGeometry;
  private scratch = new THREE.BufferGeometry();
  /** called with lake descriptors found in uploaded tiles */
  onLakes: ((lakes: NonNullable<TileRec['lakes']>) => void) | null = null;
  stats = { tiles: 0, drawn: 0, visible: 0, tris: 0, slotsUsed: 0, uploads: 0, holes: 0, overflow: 0 };
  /**
   * Z09 (T1): teleport rush. While `rush` is on, the coarse coverage levels (maxLevel … maxLevel − rushLevels + 1)
   * jump the queue, coarsest first (one 4 km tile covers the view at once), then everything else nearest first.
   */
  rush = false;
  rushLevels = 3;
  /**
   * Z09-d (T1): the coarsest `coverLevels` levels of the rush go even before the arrival colliders (−3e6…): one
   * uncarved 4 km tile costs ~20 ms in a worker, the first collider chunk at a new place 0.5–1.7 s (corridor routes).
   */
  coverLevels = 1;
  /** T5 hook (FR-0010): built tiles waiting for their upload. */
  get uploadsLeft(): number {
    return this.uploadQueue.length;
  }

  /** Z09 (T1): the frame number of the last select() (callers check coverage only after a fresh selection). */
  get selectFrame(): number {
    return this.frame;
  }

  constructor(material: THREE.Material, private pool: WorkerPool) {
    const N = CONFIG.terrain.tileCells;
    const V = N + 1;
    this.VPT = V * V + 4 * V;
    this.IPT = N * N * 6 + 4 * N * 6;
    const max = CONFIG.terrain.maxTiles;
    this.mesh = new THREE.BatchedMesh(max, max * this.VPT, max * this.IPT, material);
    this.mesh.name = 'terrain.tiles';
    this.mesh.frustumCulled = false;
    this.mesh.perObjectFrustumCulled = false;
    this.mesh.sortObjects = false;
    this.mesh.receiveShadow = true;
    this.mesh.castShadow = false;
    this.mesh.userData.noOriginShift = true; // instance matrices are rebased in onOriginShift()
    // dummy geometry with the full attribute set (reservations are made lazily per slot)
    this.dummy = new THREE.BufferGeometry();
    this.dummy.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.VPT * 3), 3));
    this.dummy.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(this.VPT * 3), 3, true));
    this.dummy.setAttribute('normal', new THREE.BufferAttribute(new Int8Array(this.VPT * 3), 3, true));
    this.dummy.setAttribute('aSnow', new THREE.BufferAttribute(new Uint8Array(this.VPT * 2), 2, true));
    this.dummy.setAttribute('aStyle', new THREE.BufferAttribute(new Uint8Array(this.VPT * 3), 3, true)); // W03 ground style
    this.dummy.setIndex(new THREE.BufferAttribute(new Uint16Array(this.IPT), 1));
    this.dummy.boundingBox = new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
    this.dummy.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 2);
    // reserve one slot right away so the material compiles with batching during warm-up
    this.reserveSlot();
  }

  private reserveSlot(): number {
    if (this.slots.length >= CONFIG.terrain.maxTiles) return -1;
    const g = this.mesh.addGeometry(this.dummy, this.VPT, this.IPT);
    const inst = this.mesh.addInstance(g);
    this.mesh.setVisibleAt(inst, false);
    this.slots.push(null);
    this.slotGeom.push(g);
    this.slotInst.push(inst);
    this.slotVis.push(0);
    return this.slots.length - 1;
  }

  // ─────────────────────────────── selection ───────────────────────────────

  /**
   * Choose the tiles for this frame. cam* = ABSOLUTE camera position; viewDist (m); lod0 = radius of 2 m cells.
   * groundY = ground height below the camera (vertical distance term).
   */
  select(camX: number, camY: number, camZ: number, groundY: number, viewDist: number, lod0: number): void {
    this.frame++;
    const maxL = CONFIG.terrain.maxLevel;
    const S = tileSize(maxL);
    this.leafList.length = 0;
    const dyCam = Math.max(0, camY - groundY);
    const i0 = Math.floor((camX - viewDist) / S);
    const i1 = Math.floor((camX + viewDist) / S);
    const j0 = Math.floor((camZ - viewDist) / S);
    const j1 = Math.floor((camZ + viewDist) / S);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) this.visit(maxL, i, j, camX, camY, camZ, dyCam, viewDist, lod0);

    // coverage: unready leaves fall back to a ready ancestor, or to ready children
    const fallback = new Set<TileRec>();
    this.drawList.length = 0;
    let holes = 0;
    for (const leaf of this.leafList) {
      if (leaf.slot >= 0) continue;
      const a = this.readyAncestor(leaf); // T1 hook (Z09-i): skips missing levels (L1 nodes get no rec)
      if (a) fallback.add(a);
    }
    // drop fallback tiles that sit inside another fallback tile
    for (const a of [...fallback]) if (this.coveredBy(a, fallback)) fallback.delete(a); // T1 hook (Z09-i)
    for (const a of fallback) this.drawList.push(a);
    for (const leaf of this.leafList) {
      if (this.coveredBy(leaf, fallback)) continue;
      if (leaf.slot >= 0) {
        this.drawList.push(leaf);
        continue;
      }
      // children from an earlier, finer selection?
      if (!this.drawChildren(leaf, 2)) holes++;
    }
    this.stats.holes = holes;
    this.stats.drawn = this.drawList.length;
    for (const r of this.drawList) r.lastDrawn = this.frame;
  }

  private visit(level: number, tx: number, tz: number, cx: number, cy: number, cz: number, dyCam: number, viewDist: number, lod0: number): void {
    const size = tileSize(level);
    const x0 = tx * size;
    const z0 = tz * size;
    const dx = Math.max(x0 - cx, 0, cx - (x0 + size));
    const dz = Math.max(z0 - cz, 0, cz - (z0 + size));
    const d2 = Math.sqrt(dx * dx + dz * dz);
    if (d2 > viewDist) return;
    const rec = this.recs.get(tileKey(level, tx, tz));
    let dy = dyCam;
    if (rec && rec.slot >= 0) dy = Math.max(0, cy - rec.maxY);
    const d = Math.sqrt(d2 * d2 + dy * dy);
    if (level > 0 && d < lod0 * (1 << (level - 1))) {
      // coarse internal nodes are coverage insurance: keep them (and get them) so a fast camera never sees holes
      if (level >= 2) {
        const ir = this.getRec(level, tx, tz);
        ir.lastWanted = this.frame;
        if ((ir.slot < 0 && !ir.data) || (ir.slot >= 0 && this.stale(ir))) this.pool.wantJob(genKey(ir.key, CONFIG.terrain.biomes.genVersion), this.rushPr(level, d) ?? d + 420 - level * 60, 'tile', level, tx, tz);
      }
      const l = level - 1;
      this.visit(l, tx * 2, tz * 2, cx, cy, cz, dyCam, viewDist, lod0);
      this.visit(l, tx * 2 + 1, tz * 2, cx, cy, cz, dyCam, viewDist, lod0);
      this.visit(l, tx * 2, tz * 2 + 1, cx, cy, cz, dyCam, viewDist, lod0);
      this.visit(l, tx * 2 + 1, tz * 2 + 1, cx, cy, cz, dyCam, viewDist, lod0);
      return;
    }
    const r = this.getRec(level, tx, tz);
    r.lastWanted = this.frame;
    this.leafList.push(r);
    if ((r.slot < 0 && !r.data) || (r.slot >= 0 && this.stale(r))) {
      // nearer + coarser first (coarse tiles give quick coverage)
      const pr = this.rushPr(level, d) ?? d + level * -25;
      this.pool.wantJob(genKey(r.key, CONFIG.terrain.biomes.genVersion), pr, 'tile', level, tx, tz);
    }
  }

  /** Z09 (T1): the rush priority of a coverage level (null = the normal one). Colliders (−1e6…) still go first. */
  private rushPr(level: number, d: number): number | null {
    if (!this.rush) return null;
    const maxL = CONFIG.terrain.maxLevel;
    if (level <= maxL - this.rushLevels) return null;
    if (level > maxL - this.coverLevels && level > CONFIG.terrain.carveMaxLevel) return -3e6 + (maxL - level) * 5000 + d;
    return -20000 + (maxL - level) * 5000 + d;
  }

  /**
   * Z09 (T1): warm the coarse coverage tiles around a place you may teleport to (ABSOLUTE x/z): the levels of the
   * rush, within `radius` m, at `priority` (+2000 a finer level; Z09-d: CONFIG.streaming.prefetchPriority puts the
   * coarsest ahead of the view's fine tiles: they are cheap, uncarved). Call every frame while it matters: the
   * pool drops jobs nobody re-wants, and uploaded tiles are kept while wanted. Tiles land in slots, so on arrival the
   * view is covered at once (the quadtree falls back to ready ancestors) while the finer levels stream in.
   */
  prefetch(ax: number, az: number, radius: number, priority: number, levels = this.rushLevels): void {
    const maxL = CONFIG.terrain.maxLevel;
    const gen = CONFIG.terrain.biomes.genVersion;
    for (let level = maxL; level > maxL - levels && level >= 0; level--) {
      const S = tileSize(level);
      const i0 = Math.floor((ax - radius) / S);
      const i1 = Math.floor((ax + radius) / S);
      const j0 = Math.floor((az - radius) / S);
      const j1 = Math.floor((az + radius) / S);
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const dx = Math.max(i * S - ax, 0, ax - (i + 1) * S);
          const dz = Math.max(j * S - az, 0, az - (j + 1) * S);
          const d = Math.sqrt(dx * dx + dz * dz);
          if (d > radius) continue;
          const r = this.getRec(level, i, j);
          r.lastWanted = this.frame;
          if (r.slot < 0 && !r.data) this.pool.wantJob(genKey(r.key, gen), priority + (maxL - level) * 2000 + d, 'tile', level, i, j);
        }
      }
    }
  }

  /**
   * T1 hook (Z09-l): build the nearest missing cover tile (maxLevel) within `viewDist` of the camera (ABSOLUTE) on the
   * main thread now (the pool cancels its worker copy). Returns false when every cover tile in view is ready / pending
   * upload. Z09-l GPU run: holes@ctl 170–198 in 9 of 20 hops, always with a tile worker 2–5 s into one job.
   */
  coverNow(camX: number, camZ: number, viewDist: number): boolean {
    const maxL = CONFIG.terrain.maxLevel;
    const S = tileSize(maxL);
    const i0 = Math.floor((camX - viewDist) / S);
    const i1 = Math.floor((camX + viewDist) / S);
    const j0 = Math.floor((camZ - viewDist) / S);
    const j1 = Math.floor((camZ + viewDist) / S);
    let best: TileRec | null = null;
    let bd = Infinity;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const dx = Math.max(i * S - camX, 0, camX - (i + 1) * S);
        const dz = Math.max(j * S - camZ, 0, camZ - (j + 1) * S);
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d > viewDist || d >= bd) continue;
        const r = this.getRec(maxL, i, j);
        if (r.slot >= 0 || r.data) continue;
        best = r;
        bd = d;
      }
    }
    if (!best) return false;
    best.lastWanted = this.frame;
    this.pool.runHere(genKey(best.key, CONFIG.terrain.biomes.genVersion), { type: 'tile', level: maxL, tx: best.tx, tz: best.tz });
    return true;
  }

  /** W03: shown data of an older generation that the reality wave has reached (W06: or a newer runtime modifier). */
  private stale(r: TileRec): boolean {
    if (r.data) return false; // the new one is already waiting for upload
    const size = tileSize(r.level);
    if (needsRegen(r.gen, r.tx * size + size / 2, r.tz * size + size / 2)) return true;
    if (r.modV >= modsVersion()) return false;
    const x0 = r.tx * size;
    const z0 = r.tz * size;
    if (modsTouch(r.modV, x0 - 4, z0 - 4, x0 + size + 4, z0 + size + 4)) return true;
    r.modV = modsVersion(); // nothing newer reaches it: don't check again
    return false;
  }

  private getRec(level: number, tx: number, tz: number): TileRec {
    const k = tileKey(level, tx, tz);
    let r = this.recs.get(k);
    if (!r) {
      r = { key: k, level, tx, tz, slot: -1, data: null, minY: 0, maxY: 0, lastDrawn: -1, lastWanted: -1, lakes: null, gen: CONFIG.terrain.biomes.genVersion, modV: modsVersion() };
      this.recs.set(k, r);
    }
    return r;
  }

  /**
   * T1 hook (Z09-i): ancestors are looked up level by level, skipping levels without a rec. The old parentOf() chain
   * stopped at the first missing parent, and L1 internal nodes never get a rec (visit() only keeps L ≥ 2), so after a
   * teleport every cold L0 leaf counted as a hole even with its 4 km cover tile ready: the arrival check (holes 0)
   * then waited for the carved L0 tiles (first-touch corridors) and every ground arrival timed out (Z09-i GPU run).
   */
  private readyAncestor(r: TileRec): TileRec | null {
    const maxL = CONFIG.terrain.maxLevel;
    let tx = r.tx;
    let tz = r.tz;
    for (let l = r.level + 1; l <= maxL; l++) {
      tx = Math.floor(tx / 2);
      tz = Math.floor(tz / 2);
      const a = this.recs.get(tileKey(l, tx, tz));
      if (a && a.slot >= 0) return a;
    }
    return null;
  }

  private coveredBy(r: TileRec, set: Set<TileRec>): boolean {
    if (!set.size) return false;
    const maxL = CONFIG.terrain.maxLevel;
    let tx = r.tx;
    let tz = r.tz;
    for (let l = r.level + 1; l <= maxL; l++) {
      tx = Math.floor(tx / 2);
      tz = Math.floor(tz / 2);
      const a = this.recs.get(tileKey(l, tx, tz));
      if (a && set.has(a)) return true;
    }
    return false;
  }

  /** Draw ready descendants (up to `depth` levels) that fully cover r. Returns false if they don't. */
  private drawChildren(r: TileRec, depth: number): boolean {
    if (r.level === 0 || depth === 0) return false;
    const kids: TileRec[] = [];
    for (let k = 0; k < 4; k++) {
      const c = this.recs.get(tileKey(r.level - 1, r.tx * 2 + (k & 1), r.tz * 2 + (k >> 1)));
      if (!c) return false;
      kids.push(c);
    }
    const start = this.drawList.length;
    for (const c of kids) {
      if (c.slot >= 0) this.drawList.push(c);
      else if (!this.drawChildren(c, depth - 1)) {
        this.drawList.length = start;
        return false;
      }
    }
    return true;
  }

  // ─────────────────────────────── results / uploads ───────────────────────────────

  onTile(key: number, data: TileMesh, modV = modsVersion()): void {
    const r = this.recs.get(tileKey(data.level, data.tx, data.tz));
    if (!r) return;
    // W03: results carry the generation they were requested with; an older one never replaces a newer one
    const gen = genOf(key, CONFIG.terrain.biomes.genVersion);
    if (r.slot >= 0 && gen < r.gen) return;
    if (r.slot >= 0 && gen === r.gen && modV < r.modV) return; // W06: nor older modifiers
    r.gen = gen;
    r.modV = modV;
    r.data = data;
    r.minY = data.minY;
    r.maxY = data.maxY;
    if (data.lakes.length) r.lakes = data.lakes;
    this.uploadQueue.push(r);
  }

  /** Upload pending tiles within the time budget. Returns ms used. */
  upload(deadline: number, offsetX: number, offsetZ: number): void {
    // T1 hook (Z09-i): during a teleport rush the coarse coverage tiles upload first. The queue is FIFO, so results of
    // finer / old-view tiles that came back earlier took the boosted budget while the new view still had holes.
    if (this.rush) {
      const coarse = CONFIG.terrain.maxLevel - this.rushLevels;
      // T1 hook (Z09-j): the cover level (a handful of 4 km tiles, cheap fills) goes up even past the deadline: a
      // loaded arrival frame (pump + select over budget) uploaded nothing at all while the view still had holes
      const cover = CONFIG.terrain.maxLevel - this.coverLevels;
      for (let i = 0; i < this.uploadQueue.length; ) {
        const r = this.uploadQueue[i];
        if (r.level > cover || (r.level > coarse && performance.now() < deadline)) {
          this.uploadQueue.splice(i, 1);
          this.uploadOne(r, offsetX, offsetZ);
        } else i++;
      }
    }
    // nearest-wanted first: they are pushed in priority order already; drop stale ones
    while (this.uploadQueue.length && performance.now() < deadline) this.uploadOne(this.uploadQueue.shift()!, offsetX, offsetZ);
  }

  private uploadOne(r: TileRec, offsetX: number, offsetZ: number): void {
    if (!r.data) return;
    // Z09-i: in a rush a tile nobody wanted for 4 selections is the place you left: drop it at once
    if (this.frame - r.lastWanted > (this.rush ? 4 : 30)) {
      r.data = null; // not needed any more
      return;
    }
    const slot = r.slot >= 0 ? r.slot : this.allocSlot(); // W03: a regenerated tile reuses its slot in place
    if (slot < 0) {
      this.stats.overflow++;
      r.data = null;
      return;
    }
    this.fill(slot, r, offsetX, offsetZ);
    if (r.lakes && this.onLakes) this.onLakes(r.lakes);
  }

  private allocSlot(): number {
    for (let i = 0; i < this.slots.length; i++) if (!this.slots[i]) return i;
    const s = this.reserveSlot();
    if (s >= 0) return s;
    // evict the least recently drawn tile that is neither drawn nor wanted now
    let best = -1;
    let bestT = Infinity;
    for (let i = 0; i < this.slots.length; i++) {
      const r = this.slots[i]!;
      if (r.lastDrawn === this.frame || r.lastWanted === this.frame) continue;
      const t = Math.max(r.lastDrawn, r.lastWanted);
      if (t < bestT) {
        bestT = t;
        best = i;
      }
    }
    if (best < 0) return -1;
    const old = this.slots[best]!;
    old.slot = -1;
    this.recs.delete(old.key);
    this.slots[best] = null;
    return best;
  }

  private fill(slot: number, r: TileRec, ox: number, oz: number): void {
    const d = r.data!;
    const g = this.scratch;
    g.setAttribute('position', new THREE.BufferAttribute(d.positions, 3));
    g.setAttribute('color', new THREE.BufferAttribute(d.colors, 3, true));
    g.setAttribute('normal', new THREE.BufferAttribute(d.normals, 3, true));
    g.setAttribute('aSnow', new THREE.BufferAttribute(d.snow, 2, true));
    g.setAttribute('aStyle', new THREE.BufferAttribute(d.style, 3, true));
    g.setIndex(new THREE.BufferAttribute(d.index, 1));
    const h = d.size / 2;
    g.boundingBox = new THREE.Box3(new THREE.Vector3(-h, d.minY, -h), new THREE.Vector3(h, Math.max(d.maxY, d.minY + 1), h));
    g.boundingSphere = g.boundingBox.getBoundingSphere(new THREE.Sphere());
    this.mesh.setGeometryAt(this.slotGeom[slot], g);
    _m.makeTranslation(d.cx - ox, 0, d.cz - oz);
    this.mesh.setMatrixAt(this.slotInst[slot], _m);
    this.slots[slot] = r;
    r.slot = slot;
    r.data = null;
    this.stats.uploads++;
  }

  /** Per-frame visibility (call after select + upload). cam = local camera. */
  updateVisibility(camera: THREE.PerspectiveCamera, offsetX: number, offsetZ: number): void {
    // frustum without a far plane
    _proj.copy(camera.projectionMatrix);
    const n = camera.near;
    const f = 1e7;
    _proj.elements[10] = -(f + n) / (f - n);
    _proj.elements[14] = (-2 * f * n) / (f - n);
    _pv.multiplyMatrices(_proj, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_pv);
    const want = this.visScratch;
    want.length = this.slots.length;
    want.fill(0);
    let vis = 0;
    let tris = 0;
    const N = CONFIG.terrain.tileCells;
    for (const r of this.drawList) {
      const size = tileSize(r.level);
      const x0 = r.tx * size - offsetX;
      const z0 = r.tz * size - offsetZ;
      _box.min.set(x0, r.minY, z0);
      _box.max.set(x0 + size, Math.max(r.maxY, r.minY + 1), z0 + size);
      if (_frustum.intersectsBox(_box)) {
        want[r.slot] = 1;
        vis++;
        tris += N * N * 2;
      }
    }
    // only touch instances whose visibility changed
    for (let i = 0; i < this.slots.length; i++) {
      if (want[i] !== this.slotVis[i]) {
        this.slotVis[i] = want[i];
        this.mesh.setVisibleAt(this.slotInst[i], want[i] === 1);
      }
    }
    this.stats.visible = vis;
    this.stats.tris = tris;
    this.stats.tiles = this.recs.size;
    let used = 0;
    for (const s of this.slots) if (s) used++;
    this.stats.slotsUsed = used;
  }

  /** Floating origin: instance matrices are local — move them by -delta. */
  onOriginShift(dx: number, dz: number): void {
    for (let i = 0; i < this.slots.length; i++) {
      if (!this.slots[i]) continue;
      this.mesh.getMatrixAt(this.slotInst[i], _m);
      _m.elements[12] -= dx;
      _m.elements[14] -= dz;
      this.mesh.setMatrixAt(this.slotInst[i], _m);
    }
  }

  /** Forget tile records far from the camera that hold no slot (bounded bookkeeping). */
  prune(): void {
    if (this.recs.size < 1500 || this.frame % 60 !== 0) return;
    for (const [k, r] of this.recs) if (r.slot < 0 && !r.data && this.frame - r.lastWanted > 120) this.recs.delete(k);
  }

  dispose(): void {
    this.mesh.dispose();
    this.dummy.dispose();
  }
}
