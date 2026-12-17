import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { setUpdateRange } from '../../core/nogc';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { baseHeight } from '../../terrain/gen/height';
import { hash2 } from '../../terrain/gen/noise';
import { WALL, junctionsInRect, newPanel, panelAt, panelKey, panelsInRect, type WallJunction, type WallPanel } from '../../terrain/gen/walls';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { MC } from './config';
import { KIND, createWallMaterial, wallBoxGeometry } from './material';

/**
 * B19 · the great walls (src/terrain/gen/walls.ts lattice) drawn, collided and broken:
 *  - a sliced scan ('mega' ctx.tasks job) lists the panels within the view (W04 horizon, ≥ 30 km; low 18 km), keeps
 *    those where B19 is dominant (a breach or the biome border leaves broken stumps), samples their ground;
 *  - ONE InstancedMesh of unit boxes draws everything (material.ts): panels one by one within `lod1`, in 2 km groups
 *    within `lod2`, 4 km groups beyond; near detail (crenellations, antenna forests, gate frames) within `detail`;
 *    junction towers; fallen slabs, stumps and rubble. Instance translations are relative to an ABSOLUTE anchor (the
 *    mesh sits at anchor − origin offset: core's origin shift moves it, nothing to redo);
 *  - box colliders + a D01 handle per standing panel within `colliderDist` (gates = 3 boxes: two sides + the lintel;
 *    road gates are cut where a highway crosses the base line); hits drain the panel's own HP (base hits × baseMul,
 *    neighbours take `neighbourShare`), a panel at 0 HP falls;
 *  - the fall (scripted, kinematic): rotation about its base edge on the far side, slow lean then the slam (25 s,
 *    the top edge passes Mach 2 at the end), a kinematic body pushes what it meets, the landing (`onLand`) is the
 *    system's show (dust wall, crush, boom); the neighbours crack and lean. Fallen panels lie as 120 m ridges (fixed
 *    colliders) until a world restore.
 */

const TAU = Math.PI * 2;
const SINK = 40;

export const ST = { standing: 0, falling: 1, fallen: 2 } as const;

export interface PanelRec {
  key: string;
  P: WallPanel;
  /** Biome checked / B19 here and not a seeded breach. */
  checked: boolean;
  exists: boolean;
  /** Ground under the panel (ABSOLUTE y): base of the slab (sunk), the centre ground. NaN until sampled. */
  y0: number;
  yc: number;
  state: number;
  hp: number;
  crack: number;
  /** Lean (rad, signed: + = toward +n) and its target. */
  lean: number;
  leanTo: number;
  /** Fall side (±1 along n), elapsed (s). */
  side: number;
  fallT: number;
  /** Road gates (along offset, width) pairs; `roadV` = the highway graph version they were cut for (−1 = never). */
  roadGates: number[];
  roadV: number;
  // near runtime
  cols: RAPIER.Collider[];
  colsState: number;
  colsGates: number;
  colsLean: number;
  /** Last road-gate check (s, system clock). */
  roadT: number;
  body: RAPIER.RigidBody | null;
  handle: DestructibleHandle | null;
  /** Instance indices written for this panel's moving pieces (falling / leaning), −1 = none. */
  dynI: number[];
  dynPieces: number[];
  stamp: number;
  /** Visible-set tag (setVisible). */
  vis: number;
  boomed: boolean;
}

export interface TowerRec {
  key: string;
  ax: number;
  az: number;
  y0: number;
  yaw: number;
}

const _m = new THREE.Matrix4();
const _mp = new THREE.Matrix4();
const _mt = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _axis = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const _e = new THREE.Euler();

/** Solid intervals of [-L/2, L/2] minus the given holes ([c, w] pairs + an optional cut). Writes [a0, a1] pairs. */
function solidIntervals(L: number, holes: number[], cut0: number, cut1: number, out: number[]): number[] {
  out.length = 0;
  out.push(-L / 2, L / 2);
  const sub = (h0: number, h1: number) => {
    for (let i = 0; i < out.length; i += 2) {
      const a = out[i];
      const b = out[i + 1];
      if (h1 <= a || h0 >= b) continue;
      const parts: number[] = [];
      if (h0 > a + 2) parts.push(a, h0);
      if (h1 < b - 2) parts.push(h1, b);
      out.splice(i, 2, ...parts);
      i += parts.length - 2;
    }
  };
  if (Number.isFinite(cut0)) sub(cut0, cut1);
  for (let i = 0; i < holes.length; i += 2) sub(holes[i] - holes[i + 1] / 2, holes[i] + holes[i + 1] / 2);
  return out;
}

export class WallSystem {
  readonly recs = new Map<string, PanelRec>();
  readonly towers = new Map<string, TowerRec>();
  /** Panels that broke (state survives the record being pruned): key → [state, side, lean]. */
  readonly broken = new Map<string, { state: number; side: number }>();
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;
  private readonly aSlab: THREE.InstancedBufferAttribute;
  private readonly cap: number;
  /** ABSOLUTE anchor of the instance translations (x / z). */
  readonly anchor = { x: 0, z: 0 };
  /** The visible standing panels after the last scan (for beacons, sirens, commands). */
  readonly visible: PanelRec[] = [];
  readonly visibleTowers: TowerRec[] = [];
  readonly stats = { panels: 0, visible: 0, instances: 0, towers: 0, colliders: 0, handles: 0, falling: 0, fallen: 0, scans: 0, scanMs: 0, rebuilds: 0, roadGates: 0 };
  /** Called when a panel lands (the system's show), starts to fall, or the instance set was rebuilt. */
  onLand: ((r: PanelRec) => void) | null = null;
  onFall: ((r: PanelRec) => void) | null = null;
  onRebuilt: (() => void) | null = null;
  private megaIdx = -2;
  private readonly mix = newBiomeMix();
  private okX = NaN;
  private okZ = NaN;
  private okM = 0;
  private okV = false;
  private scanning = false;
  private scanGen = 0;
  private lastScanX = NaN;
  private lastScanZ = NaN;
  private scanT = 0;
  private dirty = false;
  private rebuildT = 0;
  private readonly triples: number[] = [];
  private readonly juncs: WallJunction[] = [];
  private readonly ints: number[] = [];
  private readonly holes: number[] = [];
  private frame = 0;
  private colScanT = 0;
  private roadQ: PanelRec[] = [];
  private nearCols = 0;
  private hitList: DestructibleHandle[] = [];
  /** Falls asked from inside D01 callbacks: started in update(). */
  private toFall: { r: PanelRec; side: number }[] = [];
  private clock = 0;
  view = 30000;
  /** Focus (ABSOLUTE) used by the last rebuild. */
  private fx = 0;
  private fz = 0;
  private active = false;

