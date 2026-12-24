import type RAPIER from '@dimforge/rapier3d-compat';
import type * as THREE from 'three';
import type { EventBus } from './EventBus';
import type { GameEvents } from './events';
import type { Origin } from './Origin';
import type { Physics } from './Physics';
import type { Tasks } from './Tasks';
import { takeSeeded } from './take';

/**
 * Z05 · Collider streaming = `ctx.colliders` (also `physics.streamer`). Owner: core (T1).
 *
 * Static colliders of big worlds (city buildings, megastructures, graveyard rubble) exist only near the player:
 *  - `addStatic(owner, aabb, build)`: aabb in ABSOLUTE coordinates; `build()` creates the colliders (in LOCAL
 *    coordinates at the time it is called: `x - ctx.origin.offset.x`, or body-local on a parent body that the origin
 *    shift moves) and returns them; tagging (`physics.tag`) stays the owner's job inside build().
 *    Built right away when within reach of the focus (or before the first focus: boot), else when the focus comes
 *    within `near` (450 m, + a 3 s look-ahead along the focus velocity: planes / hero at speed), removed beyond `far`
 *    (650 m). Creation runs through `ctx.tasks` (≤ 1.5 ms per frame); a focus jump (teleport) builds what is under
 *    the new focus at once (no fall-through).
 *  - A collider its owner disabled (`setEnabled(false)`, e.g. D02's collapsed buildings) is disabled again when it is
 *    rebuilt. Handles change on every rebuild: look a streamed collider up again (contains / tags), never keep one
 *    across frames without `world.colliders.contains(c.handle)`.
 *  - `addStaticLocal` = the same with a LOCAL aabb (converted with the current origin offset).
 * Entries sit in a 64 m grid keyed in ABSOLUTE coordinates (origin shifts need no rebuild).
 */

export interface StaticAabb {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

export interface ColliderStreamStats {
  entries: number;
  live: number;
  colliders: number;
  created: number;
  removed: number;
  pending: number;
}

const CELL = 64;
const NEAR = 450;
const FAR = 650;
const LOOK_S = 3;
const BUILD_MS = 1.5;
const JUMP = 200; // m of focus movement in one frame = a teleport: build under it now

const key = (cx: number, cz: number): number => (cx + 0x8000) * 0x10000 + (cz + 0x8000);

export class ColliderStreamer {
  readonly stats: ColliderStreamStats = { entries: 0, live: 0, colliders: 0, created: 0, removed: 0, pending: 0 };
  private minX: number[] = [];
  private minY: number[] = [];
  private minZ: number[] = [];
  private maxX: number[] = [];
  private maxZ: number[] = [];
  private builds: ((() => RAPIER.Collider[]) | null)[] = [];
  private cols: (RAPIER.Collider[] | null)[] = [];
  private off: (boolean[] | null)[] = []; // disabled colliders at the last removal (by index)
  private owners: string[] = [];
  private stamp: number[] = [];
  private queued: boolean[] = [];
  private lpos: number[] = []; // position in liveList (-1 = not live)
  private free: number[] = [];
  private readonly grid = new Map<number, number[]>();
  private readonly liveList: number[] = [];
  private readonly queue: number[] = [];
  private qHead = 0;
  private scanN = 0;
  private hasFocus = false;
  private ax = 0; // ABSOLUTE focus
  private az = 0;
  private vx = 0;
  private vz = 0;
  private lastScanX = 1e12;
  private lastScanZ = 1e12;
  private scanT = 0;
  private jobOn = false;
  private extra: ReadonlyArray<{ x: number; z: number }> | null = null;

  constructor(
    private physics: Physics,
    private origin: Origin,
    private tasks: Tasks,
    events: EventBus<GameEvents>,
  ) {
    physics.streamer = this;
    this.push(); // id 0 = none
    // a blast far from the player (a missile from a plane) may knock down a building whose collider is streamed out:
    // build what is in its radius first (this handler runs before the features'), so D02 finds and disables it
    events.on('explosion', ({ position, radius }) => {
      if (!this.stats.entries) return;
      const o = this.origin.offset;
      this.buildAround(position.x + o.x, position.z + o.z, Math.min(2500, radius * 1.2 + 30));
    });
  }

  /** Register static colliders by ABSOLUTE aabb; returns the entry id (> 0). */
  addStatic(owner: string, aabb: StaticAabb, build: () => RAPIER.Collider[]): number {
    const id = this.free.length ? this.free.pop()! : this.builds.length;
    if (id >= this.builds.length) this.push();
    this.minX[id] = aabb.minX;
    this.minY[id] = aabb.minY;
    this.minZ[id] = aabb.minZ;
    this.maxX[id] = aabb.maxX;
    this.maxZ[id] = aabb.maxZ;
    this.builds[id] = build;
    this.cols[id] = null;
    this.off[id] = null;
    this.owners[id] = owner;
    this.stamp[id] = 0;
    this.queued[id] = false;
    this.cellsOf(id, true);
    this.stats.entries++;
    // within reach now (or before the first focus: boot) → built at once, like a plain createCollider
    if (!this.hasFocus || this.dist2(id, this.ax, this.az) < NEAR * NEAR) this.buildNow(id);
    return id;
  }

