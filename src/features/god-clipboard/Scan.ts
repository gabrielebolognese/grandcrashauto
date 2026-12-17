import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { CB } from './config';

/**
 * T2-N17 · the scanner: copies every visible triangle inside an axis-aligned LOCAL box into a clip (a `ctx.tasks`
 * job, ≤ CB.sliceMs per slice). Sources: Mesh / InstancedMesh (an instance whose bounds centre is inside) /
 * BatchedMesh; the world's facade instances (geometry with `aStyle` / `aExtra`) become boxes with floor bands and lit
 * windows; terrain tiles are replaced by a ground skirt sampled from `groundHeightAt` (top + strata walls + a flat
 * bottom). Triangles crossing the box faces are clipped by the faces when big (clean "sliced" faces), triangles bigger
 * than a fracture cell are bisected so every cell gets its own pieces. Then: decimation to the cap (smallest first),
 * the cell grid (occupied cells only), per-cell bounds / surface → mass, and the final clip-space geometry:
 * position (Float32), aCol (RGBA8: linear colour + emissive mask), aChunk (Uint16 cell index).
 */

export interface ClipData {
  id: number;
  name: string;
  /** Box size (m) and ABSOLUTE centre (the share recipe). */
  w: number;
  h: number;
  d: number;
  ax: number;
  ay: number;
  az: number;
  geo: THREE.BufferGeometry;
  tris: number;
  /** Fracture grid: cell edge (m), dims, occupied cells. */
  cell: number;
  gx: number;
  gy: number;
  gz: number;
  cells: number;
  /** Per occupied cell, clip space: bounds centre / half extents, mass (kg), grid coords. */
  ccx: Float32Array;
  ccy: Float32Array;
  ccz: Float32Array;
  chx: Float32Array;
  chy: Float32Array;
  chz: Float32Array;
  cmass: Float32Array;
  ci: Int16Array;
  cj: Int16Array;
  ck: Int16Array;
  /** gx·gy·gz → cell index or -1. */
  grid: Int32Array;
  mass: number;
  /** Clip-space lowest vertex y. */
  bottom: number;
  hasGround: boolean;
  thumb: string;
  /** Live pastes using geo. */
  refs: number;
  dropped: boolean;
  warned: string;
}

export interface ScanOpts {
  name: string;
  triCap: number;
  maxCells: number;
  /** Skip these objects (and their subtrees): the player, our own meshes. */
  skip: Set<THREE.Object3D>;
}

const SKIP_OWNERS = new Set(['clipboard', 'env', 'sky', 'clouds', 'water', 'ocean', 'fx', 'warmup', 'vehicle', 'camera', 'ui', 'petrify', 'portals', 'slowmo', 'wartable']);
const SKIP_NAME = /water|ocean|sea\b|sky|cloud|fog|rain|snow|smoke|fire|flame|spark|trail|decal|shadow|horizon|ring|halo|beam|glow|warmup/i;

const _m = new THREE.Matrix4();
const _mi = new THREE.Matrix4();
const _b = new THREE.Box3();
const _bb = new THREE.Box3();
const _v = new THREE.Vector3();
const _c = new THREE.Color();
const _c2 = new THREE.Color();

type Item = {
  obj: THREE.Mesh | THREE.InstancedMesh | THREE.BatchedMesh;
  kind: 0 | 1 | 2 | 3; // mesh, instanced, batched, facade instances
  owner: string;
};

/** Growable triangle store: 9 floats + RGBA8 per triangle (LOCAL world until build()). */
class Tris {
  pos = new Float32Array(9 * 16384);
  col = new Uint8Array(4 * 16384);
  n = 0;
  push(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, r: number, g: number, b: number, a: number): void {
    if (this.n * 9 + 9 > this.pos.length) {
      const p = new Float32Array(this.pos.length * 2);
      p.set(this.pos);
      this.pos = p;
      const c = new Uint8Array(this.col.length * 2);
      c.set(this.col);
      this.col = c;
    }
    const o = this.n * 9;
    const P = this.pos;
    P[o] = ax;
    P[o + 1] = ay;
    P[o + 2] = az;
    P[o + 3] = bx;
    P[o + 4] = by;
    P[o + 5] = bz;
    P[o + 6] = cx;
    P[o + 7] = cy;
    P[o + 8] = cz;
    const q = this.n * 4;
    this.col[q] = r;
    this.col[q + 1] = g;
    this.col[q + 2] = b;
    this.col[q + 3] = a;
    this.n++;
  }
}

// polygon clip scratch (≤ 12 vertices)
const PA = new Float64Array(48);
const PB = new Float64Array(48);
// bisection stack (x, y, z × 3 per triangle, depth)
const STACK = new Float64Array(10 * 64);

export class ScanJob {
  done = false;
  progress = 0;
  result: ClipData | null = null;
  error = '';
  /** Started (real s, performance.now() / 1000). */
  readonly t0 = performance.now() / 1000;
  private phase = 0;
  private items: Item[] = [];
  private ii = 0;
  private jj = 0;
  private kk = 0;
  private readonly tris = new Tris();
  private readonly minX: number;
  private readonly minY: number;
  private readonly minZ: number;
  private readonly maxX: number;
  private readonly maxY: number;
  private readonly maxZ: number;
  readonly cell: number;
  private overflow = false;
  private hasGround = false;
  private col = [0, 0, 0, 0];

