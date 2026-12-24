/**
 * W06 Slice B · terrain overlays at runtime: natural stone arches over the red desert's canyons (sites.ts, PURE
 * placement; builders/arch.ts geometry). The ≤ 4 nearest arches within the draw range are one merged mesh each
 * (shared terrain rock material, strata vertex colours); within `colliderDist` of the focus an arch gets a fixed
 * trimesh collider and a D01 destructible (30,000 HP). When the keystone goes, the span collapses in 3 rigid chunks
 * (convex hulls, dynamic) that slam into the canyon floor (crush damage, dust walls, shock ring, slow-mo nearby); the
 * legs stay standing. Broken arches stay broken until Restore destruction.
 * Positions: sites ABSOLUTE; meshes / bodies are top-level / Rapier (core shifts them on originShift).
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { CONFIG } from '../../config';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../../features/damage/types';
import { ARCH_CELL, GAUNTLET_CELL, archAtCell, archCached, gauntletAtCell, gauntletCached, type ArchSite } from './sites';
import { buildArch, type ArchGeometry } from './builders/arch';
import { hash2 } from '../gen/noise';
import { Rockfall } from './Rockfall';
import { Caves } from './Caves';
import { Ledges } from './Ledges';

const ROCK = 0xb5532f;
const DRAW_MAX = 4;
/** B05: gauntlet arches drawn on top of the DRAW_MAX ordinary ones (within GAUNTLET_DRAW m of the camera). */
const GAUNTLET_MAX = 5;
const GAUNTLET_DRAW = 7000;
/** B05-b: far silhouettes (W04 far band: haze + horizon squash) of every known arch beyond the drawn ones. */
const FAR_R = 24000;
/** rise / span of the silhouette buckets (one far model each, scale = span). */
const FAR_ASPECT = [0.5, 0.66, 0.82];
const FAR_MAX = 60;
interface FarEntry {
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  scale: number;
}

interface Piece {
  mesh: THREE.Mesh;
  body: RAPIER.RigidBody;
  size: number;
  minVy: number;
  landed: boolean;
  t: number;
}

interface ArchRT {
  site: ArchSite;
  name: string;
  geo: ArchGeometry | null;
  mesh: THREE.Mesh | null;
  legs: THREE.Mesh | null;
  body: RAPIER.RigidBody | null;
  col: RAPIER.Collider | null;
  colBroken: boolean;
  handle: DestructibleHandle | null;
  pieces: Piece[];
  hitT: number;
  used: number;
}

export interface ArchInfo {
  id: string;
  name: string;
  /** ABSOLUTE centre on the canyon floor. */
  ax: number;
  az: number;
  floorY: number;
  span: number;
  rise: number;
  depth: number;
  /** Heading (deg, 0 = north) ALONG the canyon (fly this way to pass under it). */
  heading: number;
  broken: boolean;
}

const PRE = ['Red', 'Sun', 'Wind', 'Ember', 'Rust', 'Echo', 'Dust', 'Hawk', 'Ochre', 'Lantern', 'Saddle', 'Coyote', 'Thunder', 'Ghost'];
const POST = ['Gate', 'Arch', 'Bridge', 'Window', 'Span', 'Eye', 'Door', 'Bow'];

/** A seeded name per arch ("Hawk Window"). */
export function archName(a: ArchSite): string {
  const h1 = hash2(a.seed, a.key % 100003, 7, 6201);
  const h2 = hash2(a.seed, a.key % 100003, 9, 6202);
  return `${PRE[Math.floor(h1 * PRE.length) % PRE.length]} ${POST[Math.floor(h2 * POST.length) % POST.length]}`;
}

/** Heading (deg, 0 = north = −Z, 90 = east) along the canyon at an arch. */
export function archHeading(a: ArchSite): number {
  // along = (−uz, ux)
  const d = (Math.atan2(-a.uz, -a.ux) * 180) / Math.PI;
  return (d + 360) % 360;
}

const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _e = new THREE.Euler();
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _t = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };

export class Overlays {
  private rts = new Map<string, ArchRT>();
  private broken = new Set<string>();
  private near: ArchSite[] = [];
  private pending: number[] = [];
  /** B05: gauntlet cells still to compute (same packing as `pending`, 9 km cells). */
  private pendingG: number[] = [];
  /** B05-b: far silhouettes: arch / gauntlet cells still to compute beyond the draw range, the far model handles. */
  private pendingFar: number[] = [];
  private pendingGFar: number[] = [];
  private farH: (import('../giants/Giants').FarModelHandle | null)[] | null = null;
  private farLists: FarEntry[][] = FAR_ASPECT.map(() => []);
  private farKey = '';
  private farDirty = true;
  private frame = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private offs: (() => void)[] = [];
  private hidden = false;
  private slowT = 0;
  readonly stats = { cells: 0, near: 0, drawn: 0, colliders: 0, collapsed: 0, pending: 0, gauntlet: 0, far: 0 };
  /** Boulder fields on every steep slope (blasts / crashes / quakes within 80 m let them go). */
  readonly rockfall: Rockfall;
  /** Cave mouths cut into the canyon walls: their rock roofs (the slot itself is in the heightfield). */
  readonly caves: Caves;
  /** Rock overhangs jutting over the canyon rims (breakable). */
  readonly ledges: Ledges;