  /** The same with a LOCAL aabb (converted with the current origin offset). */
  addStaticLocal(owner: string, aabb: StaticAabb, build: () => RAPIER.Collider[]): number {
    const o = this.origin.offset;
    return this.addStatic(owner, { minX: aabb.minX + o.x, minY: aabb.minY, minZ: aabb.minZ + o.z, maxX: aabb.maxX + o.x, maxY: aabb.maxY, maxZ: aabb.maxZ + o.z }, build);
  }

  /** Forget an entry (its live colliders are removed). */
  remove(id: number): void {
    if (!(id > 0) || id >= this.builds.length || !this.builds[id]) return;
    this.unbuild(id, false);
    this.cellsOf(id, false);
    this.builds[id] = null;
    this.off[id] = null;
    this.stats.entries--;
    this.free.push(id);
  }

  /** Colliders of an entry right now (null = streamed out / unknown). */
  collidersOf(id: number): readonly RAPIER.Collider[] | null {
    return id > 0 && id < this.cols.length ? this.cols[id] : null;
  }

  /** Extra ABSOLUTE points that keep colliders alive (a camera far from the player, an autopilot target), or null. */
  setFocusExtra(points: ReadonlyArray<{ x: number; z: number }> | null): void {
    this.extra = points && points.length ? points : null;
    this.lastScanX = 1e12; // rescan
  }

  /** Game.update, every frame: what the player controls (LOCAL). */
  update(focus: THREE.Vector3, realDt: number): void {
    const o = this.origin.offset;
    const ax = focus.x + o.x, az = focus.z + o.z;
    if (this.hasFocus && realDt > 0) {
      const dx = ax - this.ax, dz = az - this.az;
      if (dx * dx + dz * dz > JUMP * JUMP) {
        // teleport: what is under the new focus exists before the first physics step there
        this.ax = ax;
        this.az = az;
        this.vx = this.vz = 0;
        this.buildAround(ax, az, 150);
        this.lastScanX = 1e12;
      } else {
        const k = Math.min(1, realDt * 3);
        this.vx += (dx / realDt - this.vx) * k;
        this.vz += (dz / realDt - this.vz) * k;
      }
    }
    this.ax = ax;
    this.az = az;
    this.hasFocus = true;
    this.scanT -= realDt;
    const mx = ax - this.lastScanX, mz = az - this.lastScanZ;
    if (this.stats.entries > 0 && (this.scanT <= 0 || mx * mx + mz * mz > 30 * 30)) this.scan();
  }

  // ─────────────────────────────── internals ───────────────────────────────
  private push(): void {
    this.minX.push(0);
    this.minY.push(0);
    this.minZ.push(0);
    this.maxX.push(0);
    this.maxZ.push(0);
    this.builds.push(null);
    this.cols.push(null);
    this.off.push(null);
    this.owners.push('');
    this.stamp.push(0);
    this.queued.push(false);
    this.lpos.push(-1);
  }

  private cellsOf(id: number, add: boolean): void {
    const c0 = Math.floor(this.minX[id] / CELL), c1 = Math.floor(this.maxX[id] / CELL);
    const r0 = Math.floor(this.minZ[id] / CELL), r1 = Math.floor(this.maxZ[id] / CELL);
    for (let cx = c0; cx <= c1; cx++) {
      for (let cz = r0; cz <= r1; cz++) {
        const k = key(cx, cz);
        let list = this.grid.get(k);
        if (add) {
          if (!list) this.grid.set(k, (list = []));
          list.push(id);
        } else if (list) {
          const i = list.indexOf(id);
          if (i >= 0) {
            list[i] = list[list.length - 1];
            list.pop();
          }
          if (!list.length) this.grid.delete(k);
        }
      }
    }
  }

  /** Squared horizontal distance from an ABSOLUTE point to the entry's aabb. */
  private dist2(id: number, x: number, z: number): number {
    const dx = x < this.minX[id] ? this.minX[id] - x : x > this.maxX[id] ? x - this.maxX[id] : 0;
    const dz = z < this.minZ[id] ? this.minZ[id] - z : z > this.maxZ[id] ? z - this.maxZ[id] : 0;
    return dx * dx + dz * dz;
  }

  /** Nearest distance² to the focus, its look-ahead and the extra points. */
  private focusDist2(id: number, lx: number, lz: number): number {
    let d = this.dist2(id, this.ax, this.az);
    const l = this.dist2(id, lx, lz);
    if (l < d) d = l;
    const ex = this.extra;
    if (ex) {
      for (let i = 0; i < ex.length; i++) {
        const e = this.dist2(id, ex[i].x, ex[i].z);
        if (e < d) d = e;
      }
    }
    return d;
  }