  constructor(private readonly ctx: GameContext, readonly box: THREE.Box3, readonly id: number, private readonly o: ScanOpts) {
    this.minX = box.min.x;
    this.minY = box.min.y;
    this.minZ = box.min.z;
    this.maxX = box.max.x;
    this.maxY = box.max.y;
    this.maxZ = box.max.z;
    const w = this.maxX - this.minX, h = this.maxY - this.minY, d = this.maxZ - this.minZ;
    let c = Math.max(CB.cellMin, Math.max(w, h, d) / 40, Math.cbrt((w * h * d) / Math.max(8, o.maxCells)));
    while (Math.ceil(w / c) * Math.ceil(h / c) * Math.ceil(d / c) > o.maxCells) c *= 1.08;
    this.cell = c;
  }

  /** One slice; true when finished. */
  step(budgetMs: number): boolean {
    if (this.done) return true;
    const tEnd = performance.now() + budgetMs;
    try {
      if (this.phase === 0) {
        this.collect();
        this.phase = 1;
        return false;
      }
      if (this.phase === 1) {
        while (this.ii < this.items.length) {
          if (this.overflow) break;
          if (!this.walkItem(this.items[this.ii], tEnd)) return false;
          this.ii++;
          this.jj = 0;
          this.kk = 0;
          this.progress = 0.75 * (this.ii / Math.max(1, this.items.length));
          if (performance.now() > tEnd) return false;
        }
        this.phase = 2;
        return false;
      }
      if (this.phase === 2) {
        this.skirt();
        this.phase = 3;
        this.progress = 0.85;
        return false;
      }
      if (this.phase === 3) {
        this.result = this.build();
        this.progress = 1;
        this.done = true;
        return true;
      }
    } catch (err) {
      this.error = String((err as Error)?.message ?? err);
      this.done = true;
      return true;
    }
    return false;
  }

