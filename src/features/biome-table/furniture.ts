import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { addUpdateRange, type RangedBuffer } from '../../core/nogc';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { ROOM, RK, RK_COUNT, roomSet, roomSetsInRect, type RoomItem, type RoomSet } from '../../terrain/gen/roomsets';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { TC } from './config';
import { buildKit, kindBox, type KindGeo } from './kit';
import { createFurnitureMaterial } from './material';

/**
 * B21 · the room sets drawn, collided and made breakable:
 *  - a sliced scan ('table' ctx.tasks job) lists the room sets of src/terrain/gen/roomsets.ts within the view and
 *    accepts those standing on pure B21 floor (9 biome samples: the table, its chairs and the floor things);
 *  - ONE BatchedMesh draws every piece of every accepted set (kit.ts: near + far geometry per kind, one material):
 *    an instance per visible item, near geometry within `nearDist`, far beyond, medium / small things culled at
 *    `medDist` / `smallDist`, sets behind the camera dropped. Instance matrices are relative to an ABSOLUTE anchor
 *    (the mesh sits at anchor − origin offset: core's origin shift moves it); a falling group rewrites its items;
 *  - parentless fixed colliders per group near the focus (the table top is `ground`: planes land on it), one D01
 *    handle per group within `dmgDist` (the table: one part per leg). Hits go to `onHit` (the system's falls).
 */

export const GS = { standing: 0, falling: 1, down: 2, gone: 3 } as const;

export interface ItemRt {
  /** BatchedMesh instance (−1 none) and its band (−1 hidden, 0 near, 1 far). */
  slot: number;
  band: number;
  /** Pose relative to the set centre (set.ax, 0, set.az): rest and the animated one (null = rest). */
  rest: THREE.Matrix4;
  cur: THREE.Matrix4 | null;
  hidden: boolean;
  /** Draw class: 0 big (whole view), 1 medium, 2 small. */
  cls: number;
  /** Instance data: rgb tint / pips, a = flash. */
  tint: THREE.Vector4;
  dirty: boolean;
}

export interface GroupRt {
  state: number;
  handle: DestructibleHandle | null;
  cols: RAPIER.Collider[];
  /** State the colliders were built for (−1 none). */
  colsState: number;
  hp: number;
  /** Bounds in the group's yawed frame: centre (relative to the set centre, y ABSOLUTE) and half extents (m). */
  cx: number;
  cy: number;
  cz: number;
  hx: number;
  hy: number;
  hz: number;
  yaw: number;
  flash: number;
  /** Seconds since the last hit (sound / flash throttles). */
  hitT: number;
}

export interface SetRec {
  set: RoomSet;
  /** 0 unknown · 1 accepted · 2 rejected. */
  ok: number;
  items: ItemRt[];
  groups: GroupRt[];
  /** Horizontal distance camera → table centre (m), refreshed. */
  d: number;
  shown: boolean;
  phys: boolean;
  /** Distance focus → table (physics, m). */
  fd: number;
  /** Set centre − anchor (m). */
  offX: number;
  offZ: number;
}

/** Draw class per kind. */
const CLS: number[] = new Array(RK_COUNT).fill(1);
for (const k of [RK.top, RK.leg, RK.chair, RK.lamp, RK.clock, RK.teapot]) CLS[k] = 0;
for (const k of [RK.fork, RK.knife, RK.spoon, RK.pencil, RK.crumb]) CLS[k] = 2;

const BOOK_TINTS = [0x2a5a8a, 0x8a2a2a, 0x2a6a4a, 0xd8b86a].map((h) => new THREE.Color().setHex(h));
const TOY_TINTS = [0xe83a3a, 0x3a7ae8].map((h) => new THREE.Color().setHex(h));
const CHAIR_TINTS = [1, 0.86, 1.12];
const SUIT_RED = new THREE.Color().setHex(0xc81e28);
const SUIT_BLACK = new THREE.Color().setHex(0x141418);
const BALL_TINTS = [1, 0.92, 1.06];

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _b = new THREE.Box3();
const _h = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

export class Furniture {
  readonly mesh: THREE.BatchedMesh;
  readonly material: THREE.MeshStandardMaterial;
  readonly kit: KindGeo[];
  private geoNear: number[] = [];
  private geoFar: number[] = [];
  /** Accepted / rejected / unknown records by set key. */
  readonly recs = new Map<string, SetRec>();
  /** Accepted records within the view (refresh order). */
  readonly visible: SetRec[] = [];
  private anchorX = 0;
  private anchorZ = 0;
  private hasAnchor = false;
  private tableIdx = -2;
  private mix = newBiomeMix();
  private scanX = NaN;
  private scanZ = NaN;
  private scanT = 0;
  private scanQueue: RoomSet[] = [];
  /** Scan cells (i, j, distance) triples and their nearest-first order. */
  private scanCells: number[] = [];
  private scanOrder: number[] = [];
  private scanPos = 0;
  private scanBusy = false;
  private refX = NaN;
  private refZ = NaN;
  private refYaw = 0;
  private refT = 0;
  private active = false;
  private flashing: { r: SetRec; g: number }[] = [];
  /** A group got hit: (record, group, hit). The system decides what falls. */
  onHit: ((r: SetRec, g: number, hit: DamageHit, part: number) => void) | null = null;
  /** A set's runtime was just initialised (quality-dependent visibility). */
  onInit: ((r: SetRec) => void) | null = null;
  /** Leg broken (table handle part). */
  onLeg: ((r: SetRec, leg: number, hit: DamageHit) => void) | null = null;
  readonly stats = { sets: 0, accepted: 0, shown: 0, instances: 0, colliders: 0, handles: 0, scans: 0 };