  constructor(private ctx: GameContext) {
    this.cap = 6144;
    this.material = createWallMaterial(ctx);
    const g = wallBoxGeometry();
    this.aSlab = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 4), 4);
    this.aSlab.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aSlab', this.aSlab);
    this.mesh = new THREE.InstancedMesh(g, this.material, this.cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = true;
    this.mesh.castShadow = false;
    this.mesh.name = 'mega.walls';
    this.mesh.userData.owner = 'mega';
  }

  // ─────────────────────────────── queries ───────────────────────────────

  /** B19 dominant at an ABSOLUTE point (margin-cached along a line). */
  isMega(ax: number, az: number): boolean {
    if (this.megaIdx === -2) this.megaIdx = biomeIndexOf('mega');
    if (this.megaIdx < 0) return false;
    if (Number.isFinite(this.okX) && len2(ax - this.okX, az - this.okZ) < this.okM) return this.okV;
    const m = sampleBiome(ax, az, CONFIG.game.seed, this.mix);
    const v = m.a === this.megaIdx && m.t < 0.45;
    this.okX = ax;
    this.okZ = az;
    this.okM = Math.max(0, m.margin - 30);
    this.okV = v;
    return v;
  }

  /** The record of a panel (made + biome-checked on demand). */
  rec(f: number, k: number, p: number): PanelRec {
    const key = panelKey(f, k, p);
    let r = this.recs.get(key);
    if (r) return r;
    const P = panelAt(CONFIG.game.seed, f, k, p, newPanel());
    r = {
      key, P, checked: false, exists: false, y0: NaN, yc: NaN, state: ST.standing, hp: MC.hp, crack: 0, lean: 0, leanTo: 0, side: 1, fallT: 0,
      roadGates: [], roadV: -1, roadT: -99, cols: [], colsState: -1, colsGates: -1, colsLean: 0, body: null, handle: null, dynI: [], dynPieces: [], stamp: 0, vis: 0, boomed: false,
    };
    const b = this.broken.get(key);
    if (b) {
      r.state = b.state === ST.falling ? ST.fallen : b.state;
      r.side = b.side;
      r.hp = 0;
      r.crack = 1;
    }
    this.recs.set(key, r);
    return r;
  }

  private check(r: PanelRec): boolean {
    if (!r.checked) {
      r.checked = true;
      r.exists = !r.P.breach && this.isMega(r.P.ax, r.P.az);
    }
    return r.exists;
  }

  private ground(r: PanelRec): void {
    if (Number.isFinite(r.y0)) return;
    const P = r.P;
    const seed = CONFIG.game.seed;
    const h = P.len / 2 - 20;
    const g0 = baseHeight(P.ax - P.dx * h, P.az - P.dz * h, seed);
    const g1 = baseHeight(P.ax + P.dx * h, P.az + P.dz * h, seed);
    const gc = baseHeight(P.ax, P.az, seed);
    r.y0 = Math.min(g0, g1, gc) - SINK;
    r.yc = gc;
  }

  /** Is panel p±1 there (exists, not fallen)? */
  private neighbourUp(r: PanelRec, dp: number): boolean {
    const n = this.rec(r.P.f, r.P.k, r.P.p + dp);
    return this.check(n);
  }

  /** The standing panel nearest to an ABSOLUTE point within `max` m (scans the lattice; null = none). */
  nearestPanel(ax: number, az: number, max: number, standingOnly = true): PanelRec | null {
    const seed = CONFIG.game.seed;
    let best: PanelRec | null = null;
    let bd = max;
    for (const R0 of [Math.min(max, 6000), max]) {
      panelsInRect(seed, ax - R0, az - R0, ax + R0, az + R0, this.triples);
      for (let i = 0; i < this.triples.length; i += 3) {
        const r = this.rec(this.triples[i], this.triples[i + 1], this.triples[i + 2]);
        const d = len2(r.P.ax - ax, r.P.az - az);
        if (d >= bd) continue;
        if (!this.check(r)) continue;
        if (standingOnly && r.state !== ST.standing) continue;
        bd = d;
        best = r;
      }
      if (best) break;
    }
    if (best) this.ground(best);
    return best;
  }

  /** Every gate (seeded + road) of the known panels near an ABSOLUTE point (nearest first). */
  gatesNear(ax: number, az: number, max: number): { r: PanelRec; s: number; w: number; d: number }[] {
    const out: { r: PanelRec; s: number; w: number; d: number }[] = [];
    const seed = CONFIG.game.seed;
    panelsInRect(seed, ax - max, az - max, ax + max, az + max, this.triples);
    for (let i = 0; i < this.triples.length; i += 3) {
      const r = this.rec(this.triples[i], this.triples[i + 1], this.triples[i + 2]);
      if (!this.check(r) || r.state !== ST.standing) continue;
      const P = r.P;
      if (Number.isFinite(P.gate)) out.push({ r, s: P.gate, w: WALL.gateW, d: len2(P.ax + P.dx * P.gate - ax, P.az + P.dz * P.gate - az) });
      for (let g = 0; g < r.roadGates.length; g += 2) out.push({ r, s: r.roadGates[g], w: r.roadGates[g + 1], d: len2(P.ax + P.dx * r.roadGates[g] - ax, P.az + P.dz * r.roadGates[g] - az) });
    }
    out.sort((a, b) => a.d - b.d);
    for (const g of out) this.ground(g.r);
    return out;
  }

  /** Top of a panel (ABSOLUTE y). */
  topY(r: PanelRec): number {
    this.ground(r);
    return r.yc + r.P.h;
  }

  // ─────────────────────────────── scan ───────────────────────────────

  private focusAbs(): { x: number; z: number; y: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return { x: f.x + o.x, z: f.z + o.z, y: f.y };
  }

  private viewRadius(): number {
    const low = this.ctx.quality.level === 'low';
    if (low) return MC.lowView;
    const hz = (this.ctx.terrain as unknown as { horizon?: number }).horizon ?? MC.minView;
    return Math.max(MC.minView, Math.min(MC.maxView, hz));
  }

  /** The sliced scan: list + check + ground every panel in view, then rebuild. */
  private *scanJob(gen: number, fx: number, fz: number, R0: number): Generator<void, void, void> {
    const t0 = performance.now();
    const seed = CONFIG.game.seed;
    let tick = performance.now();
    const step = () => performance.now() - tick > 1.6;
    panelsInRect(seed, fx - R0, fz - R0, fx + R0, fz + R0, this.triples);
    const list = this.triples.slice();
    const keep: PanelRec[] = [];
    // two passes: the panels within 5 km first (drawn + collided at once after a teleport), then the rest
    const NEAR = 5000;
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < list.length; i += 3) {
        if (gen !== this.scanGen) return;
        const r = this.rec(list[i], list[i + 1], list[i + 2]);
        const d = len2(r.P.ax - fx, r.P.az - fz);
        if (d > R0 + 400 || (pass === 0) !== d < NEAR) continue;
        if (this.check(r)) {
          this.ground(r);
          keep.push(r);
        }
        if (step()) {
          yield;
          tick = performance.now();
        }
      }
      if (pass === 0 && keep.length) {
        // show the near walls now
        for (const r of keep) {
          this.neighbourUp(r, -1);
          this.neighbourUp(r, 1);
        }
        this.setVisible(keep.slice());
        this.dirty = true;
        yield;
        tick = performance.now();
      }
    }
    // neighbours (stumps) — make sure p ± 1 are checked
    for (const r of keep) {
      this.neighbourUp(r, -1);
      this.neighbourUp(r, 1);
      if (step()) {
        yield;
        tick = performance.now();
        if (gen !== this.scanGen) return;
      }
    }
    // junction towers
    junctionsInRect(seed, fx - R0, fz - R0, fx + R0, fz + R0, this.juncs);
    this.visibleTowers.length = 0;
    const fam = panelAt(seed, 0, 0, 0, newPanel());
    for (const j of this.juncs) {
      if (len2(j.ax - fx, j.az - fz) > R0) continue;
      const key = `${j.k0}x${j.k1}`;
      let t = this.towers.get(key);
      if (!t) {
        if (!this.isMega(j.ax, j.az)) continue;
        t = { key, ax: j.ax, az: j.az, y0: baseHeight(j.ax, j.az, seed) - SINK, yaw: fam.yaw };
        this.towers.set(key, t);
      }
      this.visibleTowers.push(t);
    }
    this.setVisible(keep);
    // prune far records (broken ones live on in `broken`)
    if (this.recs.size > 12000) {
      for (const [k, r] of this.recs) if (len2(r.P.ax - fx, r.P.az - fz) > R0 + 20000 && !r.cols.length && !r.handle && !r.body) this.recs.delete(k);
    }
    if (this.towers.size > 400) for (const [k, t] of this.towers) if (len2(t.ax - fx, t.az - fz) > R0 + 20000) this.towers.delete(k);
    this.stats.panels = this.recs.size;
    this.stats.visible = this.visible.length;
    this.stats.towers = this.visibleTowers.length;
    this.stats.scans++;
    this.stats.scanMs = Math.round(performance.now() - t0);
    this.dirty = true;
  }

  /** Replace the visible set: panels that left it drop their colliders / D01 handle; falling ones stay listed. */
  private setVisible(list: PanelRec[]): void {
    const tag = ++this.visTag;
    for (const r of list) r.vis = tag;
    for (const r of this.visible) {
      if (r.vis === tag) continue;
      if (r.state === ST.falling) {
        r.vis = tag;
        list.push(r);
      } else this.dropNear(r);
    }
    this.visible.length = 0;
    for (const r of list) this.visible.push(r);
  }

  private visTag = 0;

  private startScan(fx: number, fz: number): void {
    const gen = ++this.scanGen;
    this.scanning = true;
    this.lastScanX = fx;
    this.lastScanZ = fz;
    const R0 = (this.view = this.viewRadius());
    const job = this.scanJob(gen, fx, fz, R0);
    this.ctx.tasks.enqueue('mega', () => {
      if (gen !== this.scanGen) return true;
      const r = job.next();
      if (r.done) {
        if (gen === this.scanGen) this.scanning = false;
        return true;
      }
      return false;
    });
  }

  /** Is the biome near (the module runs its scan / colliders)? Set by the system every second. */
  setActive(on: boolean): void {
    if (on === this.active) return;
    this.active = on;
    if (!on) {
      this.scanGen++;
      this.scanning = false;
      this.visible.length = 0;
      this.visibleTowers.length = 0;
      this.dropAllNear();
      this.mesh.count = 0;
      this.lastScanX = NaN;
      this.onRebuilt?.();
    }
  }

  get isActive(): boolean {
    return this.active;
  }

  /** Force a rescan now (teleports, restores). */
  refresh(): void {
    this.lastScanX = NaN;
    this.scanT = 0;
  }

  // ─────────────────────────────── update ───────────────────────────────

  update(dt: number, realDt: number): void {
    this.frame++;
    this.clock += realDt;
    if (!this.active) return;
    while (this.toFall.length) {
      const q = this.toFall.shift()!;
      if (!this.fall(q.r, q.side)) q.r.hp = Math.max(q.r.hp, 1);
    }
    const f = this.focusAbs();
    this.scanT -= realDt;
    const moved = !Number.isFinite(this.lastScanX) || len2(f.x - this.lastScanX, f.z - this.lastScanZ) > MC.rescanMove;
    if (!this.scanning && (moved || this.scanT <= 0)) {
      this.scanT = MC.rescan * 4;
      if (moved || Math.abs(this.viewRadius() - this.view) > 4000) this.startScan(f.x, f.z);
    }
    // falls + leans
    let animating = false;
    for (const r of this.visible) {
      if (r.state === ST.falling) {
        this.stepFall(r, dt);
        animating = true;
      } else if (r.lean !== r.leanTo) {
        const sp = 0.035 * dt;
        r.lean = Math.abs(r.leanTo - r.lean) < sp ? r.leanTo : r.lean + Math.sign(r.leanTo - r.lean) * sp;
        animating = true;
        if (r.lean === r.leanTo) this.dirty = true;
      }
    }
    this.rebuildT -= realDt;
    if (this.dirty && this.rebuildT <= 0) {
      this.rebuild(f.x, f.z);
      this.rebuildT = 0.25;
    } else if (animating) this.writeDynamic();
    this.nearUpdate(f.x, f.z, realDt);
  }

  // ─────────────────────────────── instances ───────────────────────────────

  private n = 0;

  private put(kind: number, crack: number, seed: number, lit: number): number {
    const i = this.n;
    if (i >= this.cap) return -1;
    this.mesh.setMatrixAt(i, _m);
    const a = this.aSlab.array as Float32Array;
    a[i * 4] = kind;
    a[i * 4 + 1] = crack;
    a[i * 4 + 2] = seed;
    a[i * 4 + 3] = lit;
    this.n++;
    return i;
  }

  /**
   * _m = a box piece of panel r: along [a0, a1] (m from the panel centre), ABSOLUTE heights yb..yt, across c0..c1 (m
   * along the panel normal from the wall centre line), then the panel's lean / fall rotation about its base edge.
   */
  private pieceMatrix(r: PanelRec, a0: number, a1: number, yb: number, yt: number, c0: number, c1: number, theta: number): THREE.Matrix4 {
    const P = r.P;
    const am = (a0 + a1) / 2;
    const cm = (c0 + c1) / 2;
    _p.set(P.ax + P.dx * am + P.nx * cm - this.anchor.x, yb, P.az + P.dz * am + P.nz * cm - this.anchor.z);
    _q.setFromAxisAngle(UP, P.yaw);
    _s.set(Math.max(0.5, a1 - a0), Math.max(0.5, yt - yb), Math.max(0.5, c1 - c0));
    _m.compose(_p, _q, _s);
    if (theta !== 0) {
      // pivot: the base edge on the fall side
      const side = theta > 0 ? 1 : -1;
      _v.set(P.ax + P.nx * side * (WALL.thick / 2) - this.anchor.x, r.y0 + SINK * 0.6, P.az + P.nz * side * (WALL.thick / 2) - this.anchor.z);
      _axis.set(P.dx, 0, P.dz);
      _qa.setFromAxisAngle(_axis, theta);
      _mp.makeTranslation(_v.x, _v.y, _v.z);
      _mt.makeRotationFromQuaternion(_qa);
      _mp.multiply(_mt);
      _mt.makeTranslation(-_v.x, -_v.y, -_v.z);
      _mp.multiply(_mt);
      _m.premultiply(_mp);
    }
    return _m;
  }

  private theta(r: PanelRec): number {
    if (r.state === ST.falling) return r.side * this.fallAngle(r.fallT);
    if (r.state === ST.fallen) return r.side * (Math.PI / 2);
    return r.lean;
  }

  /** Fall angle (rad) at t s: a slow lean, then the slam (real slabs accelerate exponentially). */
  fallAngle(t: number): number {
    const T = MC.fallTime;
    const u = Math.min(1, Math.max(0, t / T));
    const a = 0.22;
    const e = (Math.exp(a * T * u) - 1) / (Math.exp(a * T) - 1);
    return (Math.PI / 2) * (0.25 * u + 0.75 * e);
  }

  private lit(r: PanelRec): number {
    return this.ctx.quality.level === 'low' ? 0 : 0.012 + 0.03 * hash2(1, r.P.k, r.P.p, 7);
  }

  /** Emit the pieces of one panel (individual LOD). */
  private emitPanel(r: PanelRec, near: boolean, detail: boolean): void {
    const P = r.P;
    const seedK = hash2(7, P.k * 3 + P.f, P.p, 7101);
    const th = this.theta(r);
    const dyn = r.state === ST.falling || r.lean !== r.leanTo;
    r.dynI.length = 0;
    r.dynPieces.length = 0;
    const top = r.yc + P.h;
    const T = WALL.thick / 2;
    if (r.state === ST.fallen) {
      // the stump left standing, the slab lying flat, rubble along the break
      const stumpH = 25 + 40 * seedK;
      this.pieceMatrix(r, -P.len / 2, P.len / 2, r.y0, r.yc + stumpH, -T, T, 0);
      this.put(KIND.panel, 1, seedK, 0);
      this.pieceMatrix(r, -P.len / 2, P.len / 2, r.yc + stumpH, top, -T, T, th);
      this.put(KIND.panel, 1, seedK, 0);
      if (near) {
        for (let i = 0; i < 6; i++) {
          const a = (hash2(3, P.k, P.p * 8 + i, 7102) - 0.5) * P.len;
          const c = r.side * (T + 20 + 160 * hash2(4, P.k, P.p * 8 + i, 7103));
          const s = 18 + 30 * hash2(5, P.k, P.p * 8 + i, 7104);
          _p.set(P.ax + P.dx * a + P.nx * c - this.anchor.x, r.yc - s * 0.3, P.az + P.dz * a + P.nz * c - this.anchor.z);
          _q.setFromEuler(_e.set(0.12 * (i - 2.5), P.yaw + i, 0.3));
          _s.set(s * 1.6, s, s);
          _m.compose(_p, _q, _s);
          this.put(KIND.rubble, 0, i, 0);
        }
      }
      return;
    }
    // holes: seeded gate + road gates (near only), the junction cut
    this.holes.length = 0;
    if (near) {
      if (Number.isFinite(P.gate)) this.holes.push(P.gate, WALL.gateW);
      for (let g = 0; g < r.roadGates.length; g++) this.holes.push(r.roadGates[g]);
    }
    solidIntervals(P.len, this.holes, P.cut0, P.cut1, this.ints);
    const stumpL = !this.neighbourUp(r, -1);
    const stumpR = !this.neighbourUp(r, 1);
    const lit = this.lit(r);
    for (let i = 0; i < this.ints.length; i += 2) {
      let a0 = this.ints[i];
      let a1 = this.ints[i + 1];
      // broken stump ends: 3 jagged steps over 150 m
      if (stumpL && a0 <= -P.len / 2 + 1) {
        for (let s = 0; s < 3; s++) {
          const h = (0.18 + 0.24 * s + 0.1 * hash2(8, P.k, P.p * 4 + s, 7105)) * P.h;
          this.pieceMatrix(r, a0 + s * 50, a0 + (s + 1) * 50, r.y0, r.yc + h, -T, T, th);
          const id = this.put(KIND.panel, 0.8, seedK + s, lit);
          if (dyn) r.dynI.push(id), r.dynPieces.push(a0 + s * 50, a0 + (s + 1) * 50, r.y0, r.yc + h, -T, T);
        }
        a0 += 150;
      }
      if (stumpR && a1 >= P.len / 2 - 1) {
        for (let s = 0; s < 3; s++) {
          const h = (0.18 + 0.24 * s + 0.1 * hash2(9, P.k, P.p * 4 + s, 7106)) * P.h;
          this.pieceMatrix(r, a1 - (s + 1) * 50, a1 - s * 50, r.y0, r.yc + h, -T, T, th);
          const id = this.put(KIND.panel, 0.8, seedK + s, lit);
          if (dyn) r.dynI.push(id), r.dynPieces.push(a1 - (s + 1) * 50, a1 - s * 50, r.y0, r.yc + h, -T, T);
        }
        a1 -= 150;
      }
      if (a1 - a0 < 1) continue;
      this.pieceMatrix(r, a0, a1, r.y0, top, -T, T, th);
      const id = this.put(KIND.panel, r.crack, seedK, lit);
      if (dyn) r.dynI.push(id), r.dynPieces.push(a0, a1, r.y0, top, -T, T);
    }
    // lintels over the gates
    if (near) {
      for (let i = 0; i < this.holes.length; i += 2) {
        const g = this.holes[i];
        const w = this.holes[i + 1];
        const gy = r.yc + WALL.gateH;
        this.pieceMatrix(r, g - w / 2, g + w / 2, gy, top, -T, T, th);
        const id = this.put(KIND.panel, r.crack, seedK + 0.5, lit);
        if (dyn) r.dynI.push(id), r.dynPieces.push(g - w / 2, g + w / 2, gy, top, -T, T);
        if (detail) {
          // hazard frames on both faces
          for (const sd of [-1, 1]) {
            this.pieceMatrix(r, g - w / 2 - 6, g - w / 2, r.yc - 2, gy + 6, sd > 0 ? T : -T - 1.5, sd > 0 ? T + 1.5 : -T, th);
            this.put(KIND.hazard, 0, 0, 0);
            this.pieceMatrix(r, g + w / 2, g + w / 2 + 6, r.yc - 2, gy + 6, sd > 0 ? T : -T - 1.5, sd > 0 ? T + 1.5 : -T, th);
            this.put(KIND.hazard, 0, 0, 0);
            this.pieceMatrix(r, g - w / 2, g + w / 2, gy, gy + 6, sd > 0 ? T : -T - 1.5, sd > 0 ? T + 1.5 : -T, th);
            this.put(KIND.hazard, 0, 0, 0);
          }
        }
      }
    }
    // buttress (both faces): a deep lower step and a slimmer upper one
    if (P.buttress && !Number.isFinite(P.cut0)) {
      const bw = WALL.buttressW / 2;
      const D = WALL.buttressDepth;
      this.pieceMatrix(r, -bw, bw, r.y0, r.yc + P.h * 0.42, -T - D, T + D, th);
      let id = this.put(KIND.buttress, r.crack, seedK + 2, 0);
      if (dyn) r.dynI.push(id), r.dynPieces.push(-bw, bw, r.y0, r.yc + P.h * 0.42, -T - D, T + D);
      this.pieceMatrix(r, -bw * 0.8, bw * 0.8, r.y0, r.yc + P.h * 0.9, -T - D * 0.45, T + D * 0.45, th);
      id = this.put(KIND.buttress, r.crack, seedK + 3, 0);
      if (dyn) r.dynI.push(id), r.dynPieces.push(-bw * 0.8, bw * 0.8, r.y0, r.yc + P.h * 0.9, -T - D * 0.45, T + D * 0.45);
    }
    if (!detail || dyn || r.state !== ST.standing) return;
    // crenellations along both top edges (not over stumps / cuts)
    const lo = -P.len / 2 + (stumpL ? 160 : 0);
    const hi = P.len / 2 - (stumpR ? 160 : 0);
    for (let a = lo + 9; a + 14 <= hi; a += 32) {
      if (Number.isFinite(P.cut0) && a + 14 > P.cut0 && a < P.cut1) continue;
      for (const sd of [-1, 1]) {
        this.pieceMatrix(r, a, a + 14, top - 2, top + 22, sd > 0 ? T - 18 : -T, sd > 0 ? T : -T + 18, th);
        this.put(KIND.panel, 0, seedK + a, 0);
      }
    }
    // antenna forest (3–6 masts) + a beacon cage
    const nA = 3 + Math.floor(hash2(6, P.k, P.p, 7107) * 4);
    for (let i = 0; i < nA; i++) {
      const a = lo + 20 + (hi - lo - 40) * hash2(10, P.k, P.p * 8 + i, 7108);
      if (Number.isFinite(P.cut0) && a > P.cut0 - 10 && a < P.cut1 + 10) continue;
      const c = (hash2(11, P.k, P.p * 8 + i, 7109) - 0.5) * (WALL.thick - 30);
      const h = 50 + 100 * hash2(12, P.k, P.p * 8 + i, 7110);
      const w = 2 + 2 * hash2(13, P.k, P.p * 8 + i, 7111);
      this.pieceMatrix(r, a - w, a + w, top, top + h, c - w, c + w, th);
      this.put(KIND.metal, 0, i + seedK, 0);
      if (i === 0) {
        this.pieceMatrix(r, a - 9, a + 9, top + h * 0.6, top + h * 0.6 + 3, c - 9, c + 9, th);
        this.put(KIND.metal, 0, i + seedK + 0.3, 0);
      }
    }
  }

  /** One merged slab for panels [p0, p0 + n) of a line (all standing, plain). */
  private emitGroup(rs: PanelRec[]): void {
    const a = rs[0].P;
    const b = rs[rs.length - 1].P;
    let y0 = Infinity;
    let top = 0;
    for (const r of rs) {
      y0 = Math.min(y0, r.y0);
      top += r.yc + r.P.h;
    }
    top /= rs.length;
    const ax = (a.ax + b.ax) / 2;
    const az = (a.az + b.az) / 2;
    const len = rs.length * WALL.panel;
    _p.set(ax - this.anchor.x, y0, az - this.anchor.z);
    _q.setFromAxisAngle(UP, a.yaw);
    _s.set(len, top - y0, WALL.thick);
    _m.compose(_p, _q, _s);
    this.put(KIND.panel, 0, hash2(7, a.k, a.p, 7112), this.lit(rs[0]));
    // the buttresses of the group (still read from afar: the wall's rhythm)
    for (const r of rs) {
      if (!r.P.buttress || Number.isFinite(r.P.cut0)) continue;
      const bw = WALL.buttressW / 2;
      this.pieceMatrix(r, -bw, bw, r.y0, r.yc + r.P.h * 0.42, -WALL.thick / 2 - WALL.buttressDepth, WALL.thick / 2 + WALL.buttressDepth, 0);
      this.put(KIND.buttress, 0, 0.3, 0);
    }
  }

  private emitTower(t: TowerRec): void {
    const H = WALL.towerH;
    const S = WALL.towerHalf * 2;
    _q.setFromAxisAngle(UP, t.yaw);
    const box = (dx: number, dz: number, y0: number, y1: number, w: number, kind: number, seed: number) => {
      const c = Math.cos(t.yaw);
      const s = Math.sin(t.yaw);
      // local (dx, dz) rotated by yaw (rotation about +Y: x' = x c + z s, z' = −x s + z c)
      _p.set(t.ax + dx * c + dz * s - this.anchor.x, y0, t.az - dx * s + dz * c - this.anchor.z);
      _s.set(w, y1 - y0, w);
      _m.compose(_p, _q, _s);
      this.put(kind, 0, seed, 0.06);
    };
    box(0, 0, t.y0, t.y0 + SINK + H * 0.82, S, KIND.tower, 0.11);
    box(0, 0, t.y0 + SINK + H * 0.82, t.y0 + SINK + H * 0.9, S * 0.78, KIND.tower, 0.12);
    for (let i = 0; i < 4; i++) {
      const sx = i & 1 ? 1 : -1;
      const sz = i & 2 ? 1 : -1;
      box(sx * (S / 2 - 40), sz * (S / 2 - 40), t.y0 + SINK + H * 0.6, t.y0 + SINK + H * 0.97, 80, KIND.tower, 0.2 + i);
    }
    box(0, 0, t.y0 + SINK + H * 0.9, t.y0 + SINK + H * 1.12, 26, KIND.metal, 0.7);
  }

  /** Rebuild every instance (scan finished, a state changed). */
  private rebuild(fx: number, fz: number): void {
    this.dirty = false;
    this.stats.rebuilds++;
    const o = this.ctx.origin.offset;
    // re-anchor at the focus (ABSOLUTE): keeps the float32 translations small
    this.anchor.x = Math.round(fx / 128) * 128;
    this.anchor.z = Math.round(fz / 128) * 128;
    this.mesh.position.set(this.anchor.x - o.x, 0, this.anchor.z - o.z);
    this.mesh.updateMatrixWorld();
    this.fx = fx;
    this.fz = fz;
    this.n = 0;
    const stamp = ++this.frame;
    const L1 = MC.lod1;
    const L2 = MC.lod2;
    const det = MC.detail;
    const grp: PanelRec[] = [];
    let falling = 0;
    let fallen = 0;
    const plain = (x: PanelRec) => x.exists && x.state === ST.standing && x.lean === 0 && x.crack < 0.05 && !Number.isFinite(x.P.cut0) && Number.isFinite(x.y0);
    for (const r of this.visible) {
      if (r.stamp === stamp) continue;
      const d = len2(r.P.ax - fx, r.P.az - fz);
      if (r.state === ST.falling) falling++;
      if (r.state === ST.fallen) fallen++;
      if (d > L1 && plain(r)) {
        const G = d > L2 ? 8 : 4;
        const head = r.P.p - (((r.P.p % G) + G) % G);
        grp.length = 0;
        let ok = true;
        for (let p = head; p < head + G; p++) {
          const m = this.recs.get(panelKey(r.P.f, r.P.k, p));
          if (!m || !m.checked || !plain(m) || m.stamp === stamp) {
            ok = false;
            break;
          }
          if (!this.neighbourUp(m, -1) || !this.neighbourUp(m, 1)) {
            ok = false;
            break;
          }
          grp.push(m);
        }
        if (ok) {
          for (const m of grp) m.stamp = stamp;
          this.emitGroup(grp);
          continue;
        }
      }
      r.stamp = stamp;
      this.emitPanel(r, d < L1, d < det);
    }
    for (const t of this.visibleTowers) this.emitTower(t);
    this.mesh.count = this.n;
    this.mesh.instanceMatrix.clearUpdateRanges();
    this.mesh.instanceMatrix.needsUpdate = true;
    this.aSlab.clearUpdateRanges();
    this.aSlab.needsUpdate = true;
    this.stats.instances = this.n;
    this.stats.falling = falling;
    this.stats.fallen = fallen;
    this.onRebuilt?.();
  }

  /** Falling / leaning panels: rewrite their pieces' matrices only. */
  private writeDynamic(): void {
    let lo = Infinity;
    let hi = -1;
    for (const r of this.visible) {
      if (!r.dynI.length) continue;
      const th = this.theta(r);
      for (let j = 0; j < r.dynI.length; j++) {
        const i = r.dynI[j];
        if (i < 0) continue;
        const q = r.dynPieces;
        this.pieceMatrix(r, q[j * 6], q[j * 6 + 1], q[j * 6 + 2], q[j * 6 + 3], q[j * 6 + 4], q[j * 6 + 5], th);
        this.mesh.setMatrixAt(i, _m);
        if (i < lo) lo = i;
        if (i > hi) hi = i;
      }
    }
    if (hi >= 0) {
      setUpdateRange(this.mesh.instanceMatrix, (hi - lo + 1) * 16, lo * 16);
      this.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  // ─────────────────────────────── falls ───────────────────────────────

  /** Start a fall (side ±1 along the panel normal). False when it can't (not standing, too many falling). */
  fall(r: PanelRec, side: number): boolean {
    if (r.state !== ST.standing) return false;
    let falling = 0;
    for (const x of this.visible) if (x.state === ST.falling) falling++;
    if (falling >= MC.maxFalling) return false;
    this.ground(r);
    r.state = ST.falling;
    r.side = side >= 0 ? 1 : -1;
    r.fallT = 0;
    r.boomed = false;
    r.hp = 0;
    r.crack = 1;
    this.broken.set(r.key, { state: ST.falling, side: r.side });
    // the neighbours crack and lean toward the breach side
    for (const dp of [-1, 1]) {
      const nb = this.rec(r.P.f, r.P.k, r.P.p + dp);
      if (!this.check(nb) || nb.state !== ST.standing) continue;
      nb.crack = Math.max(nb.crack, 0.7);
      nb.hp = Math.min(nb.hp, MC.hp * 0.55);
      nb.leanTo = r.side * ((MC.leanDeg * Math.PI) / 180) * (0.7 + 0.6 * hash2(2, nb.P.k, nb.P.p, 7113));
    }
    if (!this.visible.includes(r)) this.visible.push(r);
    this.dirty = true;
    this.rebuildT = 0;
    this.onFall?.(r);
    return true;
  }

  private stepFall(r: PanelRec, dt: number): void {
    r.fallT += dt;
    // the kinematic body follows (pushes what it meets)
    if (r.body && this.ctx.physics.world.bodies.contains(r.body.handle)) {
      const th = this.theta(r);
      const P = r.P;
      const o = this.ctx.origin.offset;
      _v.set(P.ax + P.nx * r.side * (WALL.thick / 2) - o.x, r.y0 + SINK * 0.6, P.az + P.nz * r.side * (WALL.thick / 2) - o.z);
      _axis.set(P.dx, 0, P.dz);
      _qa.setFromAxisAngle(_axis, th);
      _q.setFromAxisAngle(UP, P.yaw);
      _qa.multiply(_q);
      r.body.setNextKinematicTranslation(_v);
      r.body.setNextKinematicRotation(_qa);
    }
    if (r.fallT >= MC.fallTime) {
      r.state = ST.fallen;
      this.broken.set(r.key, { state: ST.fallen, side: r.side });
      this.dirty = true;
      this.rebuildT = 0;
      this.onLand?.(r);
    }
  }

  /** Every broken panel stands again (world restore). */
  restore(): void {
    this.broken.clear();
    for (const r of this.recs.values()) {
      if (r.state === ST.standing && r.crack === 0 && r.lean === 0) continue;
      r.state = ST.standing;
      r.hp = MC.hp;
      r.crack = 0;
      r.lean = r.leanTo = 0;
      r.fallT = 0;
      this.dropNear(r);
    }
    this.dirty = true;
    this.rebuildT = 0;
  }

  // ─────────────────────────────── near: colliders, D01, road gates ───────────────────────────────

  private nearUpdate(fx: number, fz: number, realDt: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    // road gates: a few panels per frame
    for (let n = 0; n < 2 && this.roadQ.length; n++) this.cutRoadGates(this.roadQ.shift()!);
    this.colScanT -= realDt;
    let anyMoving = false;
    for (const r of this.visible) if (r.state === ST.falling) anyMoving = true;
    if (this.colScanT > 0 && !anyMoving) return;
    this.colScanT = 0.3;
    const D = MC.colliderDist;
    const hv = (ctx.highways as unknown as { graphVersion?: number } | undefined)?.graphVersion ?? 0;
    let budget = 8;
    let count = 0;
    for (const r of this.visible) {
      const d = len2(r.P.ax - fx, r.P.az - fz);
      const want = d < D + 200 && count < MC.maxColliders;
      if (!want) {
        if (r.cols.length || r.handle || r.body) this.dropNear(r);
        continue;
      }
      if (r.state === ST.standing && r.roadV !== hv && this.clock - r.roadT > 8 && !this.roadQ.includes(r)) this.roadQ.push(r);
      const gatesN = r.roadGates.length;
      if (r.colsState !== r.state || r.colsGates !== gatesN || (r.state === ST.standing && r.colsLean !== r.leanTo)) {
        if (budget <= 0) {
          count += r.cols.length;
          continue;
        }
        budget--;
        this.buildCols(r, o.x, o.z);
      }
      count += r.cols.length + (r.body ? 1 : 0);
      if (r.state === ST.standing && !r.handle) this.makeHandle(r);
      else if (r.state !== ST.standing && r.handle) this.dropHandle(r);
    }
    this.nearCols = count;
    this.stats.colliders = count;
    let h = 0;
    for (const r of this.visible) if (r.handle) h++;
    this.stats.handles = h;
  }

  private box(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, q: THREE.Quaternion, parent?: RAPIER.RigidBody): RAPIER.Collider {
    const desc = R.ColliderDesc.cuboid(Math.max(0.5, hx), Math.max(0.5, hy), Math.max(0.5, hz)).setTranslation(cx, cy, cz).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
    const col = this.ctx.physics.world.createCollider(desc, parent);
    this.ctx.physics.tag(col, { kind: 'building', material: 'concrete' });
    return col;
  }

  /** (Re)build the colliders of a near panel for its state (LOCAL = ABSOLUTE − offset). */
  private buildCols(r: PanelRec, ox: number, oz: number): void {
    this.dropCols(r);
    const P = r.P;
    this.ground(r);
    const top = r.yc + P.h;
    const T = WALL.thick / 2;
    r.colsState = r.state;
    r.colsGates = r.roadGates.length;
    r.colsLean = r.leanTo;
    if (r.state === ST.falling) {
      // one kinematic slab body pivoting at the base edge (the stump stays as a fixed box)
      const pv = _v.set(P.ax + P.nx * r.side * T - ox, r.y0 + SINK * 0.6, P.az + P.nz * r.side * T - oz);
      _axis.set(P.dx, 0, P.dz);
      _qa.setFromAxisAngle(_axis, this.theta(r));
      _q.setFromAxisAngle(UP, P.yaw);
      _qa.multiply(_q);
      const bd = R.RigidBodyDesc.kinematicPositionBased().setTranslation(pv.x, pv.y, pv.z).setRotation({ x: _qa.x, y: _qa.y, z: _qa.z, w: _qa.w });
      const body = this.ctx.physics.world.createRigidBody(bd);
      // body frame: the panel's own (x along, z across) with the origin on the pivot
      const hy = (top - (r.y0 + SINK * 0.6)) / 2;
      _q.identity();
      this.box(0, hy, -r.side * T, P.len / 2, hy, T, _q, body);
      r.body = body;
      return;
    }
    _q.setFromAxisAngle(UP, P.yaw);
    const local = (a: number, y: number, c: number, out: THREE.Vector3) => out.set(P.ax + P.dx * a + P.nx * c - ox, y, P.az + P.dz * a + P.nz * c - oz);
    if (r.state === ST.fallen) {
      // stump + the slab lying flat (a 120 m ridge h long)
      const stumpH = 25 + 40 * hash2(7, P.k * 3 + P.f, P.p, 7101);
      local(0, (r.y0 + r.yc + stumpH) / 2, 0, _v);
      r.cols.push(this.box(_v.x, _v.y, _v.z, P.len / 2, (r.yc + stumpH - r.y0) / 2, T, _q));
      const L = top - r.yc;
      local(0, r.y0 + SINK * 0.6 + T, r.side * (T + L / 2), _v);
      r.cols.push(this.box(_v.x, _v.y, _v.z, P.len / 2, T, L / 2, _q));
      return;
    }
    // standing: the solid intervals (gates cut), lintels, buttresses; a leaning panel tilts its boxes
    this.holes.length = 0;
    if (Number.isFinite(P.gate)) this.holes.push(P.gate, WALL.gateW);
    for (let g = 0; g < r.roadGates.length; g++) this.holes.push(r.roadGates[g]);
    solidIntervals(P.len, this.holes, P.cut0, P.cut1, this.ints);
    const lean = r.leanTo;
    if (lean !== 0) {
      _axis.set(P.dx, 0, P.dz);
      _qa.setFromAxisAngle(_axis, lean);
      _q.premultiply(_qa);
    }
    const tilt = (a: number, y: number, c: number) => {
      local(a, y, c, _v);
      if (lean !== 0) {
        const side = lean > 0 ? 1 : -1;
        local(0, r.y0 + SINK * 0.6, side * T, _v2);
        _v.sub(_v2).applyQuaternion(_qa).add(_v2);
      }
      return _v;
    };
    for (let i = 0; i < this.ints.length; i += 2) {
      const a0 = this.ints[i];
      const a1 = this.ints[i + 1];
      tilt((a0 + a1) / 2, (r.y0 + top) / 2, 0);
      r.cols.push(this.box(_v.x, _v.y, _v.z, (a1 - a0) / 2, (top - r.y0) / 2, T, _q));
    }
    for (let i = 0; i < this.holes.length; i += 2) {
      const gy = r.yc + WALL.gateH;
      tilt(this.holes[i], (gy + top) / 2, 0);
      r.cols.push(this.box(_v.x, _v.y, _v.z, this.holes[i + 1] / 2, (top - gy) / 2, T, _q));
    }
    if (P.buttress && !Number.isFinite(P.cut0)) {
      const D = WALL.buttressDepth;
      tilt(0, (r.y0 + r.yc + P.h * 0.42) / 2, 0);
      r.cols.push(this.box(_v.x, _v.y, _v.z, WALL.buttressW / 2, (r.yc + P.h * 0.42 - r.y0) / 2, T + D, _q));
    }
  }

  private dropCols(r: PanelRec): void {
    for (const c of r.cols) this.ctx.physics.removeCollider(c);
    r.cols.length = 0;
    if (r.body) {
      this.ctx.physics.removeBody(r.body);
      r.body = null;
    }
    r.colsState = -1;
    r.colsGates = -1;
  }

  private dropHandle(r: PanelRec): void {
    if (!r.handle) return;
    try {
      r.handle.unregister();
    } catch {
      /* D01 gone */
    }
    r.handle = null;
  }

  private dropNear(r: PanelRec): void {
    this.dropCols(r);
    this.dropHandle(r);
  }

  private dropAllNear(): void {
    for (const r of this.recs.values()) if (r.cols.length || r.handle || r.body) this.dropNear(r);
  }

  private makeHandle(r: PanelRec): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const P = r.P;
    const o = this.ctx.origin.offset;
    const top = r.yc + P.h;
    const hy = (top - r.y0) / 2;
    try {
      r.handle = dmg.register({
        kind: 'structure',
        material: 'concrete',
        center: new THREE.Vector3(P.ax - o.x, r.y0 + hy, P.az - o.z),
        half: new THREE.Vector3(P.len / 2, hy, WALL.thick / 2 + (P.buttress ? WALL.buttressDepth : 0)),
        yaw: P.yaw,
        hp: Infinity,
        height: top - r.y0,
        noTarget: true,
        owner: this,
        onHit: (_h, hit) => this.onHit(r, hit),
      });
    } catch {
      r.handle = null;
    }
  }

  /** A D01 hit on a panel: drain its HP (base × baseMul), share with the neighbours, fall at 0. */
  private onHit(r: PanelRec, hit: DamageHit): void {
    if (r.state !== ST.standing) return;
    let amt = hit.amount;
    if (!(amt > 0)) return;
    const base = hit.point.y < r.yc + r.P.h * 0.15;
    if (base) amt *= MC.baseMul;
    this.hurt(r, amt, hit.point.x + this.ctx.origin.offset.x, hit.point.z + this.ctx.origin.offset.z, hit.dir);
    const share = amt * MC.neighbourShare;
    for (const dp of [-1, 1]) {
      const nb = this.recs.get(panelKey(r.P.f, r.P.k, r.P.p + dp));
      if (nb && nb.exists && nb.state === ST.standing) this.hurt(nb, share, hit.point.x + this.ctx.origin.offset.x, hit.point.z + this.ctx.origin.offset.z, hit.dir);
    }
  }

  /** Damage `amt` at an ABSOLUTE point: crack, fall at 0 HP (away from the point; `dir` breaks ties). */
  hurt(r: PanelRec, amt: number, ax: number, az: number, dir?: THREE.Vector3): void {
    if (r.state !== ST.standing) return;
    r.hp -= amt;
    const c = Math.min(1, Math.max(r.crack, 1 - r.hp / MC.hp));
    if (c - r.crack > 0.05) {
      r.crack = c;
      this.dirty = true;
    }
    if (r.hp > 0 || this.toFall.some((q) => q.r === r)) return;
    const P = r.P;
    let s = (P.ax - ax) * P.nx + (P.az - az) * P.nz;
    if (Math.abs(s) < 5 && dir) s = dir.x * P.nx + dir.z * P.nz;
    this.toFall.push({ r, side: s >= 0 ? 1 : -1 });
  }

  /** Highways crossing a near panel's base line get a road gate (sampled every roadGateStep m). */
  private cutRoadGates(r: PanelRec): void {
    const hw = this.ctx.highways;
    const hv = (hw as unknown as { graphVersion?: number } | undefined)?.graphVersion ?? 0;
    r.roadV = hv;
    r.roadT = this.clock;
    if (!hw || r.state !== ST.standing) return;
    const P = r.P;
    const o = this.ctx.origin.offset;
    const step = MC.roadGateStep;
    const prev = r.roadGates.join(',');
    r.roadGates.length = 0;
    let run0 = NaN;
    for (let a = -P.len / 2 + 10; a <= P.len / 2 - 10 + 1e-6; a += step) {
      let on = false;
      for (const c of [-WALL.thick / 2, 0, WALL.thick / 2]) {
        try {
          if (hw.isOnHighway(P.ax + P.dx * a + P.nx * c - o.x, P.az + P.dz * a + P.nz * c - o.z)) on = true;
        } catch {
          /* highways off */
        }
        if (on) break;
      }
      if (on && !Number.isFinite(run0)) run0 = a;
      if ((!on || a + step > P.len / 2 - 10) && Number.isFinite(run0)) {
        const a1 = on ? a : a - step;
        const w = Math.max(WALL.gateW, a1 - run0 + 24);
        const c = (run0 + a1) / 2;
        if (!(Number.isFinite(P.gate) && Math.abs(P.gate - c) < (w + WALL.gateW) / 2)) r.roadGates.push(c, w);
        run0 = NaN;
      }
    }
    if (r.roadGates.join(',') !== prev) {
      this.dirty = true;
      this.stats.roadGates += r.roadGates.length / 2;
    }
  }

  /** Something hit the wall from an ABSOLUTE point: the nearest standing panel within r m (for commands / blasts). */
  panelNearPoint(ax: number, az: number, r: number): PanelRec | null {
    let best: PanelRec | null = null;
    let bd = r;
    for (const x of this.visible) {
      if (x.state !== ST.standing) continue;
      const d = len2(x.P.ax - ax, x.P.az - az);
      if (d < bd) {
        bd = d;
        best = x;
      }
    }
    return best;
  }

  dispose(): void {
    this.scanGen++;
    this.ctx.tasks.cancel('mega');
    this.dropAllNear();
    this.hitList.length = 0;
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.removeFromParent();
  }

  /** Debug: angle in degrees. */
  static deg(r: number): number {
    return Math.round((r * 360) / TAU);
  }
}