  // ─────────────────────────────── 0 · what intersects the box ───────────────────────────────
  private collect(): void {
    const scene = this.ctx.engine.scene;
    scene.updateMatrixWorld();
    const box = this.box;
    const visit = (o: THREE.Object3D, owner: string): void => {
      if (!o.visible || this.o.skip.has(o)) return;
      const ow = (o.userData.owner as string) || (o.userData.perfOwner as string) || owner;
      if (SKIP_OWNERS.has(ow)) return;
      if (o.name && SKIP_NAME.test(o.name)) return;
      if ((o as THREE.LOD).isLOD) {
        const lv = (o as THREE.LOD).levels[0];
        if (lv) visit(lv.object, ow);
        return;
      }
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh && !(o as THREE.SkinnedMesh).isSkinnedMesh && mesh.geometry?.attributes?.position && okMaterial(mesh.material)) {
        const geo = mesh.geometry;
        const inst = (o as THREE.InstancedMesh).isInstancedMesh;
        const batch = (o as unknown as THREE.BatchedMesh).isBatchedMesh;
        let hit = false;
        if (inst || batch) hit = true; // per-instance tests later
        else {
          if (!geo.boundingBox) geo.computeBoundingBox();
          if (geo.boundingBox) {
            _b.copy(geo.boundingBox).applyMatrix4(mesh.matrixWorld);
            const big = _b.max.x - _b.min.x > 6000 || _b.max.z - _b.min.z > 6000;
            hit = !big && _b.intersectsBox(box);
          }
        }
        // terrain tiles: the skirt stands in for them (scatter instances stay)
        if (hit && !inst && !batch && (ow === 'terrain' || ow === 'highways.ground')) hit = false;
        if (hit) {
          const facade = inst && !!geo.attributes.aStyle && !!geo.attributes.aExtra;
          this.items.push({ obj: mesh as THREE.Mesh, kind: facade ? 3 : inst ? 1 : batch ? 2 : 0, owner: ow });
        }
      }
      const ch = o.children;
      for (let i = 0; i < ch.length; i++) visit(ch[i], ow);
    };
    const ch = scene.children;
    for (let i = 0; i < ch.length; i++) visit(ch[i], '');
  }

  // ─────────────────────────────── 1 · triangles ───────────────────────────────
  /** Walk one item from (jj instance, kk triangle); false = out of time (resume later). */
  private walkItem(it: Item, tEnd: number): boolean {
    const o = it.obj;
    if (it.kind === 0) return this.walkGeometry(o as THREE.Mesh, o.matrixWorld, null, tEnd);
    if (it.kind === 1 || it.kind === 3) {
      const im = o as THREE.InstancedMesh;
      const geo = im.geometry;
      if (!geo.boundingBox) geo.computeBoundingBox();
      const gb = geo.boundingBox!;
      const cx0 = (gb.min.x + gb.max.x) / 2, cy0 = (gb.min.y + gb.max.y) / 2, cz0 = (gb.min.z + gb.max.z) / 2;
      const n = Math.min(im.count, im.instanceMatrix.count);
      while (this.jj < n) {
        im.getMatrixAt(this.jj, _mi);
        _m.multiplyMatrices(im.matrixWorld, _mi);
        const e = _m.elements;
        const sx = e[0] * e[0] + e[1] * e[1] + e[2] * e[2];
        _v.set(cx0, cy0, cz0).applyMatrix4(_m);
        if (sx > 1e-8 && this.inside(_v.x, _v.y, _v.z)) {
          if (it.kind === 3) {
            this.facade(im, this.jj, _m);
            this.jj++;
            this.kk = 0;
          } else {
            let tint: THREE.Color | null = null;
            if (im.instanceColor) {
              im.getColorAt(this.jj, _c2);
              tint = _c2;
            }
            if (!this.walkGeometry(im, _m, tint, tEnd)) return false;
            this.jj++;
            this.kk = 0;
          }
        } else this.jj++;
        if (this.overflow) return true;
        if ((this.jj & 63) === 0 && performance.now() > tEnd) return false;
      }
      return true;
    }
    // BatchedMesh
    const bm = o as THREE.BatchedMesh;
    const info = (bm as unknown as { _instanceInfo?: { active: boolean; visible: boolean; geometryIndex: number }[] })._instanceInfo;
    if (!info) return true;
    const geo = bm.geometry;
    while (this.jj < info.length) {
      const ii = info[this.jj];
      if (!ii || !ii.active || !ii.visible) {
        this.jj++;
        continue;
      }
      bm.getMatrixAt(this.jj, _mi);
      _m.multiplyMatrices(bm.matrixWorld, _mi);
      const gid = ii.geometryIndex;
      const ok = bm.getBoundingBoxAt(gid, _bb);
      if (ok) {
        _bb.getCenter(_v).applyMatrix4(_m);
        if (this.inside(_v.x, _v.y, _v.z)) {
          const r = bm.getGeometryRangeAt(gid);
          if (r) {
            let tint: THREE.Color | null = null;
            try {
              bm.getColorAt(this.jj, _c2);
              tint = _c2;
            } catch {
              tint = null;
            }
            const indexed = !!geo.index && r.indexCount > 0;
            const start = indexed ? r.indexStart : r.vertexStart;
            const count = indexed ? r.indexCount : r.vertexCount;
            if (!this.walkRange(bm as unknown as THREE.Mesh, geo, _m, tint, start, count, indexed, bm.material as THREE.Material, tEnd)) return false;
          }
        }
      }
      this.jj++;
      this.kk = 0;
      if (this.overflow) return true;
      if ((this.jj & 31) === 0 && performance.now() > tEnd) return false;
    }
    return true;
  }

  private walkGeometry(mesh: THREE.Mesh, m: THREE.Matrix4, tint: THREE.Color | null, tEnd: number): boolean {
    const geo = mesh.geometry;
    const indexed = !!geo.index;
    const total = indexed ? geo.index!.count : geo.attributes.position.count;
    const dr = geo.drawRange;
    const s0 = Math.max(0, dr.start);
    const s1 = Math.min(total, dr.start + (Number.isFinite(dr.count) ? dr.count : total));
    const mats = mesh.material;
    if (Array.isArray(mats) && geo.groups.length) {
      // groups: walk each with its own material (kk counts across groups)
      let base = 0;
      for (const g of geo.groups) {
        const a = Math.max(s0, g.start), b = Math.min(s1, g.start + g.count);
        const len = Math.max(0, b - a);
        if (this.kk < base + len) {
          const sub = this.kk - base;
          this.kk = sub;
          const ok = this.walkRange(mesh, geo, m, tint, a, len, indexed, mats[g.materialIndex ?? 0] ?? mats[0], tEnd);
          this.kk = base + this.kk;
          if (!ok) return false;
        }
        base += len;
      }
      return true;
    }
    return this.walkRange(mesh, geo, m, tint, s0, s1 - s0, indexed, Array.isArray(mats) ? mats[0] : mats, tEnd);
  }

  /** Triangles [start, start + count) (index units) of geo through m; resumes from kk (index units walked). */
  private walkRange(_mesh: THREE.Mesh, geo: THREE.BufferGeometry, m: THREE.Matrix4, tint: THREE.Color | null, start: number, count: number, indexed: boolean, mat: THREE.Material | undefined, tEnd: number): boolean {
    if (!mat || !okMaterial(mat)) {
      this.kk = count;
      return true;
    }
    const pos = geo.attributes.position;
    const colA = geo.attributes.color as THREE.BufferAttribute | undefined;
    const idx = indexed ? geo.index : null;
    // base colour × tint, glow
    const col = this.col;
    materialColour(mat, _c);
    if (tint) _c.multiply(tint);
    const glow = materialGlow(mat);
    const e = m.elements;
    const e0 = e[0], e1 = e[1], e2 = e[2], e4 = e[4], e5 = e[5], e6 = e[6], e8 = e[8], e9 = e[9], e10 = e[10], e12 = e[12], e13 = e[13], e14 = e[14];
    const minX = this.minX, maxX = this.maxX, minY = this.minY, maxY = this.maxY, minZ = this.minZ, maxZ = this.maxZ;
    let k = this.kk - (this.kk % 3);
    for (; k + 2 < count; k += 3) {
      const i0 = idx ? idx.getX(start + k) : start + k;
      const i1 = idx ? idx.getX(start + k + 1) : start + k + 1;
      const i2 = idx ? idx.getX(start + k + 2) : start + k + 2;
      let x = pos.getX(i0), y = pos.getY(i0), z = pos.getZ(i0);
      const ax = e0 * x + e4 * y + e8 * z + e12, ay = e1 * x + e5 * y + e9 * z + e13, az = e2 * x + e6 * y + e10 * z + e14;
      x = pos.getX(i1);
      y = pos.getY(i1);
      z = pos.getZ(i1);
      const bx = e0 * x + e4 * y + e8 * z + e12, by = e1 * x + e5 * y + e9 * z + e13, bz = e2 * x + e6 * y + e10 * z + e14;
      x = pos.getX(i2);
      y = pos.getY(i2);
      z = pos.getZ(i2);
      const cx = e0 * x + e4 * y + e8 * z + e12, cy = e1 * x + e5 * y + e9 * z + e13, cz = e2 * x + e6 * y + e10 * z + e14;
      // quick reject: triangle bounds vs the box
      if (Math.max(ax, bx, cx) < minX || Math.min(ax, bx, cx) > maxX) continue;
      if (Math.max(ay, by, cy) < minY || Math.min(ay, by, cy) > maxY) continue;
      if (Math.max(az, bz, cz) < minZ || Math.min(az, bz, cz) > maxZ) continue;
      let r = _c.r, g = _c.g, b = _c.b;
      if (colA) {
        const n = colA.itemSize;
        r *= (colA.getX(i0) + colA.getX(i1) + colA.getX(i2)) / 3;
        g *= n > 1 ? (colA.getY(i0) + colA.getY(i1) + colA.getY(i2)) / 3 : 1;
        b *= n > 2 ? (colA.getZ(i0) + colA.getZ(i1) + colA.getZ(i2)) / 3 : 1;
      }
      col[0] = to8(r);
      col[1] = to8(g);
      col[2] = to8(b);
      col[3] = to8(glow);
      this.tri(ax, ay, az, bx, by, bz, cx, cy, cz);
      if (this.overflow) {
        this.kk = count;
        return true;
      }
      if ((k & 1023) === 0 && performance.now() > tEnd) {
        this.kk = k + 3;
        return false;
      }
    }
    this.kk = count;
    return true;
  }

  private inside(x: number, y: number, z: number): boolean {
    return x >= this.minX && x <= this.maxX && y >= this.minY && y <= this.maxY && z >= this.minZ && z <= this.maxZ;
  }

  /** One LOCAL triangle with the current colour: kept / clipped / dropped, bisected to the cell size. */
  private tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number): void {
    const inA = this.inside(ax, ay, az), inB = this.inside(bx, by, bz), inC = this.inside(cx, cy, cz);
    if (inA && inB && inC) {
      this.bisect(ax, ay, az, bx, by, bz, cx, cy, cz);
      return;
    }
    const e = Math.max(d2(ax, ay, az, bx, by, bz), d2(bx, by, bz, cx, cy, cz), d2(cx, cy, cz, ax, ay, az));
    if (e < CB.sliceEdge * CB.sliceEdge) {
      if (this.inside((ax + bx + cx) / 3, (ay + by + cy) / 3, (az + bz + cz) / 3)) this.bisect(ax, ay, az, bx, by, bz, cx, cy, cz);
      return;
    }
    // Sutherland–Hodgman against the 6 faces, then a fan
    let n = 3;
    let A = PA, B = PB;
    A[0] = ax; A[1] = ay; A[2] = az; A[3] = bx; A[4] = by; A[5] = bz; A[6] = cx; A[7] = cy; A[8] = cz;
    for (let p = 0; p < 6 && n >= 3; p++) {
      const axis = p >> 1;
      const lim = p === 0 ? this.minX : p === 1 ? this.maxX : p === 2 ? this.minY : p === 3 ? this.maxY : p === 4 ? this.minZ : this.maxZ;
      const sgn = (p & 1) === 0 ? 1 : -1; // keep v·sgn ≥ lim·sgn
      let m = 0;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const vi = A[i * 3 + axis] * sgn - lim * sgn;
        const vj = A[j * 3 + axis] * sgn - lim * sgn;
        if (vi >= 0) {
          if (m < 15) {
            B[m * 3] = A[i * 3];
            B[m * 3 + 1] = A[i * 3 + 1];
            B[m * 3 + 2] = A[i * 3 + 2];
            m++;
          }
        }
        if ((vi >= 0) !== (vj >= 0)) {
          const t = vi / (vi - vj);
          if (m < 15) {
            B[m * 3] = A[i * 3] + (A[j * 3] - A[i * 3]) * t;
            B[m * 3 + 1] = A[i * 3 + 1] + (A[j * 3 + 1] - A[i * 3 + 1]) * t;
            B[m * 3 + 2] = A[i * 3 + 2] + (A[j * 3 + 2] - A[i * 3 + 2]) * t;
            m++;
          }
        }
      }
      const T = A;
      A = B;
      B = T;
      n = m;
    }
    for (let i = 1; i + 1 < n; i++) this.bisect(A[0], A[1], A[2], A[i * 3], A[i * 3 + 1], A[i * 3 + 2], A[i * 3 + 3], A[i * 3 + 4], A[i * 3 + 5]);
  }

  /** Bisect the longest edge until every edge < 0.9 cell; push (LOCAL). */
  private bisect(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number): void {
    const lim = (this.cell * 0.9) ** 2;
    const S = STACK;
    let sp = 0;
    const put = (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, depth: number) => {
      const o = sp * 10;
      S[o] = a; S[o + 1] = b; S[o + 2] = c; S[o + 3] = d; S[o + 4] = e; S[o + 5] = f; S[o + 6] = g; S[o + 7] = h; S[o + 8] = i; S[o + 9] = depth;
      sp++;
    };
    put(ax, ay, az, bx, by, bz, cx, cy, cz, 0);
    const col = this.col;
    const T = this.tris;
    while (sp > 0) {
      sp--;
      const o = sp * 10;
      const x0 = S[o], y0 = S[o + 1], z0 = S[o + 2], x1 = S[o + 3], y1 = S[o + 4], z1 = S[o + 5], x2 = S[o + 6], y2 = S[o + 7], z2 = S[o + 8], dep = S[o + 9];
      const e01 = d2(x0, y0, z0, x1, y1, z1), e12 = d2(x1, y1, z1, x2, y2, z2), e20 = d2(x2, y2, z2, x0, y0, z0);
      const mx = Math.max(e01, e12, e20);
      if (mx <= lim || dep >= 14 || sp >= 60) {
        if (T.n >= this.o.triCap * 2) {
          this.overflow = true;
          return;
        }
        T.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, col[0], col[1], col[2], col[3]);
        continue;
      }
      if (mx === e01) {
        const mx_ = (x0 + x1) / 2, my = (y0 + y1) / 2, mz = (z0 + z1) / 2;
        put(x0, y0, z0, mx_, my, mz, x2, y2, z2, dep + 1);
        put(mx_, my, mz, x1, y1, z1, x2, y2, z2, dep + 1);
      } else if (mx === e12) {
        const mx_ = (x1 + x2) / 2, my = (y1 + y2) / 2, mz = (z1 + z2) / 2;
        put(x0, y0, z0, x1, y1, z1, mx_, my, mz, dep + 1);
        put(x0, y0, z0, mx_, my, mz, x2, y2, z2, dep + 1);
      } else {
        const mx_ = (x2 + x0) / 2, my = (y2 + y0) / 2, mz = (z2 + z0) / 2;
        put(x0, y0, z0, x1, y1, z1, mx_, my, mz, dep + 1);
        put(mx_, my, mz, x1, y1, z1, x2, y2, z2, dep + 1);
      }
    }
  }

  /** A world facade instance (unit box, base y 0..1 through m): floor bands of wall + window glass, lit windows glow. */
  private facade(im: THREE.InstancedMesh, i: number, m: THREE.Matrix4): void {
    const geo = im.geometry;
    const st = geo.attributes.aStyle as THREE.BufferAttribute;
    const ex = geo.attributes.aExtra as THREE.BufferAttribute;
    const acc = geo.attributes.aAccent as THREE.BufferAttribute | undefined;
    const floorH = Math.max(2.5, st.getZ(i) || 3.4);
    const lit = THREE.MathUtils.clamp(ex.getY(i) || 0.4, 0, 1);
    const seed = st.getY(i) || 1;
    if (im.instanceColor) im.getColorAt(i, _c);
    else _c.setRGB(0.85, 0.8, 0.72);
    if (acc) _c2.setRGB(acc.getX(i), acc.getY(i), acc.getZ(i));
    else _c2.copy(_c).multiplyScalar(0.7);
    const e = m.elements;
    // the box's height in metres = |column 1|
    const H = Math.sqrt(e[4] * e[4] + e[5] * e[5] + e[6] * e[6]);
    const floors = Math.max(1, Math.min(80, Math.round(H / floorH)));
    const wallR = to8(_c.r), wallG = to8(_c.g), wallB = to8(_c.b);
    const glassR = to8(_c2.r * 0.35 + 0.05), glassG = to8(_c2.g * 0.4 + 0.08), glassB = to8(_c2.b * 0.5 + 0.14);
    const col = this.col;
    // unit corners (x, z ∈ ±0.5) per face, y ∈ [0, 1]
    const F = [
      [-0.5, -0.5, 0.5, -0.5],
      [0.5, -0.5, 0.5, 0.5],
      [0.5, 0.5, -0.5, 0.5],
      [-0.5, 0.5, -0.5, -0.5],
    ];
    const P = (x: number, y: number, z: number, out: number[], o: number) => {
      out[o] = e[0] * x + e[4] * y + e[8] * z + e[12];
      out[o + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
      out[o + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
    };
    const q = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const quad = (x0: number, z0: number, x1: number, z1: number, y0: number, y1: number) => {
      P(x0, y0, z0, q, 0);
      P(x1, y0, z1, q, 3);
      P(x1, y1, z1, q, 6);
      P(x0, y1, z0, q, 9);
      this.tri(q[0], q[1], q[2], q[3], q[4], q[5], q[6], q[7], q[8]);
      this.tri(q[0], q[1], q[2], q[6], q[7], q[8], q[9], q[10], q[11]);
    };
    for (let f = 0; f < 4; f++) {
      const [x0, z0, x1, z1] = F[f];
      for (let k = 0; k < floors; k++) {
        const ya = k / floors, yb = (k + 0.32) / floors, yc = (k + 1) / floors;
        col[0] = wallR;
        col[1] = wallG;
        col[2] = wallB;
        col[3] = 0;
        quad(x0, z0, x1, z1, ya, yb);
        // windows: lit by a hash of (seed, floor, face)
        const hsh = Math.abs(Math.sin(seed * 12.9898 + k * 78.233 + f * 37.719) * 43758.5453) % 1;
        col[0] = glassR;
        col[1] = glassG;
        col[2] = glassB;
        col[3] = k > 0 && hsh < lit ? 200 : 0;
        if (col[3]) {
          col[0] = 255;
          col[1] = 214;
          col[2] = 140;
        }
        quad(x0, z0, x1, z1, yb, yc);
        if (this.overflow) return;
      }
    }
    // roof
    col[0] = to8(_c.r * 0.8);
    col[1] = to8(_c.g * 0.8);
    col[2] = to8(_c.b * 0.8);
    col[3] = 0;
    P(-0.5, 1, -0.5, q, 0);
    P(0.5, 1, -0.5, q, 3);
    P(0.5, 1, 0.5, q, 6);
    P(-0.5, 1, 0.5, q, 9);
    this.tri(q[0], q[1], q[2], q[6], q[7], q[8], q[3], q[4], q[5]);
    this.tri(q[0], q[1], q[2], q[9], q[10], q[11], q[6], q[7], q[8]);
  }

  // ─────────────────────────────── 2 · ground skirt ───────────────────────────────
  private skirt(): void {
    const ctx = this.ctx;
    const w = this.maxX - this.minX, d = this.maxZ - this.minZ;
    const step = Math.max(CB.skirtStep, Math.max(w, d) / 100);
    const nx = Math.max(1, Math.ceil(w / step)), nz = Math.max(1, Math.ceil(d / step));
    const hs = new Float32Array((nx + 1) * (nz + 1));
    let minTop = Infinity, maxTop = -Infinity;
    for (let j = 0; j <= nz; j++)
      for (let i = 0; i <= nx; i++) {
        const x = this.minX + (w * i) / nx, z = this.minZ + (d * j) / nz;
        let h = 0;
        try {
          h = ctx.world.groundHeightAt(x, z);
        } catch {
          h = 0;
        }
        if (!Number.isFinite(h)) h = 0;
        hs[j * (nx + 1) + i] = h;
        if (h < minTop) minTop = h;
        if (h > maxTop) maxTop = h;
      }
    if (maxTop < this.minY + 0.5) return; // the box floats above the ground
    this.hasGround = true;
    const yb = Math.min(minTop - CB.skirtSoil, Math.max(this.minY, minTop - CB.skirtMaxDepth));
    const yTop = this.maxY;
    const top = (i: number, j: number) => THREE.MathUtils.clamp(hs[j * (nx + 1) + i] - 0.12, yb + 0.3, yTop);
    const snowLine = 600;
    const col = this.col;
    const X = (i: number) => this.minX + (w * i) / nx;
    const Z = (j: number) => this.minZ + (d * j) / nz;
    for (let j = 0; j < nz; j++)
      for (let i = 0; i < nx; i++) {
        const y00 = top(i, j), y10 = top(i + 1, j), y01 = top(i, j + 1), y11 = top(i + 1, j + 1);
        const ym = (y00 + y10 + y01 + y11) / 4;
        const slope = (Math.max(y00, y10, y01, y11) - Math.min(y00, y10, y01, y11)) / step;
        groundColour(ym, slope, snowLine, ym >= yTop - 0.01, col);
        const x0 = X(i), x1 = X(i + 1), z0 = Z(j), z1 = Z(j + 1);
        this.tri(x0, y00, z0, x0, y01, z1, x1, y11, z1);
        this.tri(x0, y00, z0, x1, y11, z1, x1, y10, z0);
        if (this.overflow) return;
      }
    // strata walls (the four sides) and the bottom
    const BANDS = [0.6, 2.2, 5, 9, 15, 24, 36, 60, 1e9];
    const wall = (xa: number, za: number, ta: number, xb: number, zb: number, tb: number) => {
      let up = Math.max(ta, tb);
      let k = 0;
      while (up > yb + 0.01 && k < BANDS.length) {
        const lo = Math.max(yb, Math.max(ta, tb) - BANDS[k]);
        strata(k, col);
        const a0 = Math.min(ta, up), b0 = Math.min(tb, up);
        const a1 = Math.min(a0, lo), b1 = Math.min(b0, lo);
        if (a0 - a1 > 0.01 || b0 - b1 > 0.01) {
          this.tri(xa, a1, za, xb, b1, zb, xb, b0, zb);
          this.tri(xa, a1, za, xb, b0, zb, xa, a0, za);
        }
        up = lo;
        k++;
      }
    };
    for (let i = 0; i < nx; i++) {
      wall(X(i), this.minZ, top(i, 0), X(i + 1), this.minZ, top(i + 1, 0));
      wall(X(i + 1), this.maxZ, top(i + 1, nz), X(i), this.maxZ, top(i, nz));
    }
    for (let j = 0; j < nz; j++) {
      wall(this.maxX, Z(j), top(nx, j), this.maxX, Z(j + 1), top(nx, j + 1));
      wall(this.minX, Z(j + 1), top(0, j + 1), this.minX, Z(j), top(0, j));
    }
    strata(BANDS.length - 1, col);
    this.tri(this.minX, yb, this.minZ, this.maxX, yb, this.minZ, this.maxX, yb, this.maxZ);
    this.tri(this.minX, yb, this.minZ, this.maxX, yb, this.maxZ, this.minX, yb, this.maxZ);
  }

  // ─────────────────────────────── 3 · cells, mass, geometry ───────────────────────────────
  private build(): ClipData {
    const T = this.tris;
    let n = T.n;
    const P = T.pos, C = T.col;
    let warned = '';
    // decimate: drop the smallest triangles beyond the cap
    let keep: Uint8Array | null = null;
    if (n > this.o.triCap) {
      const area = new Float32Array(n);
      for (let t = 0; t < n; t++) area[t] = triArea(P, t * 9);
      const sorted = Float32Array.from(area).sort();
      const thr = sorted[n - this.o.triCap];
      keep = new Uint8Array(n);
      let kept = 0;
      for (let t = 0; t < n && kept < this.o.triCap; t++)
        if (area[t] >= thr) {
          keep[t] = 1;
          kept++;
        }
      warned = `decimated ${n.toLocaleString()} → ${kept.toLocaleString()} triangles`;
      n = kept;
    }
    if (this.overflow && !warned) warned = 'too many triangles: the scan stopped early';
    const cs = this.cell;
    const gx = Math.max(1, Math.ceil((this.maxX - this.minX) / cs));
    const gy = Math.max(1, Math.ceil((this.maxY - this.minY) / cs));
    const gz = Math.max(1, Math.ceil((this.maxZ - this.minZ) / cs));
    const grid = new Int32Array(gx * gy * gz).fill(-1);
    const total = T.n;
    const cellOf = new Int32Array(total).fill(-1);
    // pass 1: occupied cells
    let cells = 0;
    for (let t = 0; t < total; t++) {
      if (keep && !keep[t]) continue;
      const o = t * 9;
      const x = (P[o] + P[o + 3] + P[o + 6]) / 3, y = (P[o + 1] + P[o + 4] + P[o + 7]) / 3, z = (P[o + 2] + P[o + 5] + P[o + 8]) / 3;
      const i = clampI(Math.floor((x - this.minX) / cs), gx), j = clampI(Math.floor((y - this.minY) / cs), gy), k = clampI(Math.floor((z - this.minZ) / cs), gz);
      const g = (k * gy + j) * gx + i;
      if (grid[g] < 0) grid[g] = cells++;
      cellOf[t] = grid[g];
    }
    const ccx = new Float32Array(cells), ccy = new Float32Array(cells), ccz = new Float32Array(cells);
    const chx = new Float32Array(cells), chy = new Float32Array(cells), chz = new Float32Array(cells);
    const cmass = new Float32Array(cells);
    const ci = new Int16Array(cells), cj = new Int16Array(cells), ck = new Int16Array(cells);
    const mn = new Float32Array(cells * 3).fill(Infinity), mx = new Float32Array(cells * 3).fill(-Infinity);
    for (let k = 0; k < gz; k++)
      for (let j = 0; j < gy; j++)
        for (let i = 0; i < gx; i++) {
          const c = grid[(k * gy + j) * gx + i];
          if (c < 0) continue;
          ci[c] = i;
          cj[c] = j;
          ck[c] = k;
        }
    const bx = (this.minX + this.maxX) / 2, by = (this.minY + this.maxY) / 2, bz = (this.minZ + this.maxZ) / 2;
    const pos = new Float32Array(n * 9);
    const acol = new Uint8Array(n * 12);
    const chunk = new Uint16Array(n * 3);
    const nrm = new Int8Array(n * 9);
    let v = 0;
    let bottom = Infinity;
    for (let t = 0; t < total; t++) {
      const c = cellOf[t];
      if (c < 0) continue;
      const o = t * 9;
      const soil = C[t * 4 + 3] === 1; // strata / ground marker (glow 1/255 = soil, never visible as glow)
      cmass[c] += triArea(P, o) * (soil ? CB.soilKg * cs * 0.5 : CB.surfaceKg);
      {
        // flat normal (the shadow bias reads it; the look is flat-shaded anyway)
        const ux = P[o + 3] - P[o], uy = P[o + 4] - P[o + 1], uz = P[o + 5] - P[o + 2];
        const wx = P[o + 6] - P[o], wy = P[o + 7] - P[o + 1], wz = P[o + 8] - P[o + 2];
        let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
        const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        nx = Math.round((nx / l) * 127);
        ny = Math.round((ny / l) * 127);
        nz = Math.round((nz / l) * 127);
        if (!nx && !ny && !nz) ny = 127;
        for (let q = 0; q < 3; q++) {
          nrm[(v + q) * 3] = nx;
          nrm[(v + q) * 3 + 1] = ny;
          nrm[(v + q) * 3 + 2] = nz;
        }
      }
      for (let q = 0; q < 3; q++) {
        const x = P[o + q * 3] - bx, y = P[o + q * 3 + 1] - by, z = P[o + q * 3 + 2] - bz;
        pos[v * 3] = x;
        pos[v * 3 + 1] = y;
        pos[v * 3 + 2] = z;
        acol[v * 4] = C[t * 4];
        acol[v * 4 + 1] = C[t * 4 + 1];
        acol[v * 4 + 2] = C[t * 4 + 2];
        acol[v * 4 + 3] = soil ? 0 : C[t * 4 + 3];
        chunk[v] = c;
        if (y < bottom) bottom = y;
        const m3 = c * 3;
        if (x < mn[m3]) mn[m3] = x;
        if (y < mn[m3 + 1]) mn[m3 + 1] = y;
        if (z < mn[m3 + 2]) mn[m3 + 2] = z;
        if (x > mx[m3]) mx[m3] = x;
        if (y > mx[m3 + 1]) mx[m3 + 1] = y;
        if (z > mx[m3 + 2]) mx[m3 + 2] = z;
        v++;
      }
    }
    let mass = 0;
    for (let c = 0; c < cells; c++) {
      const m3 = c * 3;
      ccx[c] = (mn[m3] + mx[m3]) / 2;
      ccy[c] = (mn[m3 + 1] + mx[m3 + 1]) / 2;
      ccz[c] = (mn[m3 + 2] + mx[m3 + 2]) / 2;
      chx[c] = Math.max(0.35, (mx[m3] - mn[m3]) / 2);
      chy[c] = Math.max(0.35, (mx[m3 + 1] - mn[m3 + 1]) / 2);
      chz[c] = Math.max(0.35, (mx[m3 + 2] - mn[m3 + 2]) / 2);
      cmass[c] = Math.max(50, cmass[c]);
      mass += cmass[c];
    }
    if (mass > CB.massCap) {
      const k = CB.massCap / mass;
      for (let c = 0; c < cells; c++) cmass[c] *= k;
      mass = CB.massCap;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3, true));
    geo.setAttribute('aCol', new THREE.BufferAttribute(acol, 4, true));
    geo.setAttribute('aChunk', new THREE.BufferAttribute(chunk, 1));
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    const o = this.ctx.origin.offset;
    return {
      id: this.id,
      name: this.o.name,
      w: this.maxX - this.minX,
      h: this.maxY - this.minY,
      d: this.maxZ - this.minZ,
      ax: bx + o.x,
      ay: by,
      az: bz + o.z,
      geo,
      tris: n,
      cell: cs,
      gx,
      gy,
      gz,
      cells,
      ccx,
      ccy,
      ccz,
      chx,
      chy,
      chz,
      cmass,
      ci,
      cj,
      ck,
      grid,
      mass,
      bottom: Number.isFinite(bottom) ? bottom : -(this.maxY - this.minY) / 2,
      hasGround: this.hasGround,
      thumb: '',
      refs: 0,
      dropped: false,
      warned,
    };
  }
}