  private scan(): void {
    this.scanT = 0.25;
    this.lastScanX = this.ax;
    this.lastScanZ = this.az;
    const sn = ++this.scanN;
    const lx = this.ax + this.vx * LOOK_S, lz = this.az + this.vz * LOOK_S;
    const near2 = NEAR * NEAR, far2 = FAR * FAR;
    // 1 · live entries out of reach go
    const live = this.liveList;
    for (let k = live.length - 1; k >= 0; k--) {
      const id = live[k];
      if (this.focusDist2(id, lx, lz) > far2) this.unbuild(id, true);
    }
    // 2 · entries within reach get built (cells around the focus, its look-ahead and the extra points)
    this.scanCells(this.ax, this.az, lx, lz, sn, near2);
    const lookD2 = (lx - this.ax) ** 2 + (lz - this.az) ** 2;
    if (lookD2 > CELL * CELL) this.scanCells(lx, lz, lx, lz, sn, near2);
    const ex = this.extra;
    if (ex) for (let i = 0; i < ex.length; i++) this.scanCells(ex[i].x, ex[i].z, lx, lz, sn, near2);
    this.stats.pending = this.queue.length - this.qHead;
    if (this.stats.pending > 0 && !this.jobOn) {
      this.jobOn = true;
      this.tasks.enqueue('colliders', this.job, 2);
    }
  }

  private scanCells(x: number, z: number, lx: number, lz: number, sn: number, near2: number): void {
    const c0 = Math.floor((x - NEAR) / CELL), c1 = Math.floor((x + NEAR) / CELL);
    const r0 = Math.floor((z - NEAR) / CELL), r1 = Math.floor((z + NEAR) / CELL);
    for (let cx = c0; cx <= c1; cx++) {
      for (let cz = r0; cz <= r1; cz++) {
        const list = this.grid.get(key(cx, cz));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const id = list[i];
          if (this.stamp[id] === sn) continue;
          this.stamp[id] = sn;
          if (this.cols[id] || this.queued[id]) continue;
          if (this.focusDist2(id, lx, lz) < near2) {
            this.queued[id] = true;
            this.queue.push(id);
          }
        }
      }
    }
  }

  /** ctx.tasks job: build queued entries for ≤ 1.5 ms per call; false = more next frame. */
  private readonly job = (): boolean => {
    const t0 = performance.now();
    const q = this.queue;
    while (this.qHead < q.length) {
      const id = q[this.qHead++];
      this.queued[id] = false;
      if (this.builds[id] && !this.cols[id]) this.buildNow(id);
      if (performance.now() - t0 > BUILD_MS && !takeSeeded()) break; // T6 hook (FR-0027)
    }
    if (this.qHead >= q.length) {
      q.length = 0;
      this.qHead = 0;
      this.stats.pending = 0;
      this.jobOn = false;
      return true;
    }
    this.stats.pending = q.length - this.qHead;
    return false;
  };

  private buildAround(x: number, z: number, r: number): void {
    const c0 = Math.floor((x - r) / CELL), c1 = Math.floor((x + r) / CELL);
    const r0 = Math.floor((z - r) / CELL), r1 = Math.floor((z + r) / CELL);
    const r2 = r * r;
    for (let cx = c0; cx <= c1; cx++) {
      for (let cz = r0; cz <= r1; cz++) {
        const list = this.grid.get(key(cx, cz));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const id = list[i];
          if (!this.cols[id] && this.builds[id] && this.dist2(id, x, z) < r2) this.buildNow(id);
        }
      }
    }
  }

  private buildNow(id: number): void {
    const b = this.builds[id];
    if (!b || this.cols[id]) return;
    let cs: RAPIER.Collider[];
    try {
      cs = b() ?? [];
    } catch (err) {
      console.warn(`[colliders] build of ${this.owners[id]} #${id} threw`, err);
      cs = [];
    }
    const off = this.off[id];
    if (off) {
      for (let i = 0; i < cs.length && i < off.length; i++) if (off[i]) cs[i].setEnabled(false);
      this.off[id] = null;
    }
    this.cols[id] = cs;
    this.lpos[id] = this.liveList.length;
    this.liveList.push(id);
    this.stats.live++;
    this.stats.colliders += cs.length;
    this.stats.created++;
  }

  private unbuild(id: number, keepOff: boolean): void {
    const cs = this.cols[id];
    if (!cs) return;
    const world = this.physics.world;
    let off: boolean[] | null = null;
    for (let i = 0; i < cs.length; i++) {
      const c = cs[i];
      if (!world.colliders.contains(c.handle)) continue; // its owner removed it (D02 replaced a building…)
      if (keepOff && !c.isEnabled()) (off ??= [])[i] = true;
      this.physics.removeCollider(c);
    }
    this.off[id] = off;
    this.cols[id] = null;
    const k = this.lpos[id];
    if (k >= 0 && this.liveList[k] === id) {
      const last = this.liveList[this.liveList.length - 1];
      this.liveList[k] = last;
      this.lpos[last] = k;
      this.liveList.pop();
    }
    this.lpos[id] = -1;
    this.stats.live--;
    this.stats.colliders -= cs.length;
    this.stats.removed++;
  }
}