  constructor(
    private ctx: GameContext,
    private rockMat: THREE.Material,
  ) {
    this.rockfall = new Rockfall(ctx, rockMat);
    this.caves = new Caves(ctx, rockMat);
    this.ledges = new Ledges(ctx, rockMat, this.rockfall);
  }

  init(): void {
    this.rockfall.init();
    this.ledges.init();
    // the plain (non-instanced) variant of the rock program: arches appear mid-game
    warmMaterials(this.ctx, [{ material: this.rockMat }]);
    const restore = this.ctx.damage?.onRestore?.((o) => {
      if (o?.near) return; // T1 hook (HEALTH-245): partial restores leave the arches alone
      this.restoreAll();
    });
    if (restore) this.offs.push(restore);
  }

  // ─────────────────────────────── queries ───────────────────────────────

  /** Arch info by site. */
  info(a: ArchSite): ArchInfo {
    return { id: a.id, name: archName(a), ax: a.ax, az: a.az, floorY: a.floorY, span: a.span, rise: a.rise, depth: a.depth, heading: archHeading(a), broken: this.broken.has(a.id) };
  }

  /** Arches near an ABSOLUTE point, computing missing cells now (commands; ≤ ~30 ms for a 25 km radius cold). */
  archesNear(ax: number, az: number, r: number, max = 8): ArchInfo[] {
    const out: { a: ArchSite; d: number }[] = [];
    const i0 = Math.floor((ax - r) / ARCH_CELL);
    const i1 = Math.floor((ax + r) / ARCH_CELL);
    const j0 = Math.floor((az - r) / ARCH_CELL);
    const j1 = Math.floor((az + r) / ARCH_CELL);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const a = archAtCell(i, j);
        if (!a) continue;
        const d = Math.sqrt((a.ax - ax) ** 2 + (a.az - az) ** 2);
        if (d <= r) out.push({ a, d });
      }
    }
    // B05: gauntlet arches (computed within 12 km, cached ones beyond)
    const gr = r;
    for (let j = Math.floor((az - gr) / GAUNTLET_CELL); j <= Math.floor((az + gr) / GAUNTLET_CELL); j++) {
      for (let i = Math.floor((ax - gr) / GAUNTLET_CELL); i <= Math.floor((ax + gr) / GAUNTLET_CELL); i++) {
        const cxm = (i + 0.5) * GAUNTLET_CELL - ax;
        const czm = (j + 0.5) * GAUNTLET_CELL - az;
        const g = cxm * cxm + czm * czm < 12000 * 12000 ? gauntletAtCell(i, j) : gauntletCached(i, j);
        if (!g) continue;
        for (const a of g.arches) {
          const d = Math.sqrt((a.ax - ax) ** 2 + (a.az - az) ** 2);
          if (d <= r) out.push({ a, d });
        }
      }
    }
    out.sort((p, q) => p.d - q.d);
    return out.slice(0, max).map((o) => this.info(o.a));
  }

  /** Bring down an arch now (D01 kill when registered, else the collapse alone). */
  collapse(id: string): boolean {
    const rt = this.rts.get(id);
    if (!rt || this.broken.has(id)) return false;
    if (rt.handle && !rt.handle.dead) {
      rt.handle.kill();
      return true;
    }
    this.doCollapse(rt, null);
    return true;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  /** T5 hook (FR-0010, `wait loaded`): ms per frame for the missing cells instead of the usual slices (0 = usual). */
  rushMs = 0;
  /** Cells still to search and near arches still to build. */
  get loading(): number {
    if (this.hidden) return 0;
    let n = this.pending.length + this.pendingG.length + this.pendingFar.length + this.pendingGFar.length + this.caves.loading + this.ledges.loading;
    for (const a of this.near) if (!this.rts.get(a.id)?.geo) n++;
    return n;
  }

  private lastF = { x: NaN, z: NaN, y: 0 };

  update(dt: number, camAx: number, camAz: number, focusAx: number, focusAz: number, focusY = 0): void {
    this.frame++;
    // focus speed (ABSOLUTE positions: origin shifts don't jump; teleports do, flyBy ignores > 1.5 km/s)
    const L = this.lastF;
    if (dt > 0 && L.x === L.x) {
      const dx = focusAx - L.x;
      const dz = focusAz - L.z;
      const dy = focusY - L.y;
      const sp = Math.sqrt(dx * dx + dy * dy + dz * dz) / dt;
      const off = this.ctx.origin.offset;
      if (!this.hidden) this.rockfall.flyBy(focusAx - off.x, focusY, focusAz - off.z, sp, dt);
    }
    L.x = focusAx;
    L.z = focusAz;
    L.y = focusY;
    if (this.slowT > 0) {
      this.slowT -= this.ctx.engine.realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('terrain.arch', null);
    }
    this.updatePieces(dt);
    this.rockfall.update(dt);
    if (this.hidden) return;
    const C = CONFIG.terrain.relief;
    const moved = !(Math.abs(camAx - this.lastX) < 250 && Math.abs(camAz - this.lastZ) < 250);
    if (moved || this.frame % 30 === 0) {
      this.lastX = camAx;
      this.lastZ = camAz;
      this.collect(camAx, camAz, C.archDrawDist);
      this.collectFar(camAx, camAz);
    }
    // missing cells: a few per frame (each ≤ ~0.3 ms)
    if (this.pending.length) {
      const t0 = performance.now();
      while (this.pending.length && performance.now() - t0 < Math.max(1.2, this.rushMs)) {
        const k = this.pending.pop()!;
        archAtCell(Math.floor(k / 65536) - 32768, (k % 65536) - 32768);
      }
      if (!this.pending.length) this.lastX = NaN; // re-collect with the new cells
    } else if (this.pendingG.length) {
      // B05 gauntlets: one cell per frame (≈ 2–6 ms cold), after the ordinary arches
      const k = this.pendingG.pop()!;
      gauntletAtCell(Math.floor(k / 65536) - 32768, (k % 65536) - 32768);
      if (!this.pendingG.length) this.lastX = NaN;
    } else if (this.pendingFar.length) {
      // B05-b: far silhouettes: ordinary cells beyond the draw range (≤ 0.5 ms per frame)
      const t0 = performance.now();
      while (this.pendingFar.length && performance.now() - t0 < Math.max(0.5, this.rushMs)) {
        const k = this.pendingFar.pop()!;
        if (archAtCell(Math.floor(k / 65536) - 32768, (k % 65536) - 32768)) this.farDirty = true;
      }
      if (!this.pendingFar.length && this.farDirty) this.lastX = NaN;
    } else if (this.pendingGFar.length && (this.rushMs > 0 || this.frame % 3 === 0)) {
      const k = this.pendingGFar.pop()!;
      if (gauntletAtCell(Math.floor(k / 65536) - 32768, (k % 65536) - 32768)) this.farDirty = true;
      if (!this.pendingGFar.length && this.farDirty) this.lastX = NaN;
    }
    this.stats.pending = this.pending.length;
    this.sync(focusAx, focusAz, C.archColliderDist);
    this.caves.update(camAx, camAz, focusAx, focusAz);
    this.ledges.update(dt, camAx, camAz, focusAx, focusAz);
  }

  private collect(cx: number, cz: number, r: number): void {
    const near = this.near;
    near.length = 0;
    this.pending.length = 0;
    const i0 = Math.floor((cx - r) / ARCH_CELL);
    const i1 = Math.floor((cx + r) / ARCH_CELL);
    const j0 = Math.floor((cz - r) / ARCH_CELL);
    const j1 = Math.floor((cz + r) / ARCH_CELL);
    let cells = 0;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        cells++;
        const c = archCached(i, j);
        if (c === undefined) {
          this.pending.push((i + 32768) * 65536 + (j + 32768));
          continue;
        }
        if (!c) continue;
        const dx = c.ax - cx;
        const dz = c.az - cz;
        if (dx * dx + dz * dz <= r * r) near.push(c);
      }
    }
    // nearest cells first
    this.pending.sort((a, b) => {
      const ax = (Math.floor(a / 65536) - 32768 + 0.5) * ARCH_CELL - cx;
      const az = ((a % 65536) - 32768 + 0.5) * ARCH_CELL - cz;
      const bx = (Math.floor(b / 65536) - 32768 + 0.5) * ARCH_CELL - cx;
      const bz = ((b % 65536) - 32768 + 0.5) * ARCH_CELL - cz;
      return bx * bx + bz * bz - (ax * ax + az * az); // popped from the end
    });
    near.sort((a, b) => (a.ax - cx) ** 2 + (a.az - cz) ** 2 - ((b.ax - cx) ** 2 + (b.az - cz) ** 2));
    if (near.length > DRAW_MAX) near.length = DRAW_MAX;
    // B05: the nearest gauntlet's arches (on top of the ordinary ones)
    this.pendingG.length = 0;
    const gr = Math.min(r, GAUNTLET_DRAW);
    let gBest: ArchSite[] | null = null;
    let gD = Infinity;
    for (let j = Math.floor((cz - gr) / GAUNTLET_CELL); j <= Math.floor((cz + gr) / GAUNTLET_CELL); j++) {
      for (let i = Math.floor((cx - gr) / GAUNTLET_CELL); i <= Math.floor((cx + gr) / GAUNTLET_CELL); i++) {
        const g = gauntletCached(i, j);
        if (g === undefined) {
          this.pendingG.push((i + 32768) * 65536 + (j + 32768));
          continue;
        }
        if (!g) continue;
        for (const a of g.arches) {
          const d = (a.ax - cx) ** 2 + (a.az - cz) ** 2;
          if (d < gD && d <= gr * gr) {
            gD = d;
            gBest = g.arches;
          }
        }
      }
    }
    if (gBest) for (let k = 0; k < gBest.length && k < GAUNTLET_MAX; k++) near.push(gBest[k]);
    this.stats.gauntlet = gBest ? gBest.length : 0;
    this.stats.cells = cells;
    this.stats.near = near.length;
  }

  /**
   * B05-b: far silhouettes. Every known arch within FAR_R that is not drawn for real (the near list) and not broken
   * becomes an instance of a low-poly arch in the W04 far band (hazed, squashed onto the horizon like the giants), so a
   * gauntlet's chain of arches stands on the skyline long before the real ones build. Missing cells are queued
   * (pendingFar / pendingGFar, computed after the near work). Rebuilt with the near list (every 30 frames / 250 m).
   */
  private collectFar(cx: number, cz: number): void {
    this.pendingFar.length = 0;
    this.pendingGFar.length = 0;
    const g = this.ctx.terrain?.giants;
    if (!g || !CONFIG.terrain.relief.archFar) {
      this.setFar(false);
      return;
    }
    const lists = this.farLists;
    for (const l of lists) l.length = 0;
    let n = 0;
    const r = FAR_R * (this.ctx.quality.level === 'low' ? 0.6 : 1);
    const r2 = r * r;
    const push = (a: ArchSite) => {
      if (n >= FAR_MAX || this.broken.has(a.id) || this.near.includes(a)) return;
      const d2 = (a.ax - cx) ** 2 + (a.az - cz) ** 2;
      if (d2 > r2) return;
      const asp = a.rise / a.span;
      let b = 0;
      for (let k = 1; k < FAR_ASPECT.length; k++) if (Math.abs(FAR_ASPECT[k] - asp) < Math.abs(FAR_ASPECT[b] - asp)) b = k;
      lists[b].push({ ax: a.ax, ay: a.floorY + (a.hA + a.hB - 2 * a.floorY) * 0.25, az: a.az, yaw: Math.atan2(-a.uz, a.ux), scale: a.span });
      n++;
    };
    const i0 = Math.floor((cx - r) / ARCH_CELL), i1 = Math.floor((cx + r) / ARCH_CELL);
    const j0 = Math.floor((cz - r) / ARCH_CELL), j1 = Math.floor((cz + r) / ARCH_CELL);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const mx = (i + 0.5) * ARCH_CELL - cx, mz = (j + 0.5) * ARCH_CELL - cz;
        if (mx * mx + mz * mz > (r + ARCH_CELL) ** 2) continue;
        const c = archCached(i, j);
        if (c === undefined) this.pendingFar.push((i + 32768) * 65536 + (j + 32768));
        else if (c) push(c);
      }
    }
    for (let j = Math.floor((cz - r) / GAUNTLET_CELL); j <= Math.floor((cz + r) / GAUNTLET_CELL); j++) {
      for (let i = Math.floor((cx - r) / GAUNTLET_CELL); i <= Math.floor((cx + r) / GAUNTLET_CELL); i++) {
        const c = gauntletCached(i, j);
        if (c === undefined) this.pendingGFar.push((i + 32768) * 65536 + (j + 32768));
        else if (c) for (const a of c.arches) push(a);
      }
    }
    // nearest cells first (popped from the end)
    const far = (k: number, cell: number) => {
      const x = (Math.floor(k / 65536) - 32768 + 0.5) * cell - cx;
      const z = ((k % 65536) - 32768 + 0.5) * cell - cz;
      return x * x + z * z;
    };
    if (this.pendingFar.length > 1) this.pendingFar.sort((a, b) => far(b, ARCH_CELL) - far(a, ARCH_CELL));
    if (this.pendingGFar.length > 1) this.pendingGFar.sort((a, b) => far(b, GAUNTLET_CELL) - far(a, GAUNTLET_CELL));
    this.stats.far = n;
    // only hand the lists over when they changed (the handle rewrites its instances)
    let key = '';
    for (const l of lists) {
      key += `${l.length}|`;
      for (const e of l) key += `${Math.round(e.ax)},${Math.round(e.az)};`;
    }
    if (key === this.farKey && !this.farDirty) return;
    this.farKey = key;
    this.farDirty = false;
    this.setFar(true);
  }

  private setFar(on: boolean): void {
    if (!on) {
      if (this.farH && this.farKey !== '') for (const h of this.farH) h?.set([]);
      this.farKey = '';
      this.stats.far = 0;
      return;
    }
    const g = this.ctx.terrain?.giants;
    if (!g) return;
    if (!this.farH) {
      this.farH = FAR_ASPECT.map((asp, k) => {
        try {
          const geo = farArchGeometry(asp);
          const h = g.registerFarModel(`terrain.archFar${k}`, geo);
          geo.dispose();
          return h;
        } catch (err) {
          console.warn('[overlays] far arch model failed', err);
          return null;
        }
      });
    }
    for (let k = 0; k < this.farH.length; k++) this.farH[k]?.set(this.farLists[k]);
  }

  private rtOf(a: ArchSite): ArchRT {
    let rt = this.rts.get(a.id);
    if (!rt) {
      rt = { site: a, name: archName(a), geo: null, mesh: null, legs: null, body: null, col: null, colBroken: false, handle: null, pieces: [], hitT: -1, used: this.frame };
      this.rts.set(a.id, rt);
    }
    return rt;
  }

  /** Build / show the near arches, colliders + D01 near the focus, drop the far ones. */
  private sync(fx: number, fz: number, colDist: number): void {
    let built = false;
    let drawn = 0;
    let cols = 0;
    const off = this.ctx.origin.offset;
    for (const a of this.near) {
      const rt = this.rtOf(a);
      rt.used = this.frame;
      if (!rt.geo) {
        if (built) continue; // one build per frame (~1–2 ms)
        built = true;
        rt.geo = buildArch(a, this.ctx.quality.level === 'low' ? 0.6 : 1);
      }
      const br = this.broken.has(a.id);
      if (!br && !rt.mesh) {
        rt.mesh = this.meshOf(rt.geo.merged, a);
      }
      if (br && rt.mesh) {
        rt.mesh.removeFromParent();
        rt.mesh = null;
      }
      if (br && !rt.legs) {
        const lg = mergeGeometries([rt.geo.pieces[0], rt.geo.pieces[4]], false);
        if (lg) rt.legs = this.meshOf(lg, a);
      }
      if (rt.mesh || rt.legs) drawn++;
      // keep the mesh where the site is (origin shifts move it anyway; this also covers a rebuilt RT)
      const m = rt.mesh ?? rt.legs;
      if (m) m.position.set(a.ax - off.x, a.floorY, a.az - off.z);
      const d = Math.sqrt((a.ax - fx) ** 2 + (a.az - fz) ** 2) - a.span * 0.5;
      const want = d < colDist;
      if (rt.col && (!want || rt.colBroken !== br)) this.dropCollider(rt);
      if (want && !rt.col) this.makeCollider(rt, br);
      if (want && !rt.handle && !br) this.register(rt);
      if (!want && rt.handle) {
        rt.handle.unregister();
        rt.handle = null;
      }
      if (rt.col) cols++;
    }
    // forget arches out of the near list (meshes, colliders; falling pieces finish first)
    for (const [id, rt] of this.rts) {
      if (rt.used === this.frame) continue;
      let falling = false;
      for (const p of rt.pieces) if (!p.landed) falling = true;
      if (falling) continue; // let a collapse finish first
      this.dropRT(rt);
      this.rts.delete(id);
    }
    this.stats.drawn = drawn;
    this.stats.colliders = cols;
    this.stats.collapsed = this.broken.size;
  }

  private meshOf(g: THREE.BufferGeometry, a: ArchSite): THREE.Mesh {
    const m = new THREE.Mesh(g, this.rockMat);
    m.name = 'terrain.arch';
    m.userData.owner = 'terrain.overlays';
    const off = this.ctx.origin.offset;
    m.position.set(a.ax - off.x, a.floorY, a.az - off.z);
    m.rotation.y = Math.atan2(-a.uz, a.ux);
    m.castShadow = this.ctx.quality.level === 'high';
    m.receiveShadow = true;
    this.ctx.engine.scene.add(m);
    return m;
  }

  private makeCollider(rt: ArchRT, broken: boolean): void {
    const a = rt.site;
    const geo = rt.geo;
    if (!geo) return;
    const off = this.ctx.origin.offset;
    let verts = geo.colVerts;
    let idx = geo.colIndex;
    if (broken) {
      // the two standing legs
      const g0 = geo.pieces[0];
      const g4 = geo.pieces[4];
      const p0 = g0.getAttribute('position').array as Float32Array;
      const p4 = g4.getAttribute('position').array as Float32Array;
      const i0 = g0.getIndex()!.array;
      const i4 = g4.getIndex()!.array;
      verts = new Float32Array(p0.length + p4.length);
      verts.set(p0, 0);
      verts.set(p4, p0.length);
      idx = new Uint32Array(i0.length + i4.length);
      idx.set(i0, 0);
      const base = p0.length / 3;
      for (let k = 0; k < i4.length; k++) idx[i0.length + k] = i4[k] + base;
    }
    _e.set(0, Math.atan2(-a.uz, a.ux), 0);
    _q.setFromEuler(_e);
    const body = this.ctx.physics.world.createRigidBody(
      R.RigidBodyDesc.fixed()
        .setTranslation(a.ax - off.x, a.floorY, a.az - off.z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }),
    );
    const desc = R.ColliderDesc.trimesh(verts, idx, R.TriMeshFlags.FIX_INTERNAL_EDGES).setCollisionGroups(groups(G.WORLD)).setFriction(0.85);
    const col = this.ctx.physics.world.createCollider(desc, body);
    this.ctx.physics.tag(col, { kind: 'building', material: 'rock' });
    rt.body = body;
    rt.col = col;
    rt.colBroken = broken;
    if (rt.handle && !broken) rt.handle.bindCollider(col.handle);
  }

  private dropCollider(rt: ArchRT): void {
    if (rt.body) this.ctx.physics.removeBody(rt.body);
    rt.body = null;
    rt.col = null;
  }

  private register(rt: ArchRT): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const a = rt.site;
    const off = this.ctx.origin.offset;
    rt.handle = dmg.register({
      kind: 'structure',
      material: 'stone',
      center: _p.set(a.ax - off.x, a.floorY + a.rise + a.thick * 0.5, a.az - off.z),
      half: new THREE.Vector3(a.span * 0.32, a.thick * 0.9, a.width * 0.6),
      yaw: Math.atan2(-a.uz, a.ux),
      hp: CONFIG.terrain.relief.archHp,
      height: a.rise + a.thick,
      resist: { bullet: 0.15, fire: 0.05 },
      colliders: rt.col ? [rt.col.handle] : undefined,
      noTarget: false,
      onHit: (_hd, hit) => this.onHit(rt, hit),
      onDestroyed: (_hd, hit) => this.doCollapse(rt, hit),
      onRestore: () => {
        if (!this.broken.has(a.id)) return;
        this.restoreOne(rt);
      },
    });
  }

  private onHit(rt: ArchRT, hit: DamageHit): void {
    const now = performance.now();
    if (now - rt.hitT < 120) return;
    rt.hitT = now;
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const k = Math.min(1, hit.amount / 2500);
    dmg.debris.burst(hit.point, { count: 4 + Math.round(10 * k), size: 1 + 3 * k, look: 'stone', color: ROCK, speed: 8 + 12 * k });
    this.ctx.fx.dust(hit.point, 0.8 + 2.5 * k, ROCK);
    // cracks: a sprinkle of falling stones from the underside
    if (rt.handle && rt.handle.hp < CONFIG.terrain.relief.archHp * 0.5) {
      const a = rt.site;
      const off = this.ctx.origin.offset;
      _v.set(a.ax - off.x, a.floorY + a.rise, a.az - off.z);
      dmg.debris.burst(_v, { count: 3, size: 2.5, look: 'stone', color: ROCK, speed: 2 });
    }
  }

  /** The keystone goes: legs stay, the span falls in 3 rigid chunks. */
  private doCollapse(rt: ArchRT, hit: DamageHit | null): void {
    const a = rt.site;
    if (this.broken.has(a.id)) return;
    this.broken.add(a.id);
    const geo = rt.geo ?? (rt.geo = buildArch(a));
    // defer the heavy part out of D01's callback (unregister / colliders must not run inside it)
    queueMicrotask(() => this.spawnPieces(rt, geo, hit));
  }

  private spawnPieces(rt: ArchRT, geo: ArchGeometry, hit: DamageHit | null): void {
    const a = rt.site;
    const off = this.ctx.origin.offset;
    const world = this.ctx.physics.world;
    rt.handle?.unregister();
    rt.handle = null;
    if (rt.mesh) {
      rt.mesh.removeFromParent();
      rt.mesh = null;
    }
    if (rt.col) this.dropCollider(rt);
    const yaw = Math.atan2(-a.uz, a.ux);
    _e.set(0, yaw, 0);
    _q.setFromEuler(_e);
    // push direction from the blow (sideways along the canyon), else seeded
    let side = hash2(a.seed, 1, 2, 6211) < 0.5 ? -1 : 1;
    if (hit) {
      const along = (hit.point.x + off.x - a.ax) * -a.uz + (hit.point.z + off.z - a.az) * a.ux;
      side = along > 0 ? -1 : 1;
    }
    for (let k = 1; k <= 3; k++) {
      const g = geo.pieces[k].clone();
      g.computeBoundingBox();
      const bb = g.boundingBox!;
      const c = bb.getCenter(new THREE.Vector3());
      g.translate(-c.x, -c.y, -c.z);
      const mesh = new THREE.Mesh(g, this.rockMat);
      mesh.name = 'terrain.archPiece';
      mesh.userData.owner = 'terrain.overlays';
      mesh.castShadow = this.ctx.quality.level !== 'low';
      mesh.receiveShadow = true;
      // world pose of the piece centre
      _v.copy(c).applyQuaternion(_q);
      const px = a.ax - off.x + _v.x;
      const py = a.floorY + _v.y;
      const pz = a.az - off.z + _v.z;
      mesh.position.set(px, py, pz);
      mesh.quaternion.copy(_q);
      this.ctx.engine.scene.add(mesh);
      const body = world.createRigidBody(
        R.RigidBodyDesc.dynamic()
          .setTranslation(px, py, pz)
          .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setCcdEnabled(true)
          .setAngularDamping(0.15)
          .setLinearDamping(0.02),
      );
      const pts = g.getAttribute('position').array as Float32Array;
      const hull = R.ColliderDesc.convexHull(pts) ?? R.ColliderDesc.cuboid(Math.max(1, (bb.max.x - bb.min.x) / 2), Math.max(1, (bb.max.y - bb.min.y) / 2), Math.max(1, (bb.max.z - bb.min.z) / 2));
      hull.setDensity(2.2).setFriction(0.9).setRestitution(0.05).setCollisionGroups(groups(G.DEBRIS));
      const col = world.createCollider(hull, body);
      this.ctx.physics.tag(col, { kind: 'debris', material: 'rock' });
      // the span pieces hinge off their legs (spin toward the middle), the keystone drops with a twist
      const tilt = k === 1 ? -1 : k === 3 ? 1 : 0;
      _v.set(0, 0, tilt * 0.22 + (hash2(a.seed, k, 3, 6212) - 0.5) * 0.1).applyQuaternion(_q);
      body.setAngvel({ x: _v.x, y: _v.y + (k === 2 ? 0.08 * side : 0), z: _v.z }, true);
      _v.set(0, -2, side * 3 * (k === 2 ? 1.6 : 1)).applyQuaternion(_q);
      body.setLinvel({ x: _v.x, y: _v.y, z: _v.z }, true);
      this.ctx.physicsBudget?.track(body, { owner: 'terrain.overlays', priority: 6, mesh });
      const size = Math.max(bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z);
      rt.pieces.push({ mesh, body, size, minVy: 0, landed: false, t: 0 });
    }
    // the legs + their collider
    const lg = mergeGeometries([geo.pieces[0], geo.pieces[4]], false);
    if (lg) rt.legs = this.meshOf(lg, a);
    this.makeCollider(rt, true);
    // the moment: a crack, dust from the break, slow-mo if you're close
    const fx = this.ctx.fx;
    _p.set(a.ax - off.x, a.floorY + a.rise + a.thick * 0.5, a.az - off.z);
    fx.explosionEx?.({ position: _p, radius: Math.min(60, 12 + a.thick * 0.6), kind: 'impact', nearSurface: null, light: false });
    fx.dust(_p, 4, ROCK);
    this.ctx.damage?.debris.burst(_p, { count: 18, size: 3.5, look: 'stone', color: ROCK, speed: 10 });
    const cam = this.ctx.engine.camera.position;
    const dc = cam.distanceTo(_p);
    if (dc < 2500) {
      this.ctx.cameraRig.shake(Math.min(1, 1.1 * (1 - dc / 2500)), 1.6);
      this.ctx.game.holdTimeScale('terrain.arch', 0.4);
      this.slowT = 1.6;
    }
    this.ctx.events.emit('toast', { text: `🪨 ${rt.name} collapses · ${Math.round(a.span)} m span` });
  }

  private updatePieces(dt: number): void {
    if (!this.rts.size) return;
    const dmg = this.ctx.damage;
    for (const rt of this.rts.values()) {
      if (!rt.pieces.length) continue;
      for (const p of rt.pieces) {
        const b = p.body;
        if (!this.ctx.physics.world.bodies.contains(b.handle)) continue;
        const t = b.translation(_t);
        const r = b.rotation(_r);
        p.mesh.position.set(t.x, t.y, t.z);
        p.mesh.quaternion.set(r.x, r.y, r.z, r.w);
        if (p.landed) continue;
        p.t += dt;
        const vy = b.linvel(_lv).y;
        if (vy < p.minVy) p.minVy = vy;
        if (p.minVy < -14 && vy > p.minVy * 0.35) {
          // it hit the floor: crush, dust wall, shock ring
          p.landed = true;
          _p.set(t.x, t.y - p.size * 0.2, t.z);
          dmg?.apply({ position: _p, radius: Math.max(20, p.size * 0.7), impulse: 30, kind: 'crush', source: 'terrain.arch', legacyEvent: true });
          this.ctx.fx.dust(_p, 5, ROCK);
          this.ctx.fx.explosionEx?.({ position: _p, radius: Math.min(80, 15 + p.size * 0.3), kind: 'impact', nearSurface: 'ground', light: false });
          dmg?.debris.burst(_p, { count: 14, size: 3, look: 'stone', color: ROCK, speed: 14 });
          this.ctx.features?.shockwave?.spawn({ position: _p, tier: 'medium', reach: Math.min(900, 120 + p.size * 2.5), strength: 1, source: 'terrain.arch', damage: false });
          dmg?.rubble.addPile({ center: _p, halfX: p.size * 0.45, halfZ: p.size * 0.3, height: Math.max(3, p.size * 0.08), look: 'stone', color: ROCK, smoke: 0.7 });
          const cam = this.ctx.engine.camera.position;
          const dc = cam.distanceTo(_p);
          if (dc < 3000) this.ctx.cameraRig.shake(Math.min(1, 1.2 * (1 - dc / 3000)), 1.4);
        }
      }
    }
  }

  private restoreOne(rt: ArchRT): void {
    this.broken.delete(rt.site.id);
    for (const p of rt.pieces) {
      this.ctx.physicsBudget?.untrack(p.body);
      this.ctx.physics.removeBody(p.body);
      p.mesh.removeFromParent();
      p.mesh.geometry.dispose();
    }
    rt.pieces.length = 0;
    if (rt.legs) {
      rt.legs.removeFromParent();
      rt.legs.geometry.dispose();
      rt.legs = null;
    }
    if (rt.col) this.dropCollider(rt);
  }

  private restoreAll(): void {
    for (const rt of this.rts.values()) if (this.broken.has(rt.site.id)) this.restoreOne(rt);
    this.broken.clear();
  }

  private dropRT(rt: ArchRT): void {
    rt.handle?.unregister();
    rt.handle = null;
    if (rt.col) this.dropCollider(rt);
    if (rt.mesh) rt.mesh.removeFromParent();
    if (rt.legs) {
      rt.legs.removeFromParent();
      rt.legs.geometry.dispose();
    }
    rt.mesh = rt.legs = null;
    for (const p of rt.pieces) {
      this.ctx.physicsBudget?.untrack(p.body);
      this.ctx.physics.removeBody(p.body);
      p.mesh.removeFromParent();
      p.mesh.geometry.dispose();
    }
    rt.pieces.length = 0;
    if (rt.geo) {
      for (const g of rt.geo.pieces) g.dispose();
      rt.geo.merged.dispose();
      rt.geo = null;
    }
  }

  /** G07 flat worlds (Terrain.setSuspended). */
  setHidden(on: boolean): void {
    if (on === this.hidden) return;
    this.hidden = on;
    this.rockfall.setHidden(on);
    this.caves.setHidden(on);
    this.ledges.setHidden(on);
    if (on) this.setFar(false);
    if (on) {
      for (const rt of this.rts.values()) this.dropRT(rt);
      this.rts.clear();
      this.near.length = 0;
    }
    this.lastX = NaN;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.rockfall.dispose();
    this.caves.dispose();
    this.ledges.dispose();
    for (const rt of this.rts.values()) this.dropRT(rt);
    this.rts.clear();
    if (this.farH) for (const h of this.farH) h?.dispose();
    this.farH = null;
    if (this.slowT > 0) this.ctx.game.holdTimeScale('terrain.arch', null);
  }
}

/**
 * B05-b: a low-poly arch of span 1 (the far silhouette: a few hundred triangles, rock tints paler toward the crown)
 * with rise / span `aspect`; the legs dive below 0 into the canyon walls.
 */
function farArchGeometry(aspect: number): THREE.BufferGeometry {
  const site: ArchSite = { id: 'far', key: 0, ax: 0, az: 0, ux: 1, uz: 0, span: 1, rise: aspect, thick: 0.1, width: 0.12, floorY: 0, hA: 0.06, hB: 0.06, depth: 2, seed: 1234 };
  const ag = buildArch(site, 0.3);
  for (const p of ag.pieces) p.dispose();
  const g = ag.merged;
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const col = new Float32Array(pos.count * 3);
  const lo = new THREE.Color(ROCK);
  const hi = new THREE.Color(0xd98a5a);
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const t = Math.max(0, Math.min(1, pos.getY(i) / (aspect + 0.1)));
    c.copy(lo).lerp(hi, t * 0.6);
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}