// ─────────────────────────────── helpers ───────────────────────────────
function d2(ax: number, ay: number, az: number, bx: number, by: number, bz: number): number {
  const x = ax - bx, y = ay - by, z = az - bz;
  return x * x + y * y + z * z;
}

function triArea(P: Float32Array, o: number): number {
  const ux = P[o + 3] - P[o], uy = P[o + 4] - P[o + 1], uz = P[o + 5] - P[o + 2];
  const vx = P[o + 6] - P[o], vy = P[o + 7] - P[o + 1], vz = P[o + 8] - P[o + 2];
  const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
  return 0.5 * Math.sqrt(cx * cx + cy * cy + cz * cz);
}

function clampI(i: number, n: number): number {
  return i < 0 ? 0 : i >= n ? n - 1 : i;
}

function to8(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v * 255)));
}

/** Opaque, solid surfaces only (no fx / glass / additive / lines / points). */
function okMaterial(m: THREE.Material | THREE.Material[] | undefined): boolean {
  if (!m) return false;
  if (Array.isArray(m)) return m.some((x) => okMaterial(x));
  if (!m.visible) return false;
  if (m.blending === THREE.AdditiveBlending) return false;
  if (m.transparent && m.opacity < 0.6) return false;
  if (!m.depthWrite) return false;
  const t = m.type;
  if (t === 'PointsMaterial' || t === 'LineBasicMaterial' || t === 'LineDashedMaterial' || t === 'SpriteMaterial' || t === 'ShadowMaterial') return false;
  return true;
}