  constructor(private ctx: GameContext) {
    this.kit = buildKit();
    this.material = createFurnitureMaterial(ctx);
    let verts = 0;
    const uniq = new Set<THREE.BufferGeometry>();
    for (const k of this.kit) {
      uniq.add(k.near);
      uniq.add(k.far);
    }
    for (const g of uniq) verts += g.getAttribute('position').count;
    const mesh = new THREE.BatchedMesh(8192, verts + 64, 0, this.material);
    mesh.name = 'table.furniture';
    mesh.userData.owner = 'table';
    mesh.perObjectFrustumCulled = false; // the far squash draws past the far plane: refresh() culls whole sets
    mesh.sortObjects = false;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const ids = new Map<THREE.BufferGeometry, number>();
    for (const g of uniq) ids.set(g, mesh.addGeometry(g));
    for (let k = 0; k < RK_COUNT; k++) {
      this.geoNear[k] = ids.get(this.kit[k].near)!;
      this.geoFar[k] = ids.get(this.kit[k].far)!;
    }
    // the colours texture from the start (USE_BATCHING_COLOR is part of the program): a hidden warm-up instance
    const w = mesh.addInstance(this.geoFar[RK.leg]);
    mesh.setMatrixAt(w, _m.makeScale(0.001, 0.001, 0.001));
    mesh.setColorAt(w, new THREE.Vector4(1, 1, 1, 0));
    mesh.setVisibleAt(w, false);
    this.mesh = mesh;
  }

  get isActive(): boolean {
    return this.active;
  }

  setActive(on: boolean): void {
    if (on === this.active) return;
    this.active = on;
    if (!on) {
      for (const r of this.visible) this.hideSet(r);
      this.visible.length = 0;
      for (const r of this.recs.values()) this.dropPhysics(r);
      this.mesh.visible = false;
    } else {
      this.mesh.visible = true;
      this.scanX = NaN;
      this.refX = NaN;
    }
  }

  private tableIndex(): number {
    if (this.tableIdx === -2) this.tableIdx = biomeIndexOf('table');
    return this.tableIdx;
  }

  /** Pure B21 floor at an ABSOLUTE point. */
  isTable(ax: number, az: number): boolean {
    const idx = this.tableIndex();
    if (idx < 0) return false;
    const m = sampleBiome(ax, az, CONFIG.game.seed, this.mix);
    return m.a === idx && m.t < 0.12 && m.u < 0.05;
  }

