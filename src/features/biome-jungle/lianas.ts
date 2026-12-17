import * as THREE from 'three';
import { libMaterial } from '../../core/materials';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { CFG } from './config';

/**
 * B06-b · LIANAS strung between the canopy trees (thin spans like power cables). Every ~1.5 s, near the jungle, the
 * standing canopy trees / kapok giants around the camera (`terrain.scatterNear`) are paired with their nearest
 * neighbours (hashed by ABSOLUTE position: the same trees always share the same vines) and each pair gets a sagging
 * 3-sided vine from trunk to trunk just under the crowns; some carry a dangling strand, and about one in five hangs
 * LOW across the forest floor (a car snaps it). ONE indexed mesh (vc.flat), rebuilt only when the set changes.
 * Snapping: anything fast through a vine (car, plane, hero: the focus) or a blast tears it: leaves + splinters burst
 * and both halves drop as hanging strands (until a world restore). A felled tree takes its vines with it. Off on low.
 */

const RINGS = 11;
const SIDES = 3;
const VPI = RINGS * SIDES; // vertices per item
const IPI = (RINGS - 1) * SIDES * 6; // indices per item
const COLORS = [0x3e5a2a, 0x4a6230, 0x55482f, 0x384f26, 0x5d6a34];

interface Tree {
  x: number;
  y: number;
  z: number;
  /** Trunk anchor height above the base, trunk radius there, stable key (ABSOLUTE position). */
  h: number;
  r: number;
  key: number;
}

interface Item {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  sag: number;
  rad: number;
  wig: number;
  col: number;
  /** Span index (hit tests / snapping) or -1 for a strand. */
  span: number;
}

interface Span {
  id: string;
  low: boolean;
}

const _c = new THREE.Color();
const _p = new THREE.Vector3();
const _t = new THREE.Vector3();
const _s = new THREE.Vector3();
const _u = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