/** Linear base colour of a material: .color, else a colour-ish uniform, else sandstone. */
function materialColour(m: THREE.Material, out: THREE.Color): void {
  const c = (m as THREE.MeshStandardMaterial).color;
  if (c && (c as THREE.Color).isColor) {
    out.copy(c);
    return;
  }
  const u = (m as THREE.ShaderMaterial).uniforms;
  if (u) {
    for (const k of ['uColor', 'color', 'diffuse', 'uBase', 'uTint']) {
      const v = u[k]?.value as THREE.Color | THREE.Vector3 | undefined;
      if (v && (v as THREE.Color).isColor) {
        out.copy(v as THREE.Color);
        return;
      }
      if (v && (v as THREE.Vector3).isVector3) {
        out.setRGB((v as THREE.Vector3).x, (v as THREE.Vector3).y, (v as THREE.Vector3).z);
        return;
      }
    }
  }
  out.setRGB(0.72, 0.66, 0.58);
}

function materialGlow(m: THREE.Material): number {
  const e = (m as THREE.MeshStandardMaterial).emissive;
  if (!e || !(e as THREE.Color).isColor) return 0;
  const k = (m as THREE.MeshStandardMaterial).emissiveIntensity ?? 1;
  const l = (e.r * 0.3 + e.g * 0.59 + e.b * 0.11) * k;
  return l > 0.05 ? Math.min(1, l * 1.5) : 0;
}