  /** Accept a set: its table, its chairs ring and the cell's floor things all on pure B21 floor. */
  private accept(s: RoomSet): boolean {
    if (!this.isTable(s.ax, s.az)) return false;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      if (!this.isTable(s.ax + Math.cos(a) * 2700, s.az + Math.sin(a) * 2700)) return false;
    }
    return true;
  }

  view(): number {
    const lv = this.ctx.quality.level;
    return lv === 'low' ? TC.viewLow : lv === 'medium' ? TC.viewMedium : TC.view;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number, realDt: number): void {
    if (!this.active) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const cx = cam.x + o.x;
    const cz = cam.z + o.z;
    if (!this.hasAnchor || len2(cx - this.anchorX, cz - this.anchorZ) > 30000) this.rebase(cx, cz);
    // rescan the lattice (sliced acceptance)
    this.scanT -= realDt;
    if (!this.scanBusy && (this.scanT <= 0 || !(len2(cx - this.scanX, cz - this.scanZ) < TC.rescanMove))) this.startScan(cx, cz);
    // LOD refresh
    this.refT -= realDt;
    _v.set(0, 0, -1).applyQuaternion(ctx.engine.camera.quaternion);
    const yaw = Math.atan2(_v.x, _v.z);
    let dy = Math.abs(yaw - this.refYaw);
    if (dy > Math.PI) dy = Math.PI * 2 - dy;
    if (this.refT <= 0 || dy > TC.refreshTurn || !(len2(cx - this.refX, cz - this.refZ) < TC.refreshMove)) {
      this.refT = TC.refresh;
      this.refX = cx;
      this.refZ = cz;
      this.refYaw = yaw;
      this.refresh(cx, cz, _v.x, _v.z);
    }
    // physics + handles near the focus
    this.updatePhysics(realDt);
    // flash decay
    for (let k = this.flashing.length - 1; k >= 0; k--) {
      const f = this.flashing[k];
      const g = f.r.groups[f.g];
      g.flash = Math.max(0, g.flash - dt * 2.5);
      const G = f.r.set.groups[f.g];
      for (let i = G.i0; i < G.i0 + G.n; i++) {
        const it = f.r.items[i];
        it.tint.w = g.flash;
        if (it.slot >= 0) this.putColor(it.slot, it.tint);
      }
      if (g.flash <= 0) this.flashing.splice(k, 1);
    }
    for (const r of this.visible) for (const g of r.groups) g.hitT += dt;
  }

  /** Flash a group (a hit): warm white on every item, decays in ~0.4 s. */
  flash(r: SetRec, g: number, k = 1): void {
    const G = r.groups[g];
    G.flash = Math.min(1.5, Math.max(G.flash, k));
    if (!this.flashing.some((f) => f.r === r && f.g === g)) this.flashing.push({ r, g });
  }

  private rebase(cx: number, cz: number): void {
    this.anchorX = Math.round(cx / 1000) * 1000;
    this.anchorZ = Math.round(cz / 1000) * 1000;
    this.hasAnchor = true;
    const o = this.ctx.origin.offset;
    this.mesh.position.set(this.anchorX - o.x, 0, this.anchorZ - o.z);
    this.mesh.updateMatrixWorld(true);
    for (const r of this.visible) {
      r.offX = r.set.ax - this.anchorX;
      r.offZ = r.set.az - this.anchorZ;
      for (const it of r.items) if (it.slot >= 0) this.writeMatrix(r, it);
    }
  }

  private startScan(cx: number, cz: number): void {
    this.scanX = cx;
    this.scanZ = cz;
    this.scanT = TC.rescan;
    const V = this.view() + 3000;
    // the CELLS nearest first: their room sets are generated inside the sliced job (a cold arrival = ~200 sets)
    const C = ROOM.cell;
    const i0 = Math.floor((cx - V) / C);
    const i1 = Math.floor((cx + V) / C);
    const j0 = Math.floor((cz - V) / C);
    const j1 = Math.floor((cz + V) / C);
    this.scanCells.length = 0;
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) this.scanCells.push(i, j, len2((i + 0.5) * C - cx, (j + 0.5) * C - cz));
    const n = this.scanCells.length / 3;
    const order: number[] = [];
    for (let k = 0; k < n; k++) order.push(k);
    order.sort((a, b) => this.scanCells[a * 3 + 2] - this.scanCells[b * 3 + 2]);
    this.scanQueue.length = 0;
    this.scanOrder = order;
    this.scanPos = 0;
    this.stats.scans++;
    this.scanBusy = true;
    this.ctx.tasks.enqueue('table', () => this.scanStep(), 1);
  }

  /** One slice of the scan: accept unknown sets nearest first (≤ ~1.5 ms). */
  private scanStep(): boolean {
    if (!this.active) {
      this.scanBusy = false;
      return true;
    }
    const t0 = performance.now();
    const V = this.view() + 3000;
    while (this.scanPos < this.scanOrder.length) {
      const k = this.scanOrder[this.scanPos++];
      if (this.scanCells[k * 3 + 2] > V * 1.42) continue;
      const s = roomSet(this.scanCells[k * 3], this.scanCells[k * 3 + 1], CONFIG.game.seed);
      let r = this.recs.get(s.key);
      if (!r) {
        r = { set: s, ok: 0, items: [], groups: [], d: Infinity, shown: false, phys: false, fd: Infinity, offX: 0, offZ: 0 };
        this.recs.set(s.key, r);
      }
      if (r.ok === 0) {
        r.ok = this.accept(s) ? 1 : 2;
        if (r.ok === 1) this.initRec(r);
      }
      if (r.ok === 1 && !this.visible.includes(r)) {
        this.visible.push(r);
        this.refX = NaN; // draw it now
      }
      if (performance.now() - t0 > 1.5) return false;
    }
    // forget records far beyond the view (rejected ones are cheap to keep; accepted drop their runtime)
    const VF = this.view() + 9000;
    for (const [k, r] of this.recs) {
      if (len2(r.set.ax - this.scanX, r.set.az - this.scanZ) < VF * 1.6) continue;
      if (r.shown || r.phys || this.wreckedKeys.has(k)) continue;
      this.recs.delete(k);
    }
    this.scanBusy = false;
    this.stats.sets = this.recs.size;
    let a = 0;
    for (const r of this.recs.values()) if (r.ok === 1) a++;
    this.stats.accepted = a;
    return true;
  }

  /** Sets the system keeps (something broke there): never forgotten. */
  readonly wreckedKeys = new Set<string>();

  /** Rest matrices, tints, group bounds. */
  private initRec(r: SetRec): void {
    const s = r.set;
    r.items = s.items.map((it) => {
      const rest = new THREE.Matrix4();
      _e.set(it.pitch, it.yaw, it.roll, 'YXZ');
      _q.setFromEuler(_e);
      rest.compose(_p.set(it.x - s.ax, it.y, it.z - s.az), _q, _s.set(it.sx, it.sy, it.sz));
      const g = s.groups[it.g];
      return { slot: -1, band: -1, rest, cur: null, hidden: false, cls: g.kind === 'tower' ? 0 : CLS[it.k], tint: this.tintOf(it), dirty: false };
    });
    r.groups = s.groups.map((g, gi) => {
      const lying = g.kind === 'chair' && s.items[g.i0].pitch !== 0;
      const rt: GroupRt = { state: lying ? GS.down : GS.standing, handle: null, cols: [], colsState: -1, hp: this.hpOf(g.kind), cx: 0, cy: 0, cz: 0, hx: 1, hy: 1, hz: 1, yaw: g.yaw, flash: 0, hitT: 9 };
      this.groupBounds(r, gi, rt);
      return rt;
    });
    this.onInit?.(r);
  }

  private tintOf(it: RoomItem): THREE.Vector4 {
    const t = new THREE.Vector4(1, 1, 1, 0);
    if (it.k === RK.book) {
      const c = BOOK_TINTS[it.v % 4];
      t.set(c.r, c.g, c.b, 0);
    } else if (it.k === RK.toyCar) {
      const c = TOY_TINTS[it.v % 2];
      t.set(c.r, c.g, c.b, 0);
    } else if (it.k === RK.chair) {
      const k = CHAIR_TINTS[Math.floor(Math.abs(it.x * 0.013 + it.z * 0.007)) % 3];
      t.set(k, k, k, 0);
    } else if (it.k === RK.domino) {
      t.set(Math.floor(it.v / 8) / 8, (it.v % 8) / 8, 0, 0);
    } else if (it.k === RK.card) {
      const c = Math.floor(Math.abs(it.x + it.z)) % 2 ? SUIT_RED : SUIT_BLACK;
      t.set(c.r, c.g, c.b, 0);
    } else if (it.k === RK.ball) {
      const k = BALL_TINTS[it.v % 3];
      t.set(k, k, k, 0);
    }
    return t;
  }

  private hpOf(kind: string): number {
    switch (kind) {
      case 'table':
        return Infinity;
      case 'chair':
        return TC.hpChair;
      case 'stack':
        return TC.hpStack;
      case 'lamp':
        return TC.hpLamp;
      case 'clock':
        return TC.hpClock;
      case 'teapot':
        return TC.hpTeapot;
      case 'tower':
        return TC.hpTower;
      case 'toy':
        return TC.hpToy;
      case 'domino':
        return TC.hpDomino;
      case 'cards':
        return TC.hpCards;
      default:
        return Infinity;
    }
  }

  /** The group's bounding box in its yawed frame (from the kit boxes of its items at rest). */
  private groupBounds(r: SetRec, gi: number, out: GroupRt): void {
    const s = r.set;
    const G = s.groups[gi];
    const c = Math.cos(G.yaw);
    const sn = Math.sin(G.yaw);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    const n = G.kind === 'table' ? 5 : G.n; // the table: top + legs (the things on it are their own matter)
    for (let i = G.i0; i < G.i0 + n; i++) {
      const it = r.items[i];
      _b.copy(kindBox(this.kit, s.items[i].k)).applyMatrix4(it.rest);
      for (let k = 0; k < 8; k++) {
        _v.set(k & 1 ? _b.max.x : _b.min.x, k & 2 ? _b.max.y : _b.min.y, k & 4 ? _b.max.z : _b.min.z);
        // into the group frame (relative to the set centre, rotated by −yaw)
        const lx = _v.x * c - _v.z * sn;
        const lz = _v.x * sn + _v.z * c;
        x0 = Math.min(x0, lx);
        x1 = Math.max(x1, lx);
        y0 = Math.min(y0, _v.y);
        y1 = Math.max(y1, _v.y);
        z0 = Math.min(z0, lz);
        z1 = Math.max(z1, lz);
      }
    }
    const mx = (x0 + x1) / 2;
    const mz = (z0 + z1) / 2;
    // back to the set frame
    out.cx = mx * c + mz * sn;
    out.cz = -mx * sn + mz * c;
    out.cy = (y0 + y1) / 2;
    out.hx = Math.max(1, (x1 - x0) / 2);
    out.hy = Math.max(1, (y1 - y0) / 2);
    out.hz = Math.max(1, (z1 - z0) / 2);
    out.yaw = G.yaw;
  }

  // ─────────────────────────────── drawing ───────────────────────────────

  private refresh(cx: number, cz: number, fx: number, fz: number): void {
    const V = this.view();
    const near = TC.nearDist;
    const dist = [V, TC.medDist, TC.smallDist];
    const fl = Math.max(1e-6, len2(fx, fz));
    fx /= fl;
    fz /= fl;
    let shown = 0;
    let inst = 0;
    for (let k = this.visible.length - 1; k >= 0; k--) {
      const r = this.visible[k];
      const s = r.set;
      const dx = s.ax - cx;
      const dz = s.az - cz;
      const d = len2(dx, dz);
      r.d = d;
      if (d > V + 6000) {
        this.hideSet(r);
        if (!r.phys) this.visible.splice(k, 1);
        continue;
      }
      // behind the camera (keep the near ones: shadows, the turn-around)
      if (d > 7000 && (dx * fx + dz * fz) / d < -0.35) {
        this.hideSet(r);
        continue;
      }
      if (!r.shown) {
        r.shown = true;
        r.offX = s.ax - this.anchorX;
        r.offZ = s.az - this.anchorZ;
      }
      shown++;
      for (let i = 0; i < r.items.length; i++) {
        const it = r.items[i];
        const si = s.items[i];
        let band = -1;
        if (!it.hidden) {
          const di = len2(si.x - cx, si.z - cz);
          if (di < near) band = 0;
          else if (di < dist[it.cls]) band = 1;
        }
        this.setBand(r, it, si.k, band);
        if (it.slot >= 0) inst++;
      }
    }
    this.stats.shown = shown;
    this.stats.instances = inst;
  }

  private setBand(r: SetRec, it: ItemRt, k: number, band: number): void {
    if (band === it.band) return;
    const M = this.mesh;
    if (band < 0) {
      if (it.slot >= 0) M.deleteInstance(it.slot);
      it.slot = -1;
      it.band = -1;
      return;
    }
    const geo = band === 0 ? this.geoNear[k] : this.geoFar[k];
    if (it.slot < 0) {
      try {
        it.slot = M.addInstance(geo);
      } catch {
        it.slot = -1;
        return; // full: skip (the next refresh retries)
      }
      this.putColor(it.slot, it.tint);
      it.band = band;
      this.writeMatrix(r, it);
      return;
    }
    M.setGeometryIdAt(it.slot, geo);
    it.band = band;
  }

  private hideSet(r: SetRec): void {
    if (!r.shown) return;
    for (const it of r.items) {
      if (it.slot >= 0) this.mesh.deleteInstance(it.slot);
      it.slot = -1;
      it.band = -1;
    }
    r.shown = false;
  }

  /**
   * Instance data writes upload ONLY their texels (BatchedMesh's setMatrixAt / setColorAt flag the whole data texture:
   * ~0.5 MB a frame while a pendulum swings). Matrix rows are multiples of 4 texels, so a matrix never spans rows.
   */
  private putMatrix(id: number, m: THREE.Matrix4): void {
    this.mesh.setMatrixAt(id, m);
    const t = (this.mesh as unknown as { _matricesTexture: THREE.DataTexture | null })._matricesTexture;
    if (t) addUpdateRange(t as unknown as RangedBuffer, id * 16, 16);
  }

  private putColor(id: number, c: THREE.Vector4): void {
    this.mesh.setColorAt(id, c);
    const t = (this.mesh as unknown as { _colorsTexture: THREE.DataTexture | null })._colorsTexture;
    if (t) addUpdateRange(t as unknown as RangedBuffer, id * 4, 4);
  }

  /** Write an item's instance matrix (cur ?? rest, relative to the set → the anchor). */
  writeMatrix(r: SetRec, it: ItemRt): void {
    if (it.slot < 0) return;
    _m.copy(it.cur ?? it.rest);
    _m.elements[12] += r.offX;
    _m.elements[14] += r.offZ;
    this.putMatrix(it.slot, _m);
  }

  /** Re-write the matrices of a group's items (animation). */
  writeGroup(r: SetRec, gi: number): void {
    const G = r.set.groups[gi];
    for (let i = G.i0; i < G.i0 + G.n; i++) this.writeMatrix(r, r.items[i]);
  }

  /** Show / hide an item (gone pieces). */
  setHidden(r: SetRec, i: number, hidden: boolean): void {
    const it = r.items[i];
    if (it.hidden === hidden) return;
    it.hidden = hidden;
    if (hidden) this.setBand(r, it, r.set.items[i].k, -1);
    else this.refX = NaN;
  }

  setTint(r: SetRec, i: number): void {
    const it = r.items[i];
    if (it.slot >= 0) this.putColor(it.slot, it.tint);
  }

  // ─────────────────────────────── physics + D01 ───────────────────────────────

  /** Focus (ABSOLUTE x / z). */
  focusAbs(): { x: number; y: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return { x: f.x + o.x, y: f.y, z: f.z + o.z };
  }

  private physT = 0;
  private updatePhysics(realDt: number): void {
    if ((this.physT -= realDt) > 0) return;
    this.physT = 0.2;
    const f = this.focusAbs();
    let budget = 24;
    let cols = 0;
    let handles = 0;
    for (const r of this.visible) {
      const s = r.set;
      r.fd = len2(s.ax - f.x, s.az - f.z);
      if (r.fd > TC.physDrop) {
        if (r.phys) this.dropPhysics(r);
        continue;
      }
      if (r.fd > TC.physDist && !r.phys) continue;
      r.phys = true;
      for (let gi = 0; gi < r.groups.length; gi++) {
        const g = r.groups[gi];
        const G = s.groups[gi];
        const gd = Math.max(0, len2(G.x - f.x, G.z - f.z) - G.r);
        const want = g.state === GS.gone ? -1 : G.kind === 'table' ? (r.fd < TC.physDist ? g.state : -1) : gd < (G.kind === 'chair' ? TC.legDist : TC.colliderDist) ? g.state : gd < TC.colliderDist ? g.state + 10 : -1;
        if (g.colsState !== want && g.state !== GS.falling && budget > 0) {
          this.dropCols(g);
          if (want >= 0) budget -= this.buildCols(r, gi, want >= 10);
          g.colsState = want;
        }
        cols += g.cols.length;
        // D01
        const wantH = g.state === GS.standing && gd < TC.dmgDist && g.hp > 0;
        if (wantH && !g.handle) this.makeHandle(r, gi);
        else if (!wantH && g.handle) this.dropHandle(g);
        if (g.handle) handles++;
      }
    }
    this.stats.colliders = cols;
    this.stats.handles = handles;
  }

  /** Every set within the given range: build its physics now (commands that put you on a table). */
  prepare(r: SetRec): void {
    r.phys = true;
    if (!this.visible.includes(r)) this.visible.push(r);
    const g = r.groups[0];
    if (g && g.colsState !== g.state) {
      this.dropCols(g);
      this.buildCols(r, 0, false);
      g.colsState = g.state;
    }
  }

  dropPhysics(r: SetRec): void {
    for (const g of r.groups) {
      this.dropCols(g);
      g.colsState = -1;
      this.dropHandle(g);
    }
    r.phys = false;
  }

  dropCols(g: GroupRt): void {
    for (const c of g.cols) this.ctx.physics.removeCollider(c);
    g.cols.length = 0;
  }

  private dropHandle(g: GroupRt): void {
    if (!g.handle) return;
    try {
      g.handle.unregister();
    } catch {
      /* D01 gone */
    }
    g.handle = null;
  }

  /** A cuboid collider (LOCAL centre, half extents, rotation). */
  private cuboid(g: GroupRt, x: number, y: number, z: number, hx: number, hy: number, hz: number, q: THREE.Quaternion, kind: 'ground' | 'building', material: 'wood' | 'glass' | 'plastic' | 'metal'): void {
    const desc = R.ColliderDesc.cuboid(Math.max(0.3, hx), Math.max(0.3, hy), Math.max(0.3, hz)).setTranslation(x, y, z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setCollisionGroups(groups(G.WORLD)).setFriction(kind === 'ground' ? 1 : 0.7);
    const col = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(col, { kind, material });
    g.cols.push(col);
  }

  private cylinder(g: GroupRt, x: number, y: number, z: number, hh: number, rad: number, material: 'wood' | 'glass' | 'plastic' | 'metal'): void {
    const desc = R.ColliderDesc.cylinder(Math.max(0.3, hh), Math.max(0.3, rad)).setTranslation(x, y, z).setCollisionGroups(groups(G.WORLD)).setFriction(0.7);
    const col = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(col, { kind: 'building', material });
    g.cols.push(col);
  }

  private ball(g: GroupRt, x: number, y: number, z: number, rad: number): void {
    const desc = R.ColliderDesc.ball(rad).setTranslation(x, y, z).setCollisionGroups(groups(G.WORLD)).setRestitution(0.6).setFriction(0.6);
    const col = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(col, { kind: 'building', material: 'plastic' });
    g.cols.push(col);
  }

  /**
   * Colliders of group gi for its state (standing: per part; down: one box over its lying bounds). `lite` = beyond
   * the leg distance: chairs get seat + back slabs only. Returns the number made.
   */
  private buildCols(r: SetRec, gi: number, lite: boolean): number {
    const s = r.set;
    const G = s.groups[gi];
    const g = r.groups[gi];
    const o = this.ctx.origin.offset;
    const bx = s.ax - o.x;
    const bz = s.az - o.z;
    const n0 = g.cols.length;
    if (g.state === GS.down && G.kind !== 'ball') {
      if (G.kind === 'cards') return 0; // flat on the floor
      // one box over the lying pose of every item
      for (let i = G.i0; i < G.i0 + (G.kind === 'table' ? 5 : G.n); i++) this.itemBox(r, i, bx, bz, g);
      return g.cols.length - n0;
    }
    for (let i = G.i0; i < G.i0 + G.n; i++) {
      const si = s.items[i];
      const it = r.items[i];
      if (it.hidden) continue;
      const M = it.cur ?? it.rest;
      M.decompose(_p, _q, _s);
      const px = _p.x + bx;
      const pz = _p.z + bz;
      switch (si.k) {
        case RK.top:
          this.cuboid(g, px, _p.y + ROOM.topT / 2, pz, ROOM.tableW / 2, ROOM.topT / 2, ROOM.tableL / 2, _q, 'ground', 'wood');
          break;
        case RK.leg:
          this.cuboid(g, px, _p.y + _s.y / 2, pz, ROOM.leg / 2, _s.y / 2, ROOM.leg / 2, _q, 'building', 'wood');
          break;
        case RK.chair: {
          const hw = ROOM.chairW / 2;
          const hd = ROOM.chairD / 2;
          const S = ROOM.seat;
          const add = (lx: number, ly: number, lz: number, hx: number, hy: number, hz: number) => {
            _v.set(lx, ly, lz).applyQuaternion(_q);
            this.cuboid(g, px + _v.x, _p.y + _v.y, pz + _v.z, hx, hy, hz, _q, 'building', 'wood');
          };
          add(0, S - 20, 0, hw, 20, hd);
          add(0, (S + ROOM.back) / 2, -hd + 23, hw, (ROOM.back - S) / 2, 23);
          if (!lite) for (const [x, z] of [[hw - 23, hd - 23], [-(hw - 23), hd - 23], [hw - 23, -(hd - 23)], [-(hw - 23), -(hd - 23)]]) add(x, (S - 40) / 2, z, 23, (S - 40) / 2, 23);
          break;
        }
        case RK.book: {
          // a stack: one box from the bottom book over the stack's height (the first book only)
          if (i !== G.i0) break;
          const h = Math.max(20, G.h);
          _v.set(0, h / 2, 0);
          this.cuboid(g, px, _p.y + h / 2, pz, 150 * _s.x, h / 2, 108 * _s.z, _q, 'building', 'wood');
          break;
        }
        case RK.cup:
          this.cylinder(g, px, _p.y + ROOM.cupH / 2, pz, ROOM.cupH / 2, ROOM.cupR, 'glass');
          break;
        case RK.saucer:
          this.cylinder(g, px, _p.y + ROOM.saucerH / 2, pz, ROOM.saucerH / 2, ROOM.saucerR, 'glass');
          break;
        case RK.plate:
          this.cylinder(g, px, _p.y + 7.5, pz, 7.5, ROOM.plateR, 'glass');
          break;
        case RK.pencil:
          this.cuboid(g, px, _p.y + 4.6, pz, 4.6, 4.6, 125, _q, 'building', 'wood');
          break;
        case RK.toyCar: {
          _v.set(0, 42 * _s.y, 0).applyQuaternion(_q);
          this.cuboid(g, px + _v.x, _p.y + _v.y, pz + _v.z, 47 * _s.x, 42 * _s.y, 97 * _s.z, _q, 'building', 'plastic');
          break;
        }
        case RK.ball:
          // the geometry's origin is the ball's bottom: its centre through the (rolled) matrix
          _v.set(0, 45, 0).applyMatrix4(M);
          this.ball(g, _v.x + bx, _v.y, _v.z + bz, 45);
          break;
        case RK.domino: {
          const D = ROOM.domino;
          _v.set(0, D.h / 2, 0).applyQuaternion(_q);
          this.cuboid(g, px + _v.x, _p.y + _v.y, pz + _v.z, D.w / 2, D.h / 2, D.t / 2, _q, 'building', 'plastic');
          break;
        }
        case RK.card:
          if (i === G.i0) {
            // the whole house: one box
            _q.setFromAxisAngle(UP, g.yaw);
            this.cuboid(g, g.cx + bx, g.cy, g.cz + bz, g.hx, g.hy, g.hz, _q, 'building', 'plastic');
          }
          break;
        case RK.lamp:
          this.cylinder(g, px, _p.y + 45, pz, 45, 190, 'metal');
          this.cylinder(g, px, _p.y + 840, pz, 760, 16, 'metal');
          this.cylinder(g, px, _p.y + ROOM.lampH - 250, pz, 210, 270, 'wood');
          break;
        case RK.clock: {
          const add = (ly: number, hx: number, hy: number, hz: number) => {
            _v.set(0, ly, 0).applyQuaternion(_q);
            this.cuboid(g, px + _v.x, _p.y + _v.y, pz + _v.z, hx, hy, hz, _q, 'building', 'wood');
          };
          add(150, 350, 150, 240);
          add(900, 270, 600, 170);
          add(1850, 320, 350, 220);
          add(2300, 350, 100, 230);
          break;
        }
        case RK.teapot:
          this.cylinder(g, px, _p.y + 200, pz, 200, 225, 'glass');
          break;
        default:
          break;
      }
    }
    return g.cols.length - n0;
  }

  /** One box over an item's current pose (kit bounds × its matrix). */
  private itemBox(r: SetRec, i: number, bx: number, bz: number, g: GroupRt): void {
    const it = r.items[i];
    if (it.hidden) return;
    const M = it.cur ?? it.rest;
    _b.copy(kindBox(this.kit, r.set.items[i].k));
    _b.getCenter(_v);
    _b.getSize(_h);
    M.decompose(_p, _q, _s);
    _v.multiply(_s).applyQuaternion(_q);
    this.cuboid(g, _p.x + _v.x + bx, _p.y + _v.y, _p.z + _v.z + bz, (_h.x * _s.x) / 2, (_h.y * _s.y) / 2, (_h.z * _s.z) / 2, _q, 'building', 'wood');
  }

  private makeHandle(r: SetRec, gi: number): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const s = r.set;
    const G = s.groups[gi];
    const g = r.groups[gi];
    const o = this.ctx.origin.offset;
    try {
      const parts =
        G.kind === 'table'
          ? [1, 2, 3, 4].map((li) => {
              const leg = s.items[G.i0 + li];
              // offsets in the yawed frame
              const dx = leg.x - s.ax - g.cx;
              const dz = leg.z - s.az - g.cz;
              const c = Math.cos(g.yaw);
              const sn = Math.sin(g.yaw);
              return { offset: new THREE.Vector3(dx * c - dz * sn, (ROOM.top - ROOM.topT) / 2 + s.base - g.cy, dx * sn + dz * c), half: new THREE.Vector3(ROOM.leg / 2 + 20, (ROOM.top - ROOM.topT) / 2, ROOM.leg / 2 + 20), hp: TC.hpLeg, material: 'wood' as const };
            })
          : undefined;
      g.handle = dmg.register({
        kind: G.kind === 'table' ? 'structure' : 'prop',
        material: G.kind === 'cards' || G.kind === 'stack' || G.kind === 'tower' ? 'wood' : G.kind === 'teapot' ? 'glass' : G.kind === 'toy' || G.kind === 'domino' ? 'metal' : 'wood',
        center: new THREE.Vector3(s.ax + g.cx - o.x, g.cy, s.az + g.cz - o.z),
        half: new THREE.Vector3(g.hx, g.hy, g.hz),
        yaw: g.yaw,
        hp: Infinity,
        parts,
        height: g.hy * 2,
        noTarget: G.kind === 'domino' || G.kind === 'toy',
        owner: this,
        onHit: (_h, hit) => this.hit(r, gi, hit),
        onPartDestroyed: (_h, part, hit) => {
          if (G.kind === 'table') this.onLeg?.(r, part, hit);
        },
      });
    } catch {
      g.handle = null;
    }
  }

  private hit(r: SetRec, gi: number, hit: DamageHit): void {
    const g = r.groups[gi];
    if (g.state !== GS.standing) return;
    const amt = hit.amount;
    if (!(amt > 0)) return;
    if (g.hitT > 0.15) this.flash(r, gi, Math.min(1, 0.25 + amt / 3000));
    g.hitT = 0;
    if (Number.isFinite(g.hp)) g.hp -= amt;
    this.onHit?.(r, gi, hit, hit.part);
  }

  /** Restore everything (world restore): standing, rest poses, HP. */
  restoreAll(): void {
    for (const r of this.recs.values()) {
      if (r.ok !== 1 || !r.items.length) continue;
      for (let i = 0; i < r.items.length; i++) {
        const it = r.items[i];
        it.cur = null;
        it.hidden = false;
        it.tint.w = 0;
        if (it.slot >= 0) {
          this.writeMatrix(r, it);
          this.putColor(it.slot, it.tint);
        }
      }
      for (let gi = 0; gi < r.groups.length; gi++) {
        const g = r.groups[gi];
        const RG = r.set.groups[gi];
        g.state = RG.kind === 'chair' && r.set.items[RG.i0].pitch !== 0 ? GS.down : GS.standing;
        g.hp = this.hpOf(RG.kind);
        this.dropCols(g);
        g.colsState = -1;
        if (g.handle) {
          try {
            g.handle.restore();
          } catch {
            /* D01 gone */
          }
        }
      }
    }
    this.wreckedKeys.clear();
    this.refX = NaN;
  }

  /** Nearest accepted record to an ABSOLUTE point (optionally with a filter), within max m. */
  nearest(ax: number, az: number, max: number, pred?: (r: SetRec) => boolean): SetRec | null {
    let best: SetRec | null = null;
    let bd = max;
    for (const r of this.recs.values()) {
      if (r.ok !== 1) continue;
      const d = len2(r.set.ax - ax, r.set.az - az);
      if (d < bd && (!pred || pred(r))) {
        bd = d;
        best = r;
      }
    }
    return best;
  }

  /**
   * Find (synchronously) the nearest accepted set to an ABSOLUTE point within `max` m (commands far away: accepts
   * up to `budget` unknown sets on the spot, nearest first).
   */
  findSync(ax: number, az: number, max: number, pred?: (s: RoomSet) => boolean, budget = 60): SetRec | null {
    const list = roomSetsInRect(ax - max, az - max, ax + max, az + max, CONFIG.game.seed, []);
    list.sort((a, b) => len2(a.ax - ax, a.az - az) - len2(b.ax - ax, b.az - az));
    for (const s of list) {
      if (pred && !pred(s)) continue;
      let r = this.recs.get(s.key);
      if (!r) {
        r = { set: s, ok: 0, items: [], groups: [], d: Infinity, shown: false, phys: false, fd: Infinity, offX: 0, offZ: 0 };
        this.recs.set(s.key, r);
      }
      if (r.ok === 0) {
        if (budget-- <= 0) return null;
        r.ok = this.accept(s) ? 1 : 2;
        if (r.ok === 1) this.initRec(r);
      }
      if (r.ok === 1) {
        if (!this.visible.includes(r)) this.visible.push(r);
        this.refX = NaN;
        return r;
      }
    }
    return null;
  }

  /** World-space (LOCAL) matrix of an item now. */
  itemWorld(r: SetRec, i: number, out: THREE.Matrix4): THREE.Matrix4 {
    const it = r.items[i];
    const o = this.ctx.origin.offset;
    out.copy(it.cur ?? it.rest);
    out.elements[12] += r.set.ax - o.x;
    out.elements[14] += r.set.az - o.z;
    return out;
  }

  dispose(): void {
    for (const r of this.recs.values()) this.dropPhysics(r);
    this.ctx.tasks.cancel('table');
    this.mesh.removeFromParent();
    this.mesh.dispose();
    for (const k of this.kit) {
      k.near.dispose();
      k.far.dispose();
    }
    this.material.dispose();
  }
}

void _m2;