function hash01(k: number, salt: number): number {
  let h = (Math.imul(k | 0, 0x9e3779b1) ^ Math.imul(salt, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

export class Lianas {
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private pos: Float32Array = new Float32Array(0);
  private nor: Float32Array = new Float32Array(0);
  private colA: Float32Array = new Float32Array(0);
  /** Centre points of every item (LOCAL, RINGS × 3 per item) for hit tests. */
  private pts: Float32Array = new Float32Array(0);
  private cap = 0;
  private items: Item[] = [];
  private spans: Span[] = [];
  private readonly snapped = new Set<string>();
  private trees: Tree[] = [];
  private readonly buf: number[] = [];
  private scanT = 0;
  private setKey = '';
  private dirty = false;
  private hidden = false;
  private last = new THREE.Vector3();
  private hasLast = false;
  private toastT = 0;
  readonly stats = { spans: 0, strands: 0, snapped: 0, trees: 0, rebuilds: 0 };

  constructor(private ctx: GameContext) {}

  update(dt: number, near: boolean): void {
    const C = CFG.lianas;
    const off = !C.on || !near || this.ctx.quality.level === 'low' || !!(this.ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    if (off) {
      if (this.items.length || this.setKey) this.clear();
      this.hasLast = false;
      return;
    }
    this.toastT -= dt;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = C.every;
      this.scan();
    }
    if (this.dirty) this.rebuild();
    this.touch(dt);
  }

  /** The canopy trees around the camera → spans (only rebuilt when the set changes). */
  private scan(): void {
    const T = this.ctx.terrain;
    if (!T?.scatterNear) return;
    const C = CFG.lianas;
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const trees = this.trees;
    trees.length = 0;
    const take = (model: string, radius: number, max: number, hFrac: number, rad: number, H: number) => {
      const n = T.scatterNear!(model, cam, radius, this.buf, max);
      for (let i = 0; i < n; i++) {
        const b = i * 5;
        const s = this.buf[b + 4] || 1;
        const x = this.buf[b], y = this.buf[b + 1], z = this.buf[b + 2];
        const key = (Math.round((x + o.x) * 2) * 73856093) ^ (Math.round((z + o.z) * 2) * 19349663);
        trees.push({ x, y, z, h: H * s * hFrac, r: rad * s, key });
      }
    };
    take('jungle.jtree', C.radius, C.maxTrees, 0.6, 0.42, 25);
    take('jungle.kapok', C.radius * 1.3, 40, 0.48, 1.5, 55);
    this.stats.trees = trees.length;
    // pairs: each tree → its 1–2 nearest neighbours in [minSpan, maxSpan] (hashed), deduped by the key pair
    const spans: Span[] = [];
    const items: Item[] = [];
    const seen = new Set<string>();
    const cand: { j: number; d: number }[] = [];
    let strands = 0;
    for (let i = 0; i < trees.length && items.length < C.maxItems - 4; i++) {
      const A = trees[i];
      const want = hash01(A.key, 1) < C.twoShare ? 2 : hash01(A.key, 2) < C.oneShare ? 1 : 0;
      if (!want) continue;
      cand.length = 0;
      for (let j = 0; j < trees.length; j++) {
        if (j === i) continue;
        const B = trees[j];
        const d = Math.sqrt((B.x - A.x) ** 2 + (B.z - A.z) ** 2);
        if (d < C.minSpan || d > C.maxSpan || Math.abs(B.y - A.y) > 9) continue;
        cand.push({ j, d });
      }
      cand.sort((p, q) => p.d - q.d);
      for (let k = 0; k < cand.length && k < want; k++) {
        const B = trees[cand[k].j];
        const id = A.key < B.key ? `${A.key}|${B.key}` : `${B.key}|${A.key}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const pk = A.key ^ Math.imul(B.key, 31);
        const low = hash01(pk, 3) < C.lowShare;
        const span = spans.length;
        spans.push({ id, low });
        const dx = B.x - A.x, dz = B.z - A.z;
        const d = cand[k].d;
        const ux = dx / d, uz = dz / d;
        const frA = low ? 0.5 : 1, frB = low ? 0.42 : 1;
        const ax = A.x + ux * A.r, az = A.z + uz * A.r, ay = A.y + A.h * frA * (0.92 + 0.16 * hash01(pk, 4));
        const bx = B.x - ux * B.r, bz = B.z - uz * B.r, by = B.y + B.h * frB * (0.92 + 0.16 * hash01(pk, 5));
        const groundMid = (A.y + B.y) * 0.5;
        // low vines dip to ~1.3 m over the floor (a car's bonnet), high ones sag 6–14 % of the span
        const sag = low ? Math.max(1, (ay + by) * 0.5 - groundMid - (1.1 + 0.6 * hash01(pk, 6))) : d * (0.06 + 0.08 * hash01(pk, 7));
        const rad = 0.07 + 0.08 * hash01(pk, 8);
        const col = Math.floor(hash01(pk, 9) * COLORS.length) % COLORS.length;
        const wig = (hash01(pk, 10) - 0.5) * d * 0.08;
        if (this.snapped.has(id)) {
          // torn: both halves hang from their trunks
          const lA = Math.min(d * 0.5 + sag * 0.5, ay - A.y - 0.6);
          const lB = Math.min(d * 0.5 + sag * 0.5, by - B.y - 0.6);
          items.push({ ax, ay, az, bx: ax + ux * lA * 0.22, by: ay - lA, bz: az + uz * lA * 0.22, sag: lA * 0.05, rad, wig: 0, col, span: -1 });
          items.push({ ax: bx, ay: by, az: bz, bx: bx - ux * lB * 0.22, by: by - lB, bz: bz - uz * lB * 0.22, sag: lB * 0.05, rad, wig: 0, col, span: -1 });
          strands += 2;
          continue;
        }
        items.push({ ax, ay, az, bx, by, bz, sag, rad, wig, col, span });
        // a dangling strand from the lowest point of a high vine
        if (!low && hash01(pk, 11) < C.strandShare) {
          const tm = 0.35 + 0.3 * hash01(pk, 12);
          const mx = ax + (bx - ax) * tm, mz = az + (bz - az) * tm;
          const my = ay + (by - ay) * tm - 4 * sag * tm * (1 - tm);
          const L = Math.min(my - groundMid - 1.5, 3 + 7 * hash01(pk, 13));
          if (L > 1) {
            items.push({ ax: mx, ay: my, az: mz, bx: mx + 0.3, by: my - L, bz: mz + 0.2, sag: 0.1, rad: rad * 0.7, wig: 0, col, span: -1 });
            strands++;
          }
        }
      }
    }
    // only rebuild when the set changed
    let key = `${items.length}:`;
    for (const s of spans) key += `${s.id};`;
    key += `#${this.snapped.size}`;
    if (key === this.setKey) return;
    this.setKey = key;
    this.items = items;
    this.spans = spans;
    this.stats.spans = spans.length;
    this.stats.strands = strands;
    this.dirty = true;
  }

  private ensureMesh(n: number): void {
    if (this.mesh && this.cap >= n) return;
    const cap = Math.max(64, Math.ceil(n * 1.25));
    this.disposeMesh();
    this.cap = cap;
    this.pos = new Float32Array(cap * VPI * 3);
    this.nor = new Float32Array(cap * VPI * 3);
    this.colA = new Float32Array(cap * VPI * 3);
    this.pts = new Float32Array(cap * RINGS * 3);
    const idx = new Uint32Array(cap * IPI);
    let k = 0;
    for (let it = 0; it < cap; it++) {
      const v0 = it * VPI;
      for (let r = 0; r < RINGS - 1; r++) {
        for (let s = 0; s < SIDES; s++) {
          const a = v0 + r * SIDES + s;
          const b = v0 + r * SIDES + ((s + 1) % SIDES);
          const c = a + SIDES;
          const d = b + SIDES;
          idx[k++] = a;
          idx[k++] = c;
          idx[k++] = b;
          idx[k++] = b;
          idx[k++] = c;
          idx[k++] = d;
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.colA, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.setDrawRange(0, 0);
    const m = new THREE.Mesh(g, libMaterial('vc.flat', this.ctx));
    m.name = 'jungle.lianas';
    m.userData.owner = 'jungle.lianas';
    m.frustumCulled = false;
    m.castShadow = false;
    m.receiveShadow = true;
    this.ctx.engine.scene.add(m);
    this.mesh = m;
    this.geo = g;
  }

  /** Write every item's tube (LOCAL; the mesh sits at the origin). */
  private rebuild(): void {
    this.dirty = false;
    const items = this.items;
    if (!items.length) {
      if (this.geo) this.geo.setDrawRange(0, 0);
      return;
    }
    this.ensureMesh(items.length);
    const mesh = this.mesh!;
    mesh.position.set(0, 0, 0);
    mesh.updateMatrix();
    mesh.updateMatrixWorld();
    const P = this.pos, N = this.nor, Cc = this.colA, PT = this.pts;
    for (let it = 0; it < items.length; it++) {
      const e = items[it];
      _c.setHex(COLORS[e.col]);
      const v0 = it * VPI;
      // horizontal side axis (strands: any)
      _s.set(e.bx - e.ax, 0, e.bz - e.az);
      if (_s.lengthSq() < 1e-6) _s.set(1, 0, 0);
      _s.normalize();
      const sx = -_s.z, sz = _s.x;
      for (let r = 0; r < RINGS; r++) {
        const t = r / (RINGS - 1);
        const bend = 4 * t * (1 - t);
        const cx = e.ax + (e.bx - e.ax) * t + sx * e.wig * bend;
        const cy = e.ay + (e.by - e.ay) * t - e.sag * bend;
        const cz = e.az + (e.bz - e.az) * t + sz * e.wig * bend;
        PT[it * RINGS * 3 + r * 3] = cx;
        PT[it * RINGS * 3 + r * 3 + 1] = cy;
        PT[it * RINGS * 3 + r * 3 + 2] = cz;
        // tangent: derivative of the curve
        const dt = 1 - 2 * t;
        _t.set(e.bx - e.ax + sx * e.wig * 4 * dt, e.by - e.ay - e.sag * 4 * dt, e.bz - e.az + sz * e.wig * 4 * dt);
        if (_t.lengthSq() < 1e-8) _t.set(0, -1, 0);
        _t.normalize();
        _p.crossVectors(_t, UP);
        if (_p.lengthSq() < 1e-6) _p.set(1, 0, 0);
        _p.normalize();
        _u.crossVectors(_p, _t).normalize();
        // thinner towards the middle of a span, a darker underside
        const rr = e.rad * (1 - 0.25 * bend);
        for (let s = 0; s < SIDES; s++) {
          const a = (s / SIDES) * Math.PI * 2;
          const ca = Math.cos(a), sa = Math.sin(a);
          const nx = _p.x * ca + _u.x * sa, ny = _p.y * ca + _u.y * sa, nz = _p.z * ca + _u.z * sa;
          const v = (v0 + r * SIDES + s) * 3;
          P[v] = cx + nx * rr;
          P[v + 1] = cy + ny * rr;
          P[v + 2] = cz + nz * rr;
          N[v] = nx;
          N[v + 1] = ny;
          N[v + 2] = nz;
          const sh = ny < 0 ? 0.7 : 1;
          Cc[v] = _c.r * sh;
          Cc[v + 1] = _c.g * sh;
          Cc[v + 2] = _c.b * sh;
        }
      }
    }
    const g = this.geo!;
    const nv = items.length * VPI * 3;
    for (const name of ['position', 'normal', 'color']) {
      const at = g.getAttribute(name) as THREE.BufferAttribute;
      setUpdateRange(at, nv);
      at.needsUpdate = true;
    }
    g.setDrawRange(0, items.length * IPI);
    this.stats.rebuilds++;
  }

  /** Anything fast through a vine snaps it (the focus: car, plane, hero…). */
  private touch(dt: number): void {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    if (!this.hasLast) {
      this.last.copy(f);
      this.hasLast = true;
      return;
    }
    const moved = f.distanceTo(this.last);
    this.last.copy(f);
    if (dt <= 0 || moved > 60 || moved / dt < CFG.lianas.snapSpeed || !this.items.length) return;
    const R = CFG.lianas.hitR;
    const PT = this.pts;
    for (let it = 0; it < this.items.length; it++) {
      const e = this.items[it];
      if (e.span < 0) continue;
      // bounding test (chord box + sag)
      const minX = Math.min(e.ax, e.bx) - R, maxX = Math.max(e.ax, e.bx) + R;
      const minZ = Math.min(e.az, e.bz) - R, maxZ = Math.max(e.az, e.bz) + R;
      if (f.x < minX || f.x > maxX || f.z < minZ || f.z > maxZ) continue;
      if (f.y > Math.max(e.ay, e.by) + R || f.y < Math.min(e.ay, e.by) - e.sag - R) continue;
      const b = it * RINGS * 3;
      for (let r = 0; r < RINGS; r++) {
        const dx = PT[b + r * 3] - f.x, dy = PT[b + r * 3 + 1] - f.y, dz = PT[b + r * 3 + 2] - f.z;
        if (dx * dx + dy * dy + dz * dz < R * R) {
          this.snap(it, r);
          return;
        }
      }
    }
  }

  /** Tear one span (item index, ring) with a burst of leaves. */
  private snap(it: number, ring: number): void {
    const e = this.items[it];
    const sp = this.spans[e.span];
    if (!sp || this.snapped.has(sp.id)) return;
    this.snapped.add(sp.id);
    this.stats.snapped++;
    const b = it * RINGS * 3 + ring * 3;
    _p.set(this.pts[b], this.pts[b + 1], this.pts[b + 2]);
    this.ctx.damage?.debris.burst(_p, { count: 5, size: 0.35, look: 'foliage', speed: 6 });
    this.ctx.fx.dust(_p, 0.6);
    if (this.toastT <= 0) {
      this.toastT = 30;
      this.ctx.events.emit('toast', { text: '🌿 SNAP: lianas tear and whip down around you', ms: 2000 });
    }
    this.scanT = 0; // re-pair now: the torn halves hang
    this.setKey = '';
  }

  /** A blast tears every vine within radius (LOCAL centre). Returns how many. */
  blast(c: THREE.Vector3, radius: number): number {
    let n = 0;
    const r2 = radius * radius;
    for (let it = 0; it < this.items.length; it++) {
      const e = this.items[it];
      if (e.span < 0) continue;
      const sp = this.spans[e.span];
      if (!sp || this.snapped.has(sp.id)) continue;
      const b = it * RINGS * 3 + 5 * 3;
      const dx = this.pts[b] - c.x, dy = this.pts[b + 1] - c.y, dz = this.pts[b + 2] - c.z;
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      this.snapped.add(sp.id);
      n++;
    }
    if (n) {
      this.stats.snapped += n;
      this.scanT = 0;
      this.setKey = '';
    }
    return n;
  }

  /** Tear the n nearest spans to a LOCAL point (command). */
  snapNear(c: THREE.Vector3, n: number): number {
    const list: { it: number; d: number }[] = [];
    for (let it = 0; it < this.items.length; it++) {
      const e = this.items[it];
      if (e.span < 0) continue;
      const b = it * RINGS * 3 + 5 * 3;
      list.push({ it, d: (this.pts[b] - c.x) ** 2 + (this.pts[b + 2] - c.z) ** 2 });
    }
    list.sort((a, b) => a.d - b.d);
    let k = 0;
    for (const e of list) {
      if (k >= n) break;
      const before = this.stats.snapped;
      this.snap(e.it, 5);
      if (this.stats.snapped > before) k++;
    }
    return k;
  }

  /** The nearest low vine (LOCAL midpoint, its direction) for `liana go`. */
  nearestLow(c: THREE.Vector3): { x: number; y: number; z: number; ux: number; uz: number } | null {
    let best: { x: number; y: number; z: number; ux: number; uz: number } | null = null;
    let bd = Infinity;
    for (let it = 0; it < this.items.length; it++) {
      const e = this.items[it];
      if (e.span < 0 || !this.spans[e.span]?.low) continue;
      const b = it * RINGS * 3 + 5 * 3;
      const d = (this.pts[b] - c.x) ** 2 + (this.pts[b + 2] - c.z) ** 2;
      if (d < bd) {
        bd = d;
        const L = Math.sqrt((e.bx - e.ax) ** 2 + (e.bz - e.az) ** 2) || 1;
        best = { x: this.pts[b], y: this.pts[b + 1], z: this.pts[b + 2], ux: (e.bx - e.ax) / L, uz: (e.bz - e.az) / L };
      }
    }
    return best;
  }

  shift(dx: number, dz: number): void {
    // the mesh moves with the scene; the data follows
    for (const e of this.items) {
      e.ax -= dx;
      e.az -= dz;
      e.bx -= dx;
      e.bz -= dz;
    }
    const PT = this.pts;
    for (let i = 0; i < PT.length; i += 3) {
      PT[i] -= dx;
      PT[i + 2] -= dz;
    }
    for (const t of this.trees) {
      t.x -= dx;
      t.z -= dz;
    }
    this.last.x -= dx;
    this.last.z -= dz;
    // the mesh was moved by core; the next rebuild zeroes it and writes the shifted LOCAL data
  }

  /** World restore: every vine grows back. */
  restore(): void {
    this.snapped.clear();
    this.setKey = '';
    this.scanT = 0;
  }

  private clear(): void {
    this.items = [];
    this.spans = [];
    this.setKey = '';
    this.stats.spans = 0;
    this.stats.strands = 0;
    if (this.geo) this.geo.setDrawRange(0, 0);
  }

  private disposeMesh(): void {
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.geo?.dispose();
    }
    this.mesh = null;
    this.geo = null;
  }

  dispose(): void {
    this.disposeMesh();
    this.items = [];
    this.spans = [];
  }
}