/** Ground top colour by height / slope (snow, rock, grass, sand, the cut top). Alpha 1 = soil marker. */
function groundColour(y: number, slope: number, snowLine: number, cutTop: boolean, out: number[]): void {
  let r: number, g: number, b: number;
  if (cutTop) [r, g, b] = [0.42, 0.33, 0.25];
  else if (y > snowLine + 40 && slope < 1.4) [r, g, b] = [0.92, 0.94, 0.98];
  else if (slope > 0.9) [r, g, b] = [0.42, 0.4, 0.38];
  else if (y < 2.5) [r, g, b] = [0.86, 0.75, 0.53];
  else [r, g, b] = [0.24, 0.42, 0.16];
  out[0] = to8(r);
  out[1] = to8(g);
  out[2] = to8(b);
  out[3] = 1;
}

/** Soil strata colours (alpha 1 = the soil marker: solid mass, no glow). */
function strata(k: number, out: number[]): void {
  const S = [
    [0.2, 0.13, 0.08],
    [0.36, 0.24, 0.14],
    [0.5, 0.36, 0.22],
    [0.42, 0.38, 0.34],
    [0.56, 0.45, 0.34],
    [0.34, 0.32, 0.32],
    [0.48, 0.42, 0.38],
    [0.3, 0.28, 0.3],
    [0.26, 0.24, 0.26],
  ];
  const c = S[Math.min(S.length - 1, k)];
  out[0] = to8(c[0]);
  out[1] = to8(c[1]);
  out[2] = to8(c[2]);
  out[3] = 1;
}
