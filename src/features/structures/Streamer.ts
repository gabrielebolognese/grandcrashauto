import type * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { TaskHandle } from '../../core/Tasks';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { cellSiteCached, cellSiteJob, guaranteedStructureSites, latticeGeneration, structureType } from './lattice';
import type { StructureSite, StructureType } from './types';
import { len2 } from '../../core/math';
import { arrivalHold } from './lazyPlaces';
import { warmRegionJob } from './warmRegion';
import { installAirportPrefetch, warmWaitTick } from './warmAirports';

/** Cells (centre distance, m) the scan settles even during an arrival; farther cold ones wait (arrivalHold). */
const ARRIVAL_NEAR = 8000;
/** Sites (m from the focus) that build even during an arrival; farther ones wait for the hold (ASK-T1-mxr2b6m4). */
const BUILD_NEAR = 3000;

/**
 * S01 · Structure streamer (main thread, postVehicle slot). Every 0.5 s it rescans the lattice around the focus and
 * keeps one instance per site within its type's view distance; instances beyond 1.3 × that distance are disposed
 * (their wreck state goes with them: the next visit finds them whole). G07 flat worlds hide everything.
 *
 * Z02 (hitch-free): ALL the heavy work runs in ONE `ctx.tasks` job (owner 'structures', 2 ms per frame, 6 ms while
 * the teleport / reset fade covers the screen), never in update():
 *  - the scan settles the lattice cell by cell, NEAREST FIRST (a cold area 60 km out costs one candidate's terrain
 *    probes per slice, ~1–3 ms, instead of one 270 ms frame); each kept site in view becomes a pending record the
 *    moment it is known, so the wonder you arrived at starts building while the far cells are still settling. Cells
 *    out to `warmRadius` are settled too (last, in the background) so place lists (cachedOnly) are complete;
 *  - builds are the builders' generators, nearest pending site first, stepped until the slice is spent (half of it
 *    while a scan is running). A build abandoned half-way (its site left the range) is `return()`ed so the builder's
 *    finally blocks dispose what it already made.
 */

export interface StructureInstance {
  /** Top-level scene object (core shifts it with the floating origin). */
  readonly root: THREE.Object3D;
  /** Aim height (m, scene Y) for the agent's `target` / the director, or NaN. */
  aimY?(): number;
  update?(dt: number): void;
  /** Hide (flat worlds) without disposing. */
  setHidden?(on: boolean): void;
  dispose(): void;
}

export interface StructureBuilder {
  /** Build radius (m, focus → site centre); read every scan (quality tiers, live config). */
  viewDistance(): number;
  /**
   * A sliced job: yield between chunks of work (≤ ~1 ms each), return the instance (null = skip this site). It may be
   * `return()`ed half-way (the site left the range): dispose partial work in a `finally`.
   */
  build(site: StructureSite, ctx: GameContext): Generator<void, StructureInstance | null, void>;
}

const builders = new Map<string, StructureBuilder>();

/** Register the runtime builder of a structure type (wonders/index.ts at import). */
export function registerStructureBuilder(typeId: string, b: StructureBuilder): void {
  builders.set(typeId, b);
}

export interface LiveStructure {
  site: StructureSite;
  inst: StructureInstance | null;
  job: Generator<void, StructureInstance | null, void> | null;
  /** Distance from the focus at the last scan (m). */
  dist: number;
  failed: boolean;
}

/** Focus jump (m) that restarts a running scan around the new focus (teleports, respawns). */
const JUMP = 2000;

export class StructureStreamer implements FeatureSystem {
  readonly name = 'structures';
  readonly live = new Map<string, LiveStructure>();
  readonly stats = { live: 0, building: 0, built: 0, disposed: 0, sites: 0, cells: 0, scanning: 0, lastScanMs: 0, lastBuildMs: 0, maxSliceMs: 0 };
  /** Called after an instance is built / before it is disposed (wonders keep their registry in sync). */
  onBuilt: ((s: LiveStructure) => void) | null = null;
  onDisposed: ((s: LiveStructure) => void) | null = null;
  /** The lattice is settled out to this radius (m) around the focus, beyond the view distances (place lists). */
  warmRadius = 72000;
  private scanT = 0;
  private hidden = false;
  private current: LiveStructure | null = null;
  private jobT = 0;
  private task: TaskHandle | null = null;
  /** The running scan (sliced) + the focus it was started around (ABSOLUTE). */
  private scan: Generator<void, void, void> | null = null;
  /** The scan waits for the arrival to end (far cold cells, ASK-T1-mxr31e5j): scanUntil stops this slice. */
  private parked = false;
  private scanX = 0;
  private scanZ = 0;
  private scanWanted = true;
  private scanT0 = 0;
  /** Centre (ABSOLUTE) + lattice generation of the last COMPLETED scan (settledRadius). */
  private doneX = 0;
  private doneZ = 0;
  private doneGen = -1;
  // reusable cell list of a scan (no per-scan arrays): type index, cell i/j, distance, nearest-first order
  private readonly typeList: StructureType[] = [];
  private readonly viewList: number[] = [];
  private cellT = new Int16Array(512);
  private cellI = new Int32Array(512);
  private cellJ = new Int32Array(512);
  private cellD = new Float64Array(512);
  private order: number[] = [];
  private nCells = 0;
  /** FR-0010: the last cell (index into `order`) that can hold a site in view, and how far the running scan is. */
  private viewCells = 0;
  private scanK = 0;
  private readonly byDist = (a: number, b: number) => this.cellD[a] - this.cellD[b];
  /**
   * ASK-T1-mxr54ybz (Z09-h: 'structures' 180–380 ms in EVERY teleport hop): a jump used to dispose every old structure
   * (meshes, D01 handles, colliders, other lanes' builders) in the update() of the arrival frame. They leave `live` at
   * once and are disposed here in the task slices (≥ 1 per slice), far away and out of sight meanwhile.
   */
  private readonly dropQ: LiveStructure[] = [];
  private spanDrop = -1;
  private spanScan = -1;
  private spanCells = -1;
  /** One perf span per builder type ('structures.build:<type>'): `perf hitches` names the builder of a long step. */
  private readonly buildSpans = new Map<string, number>();

  constructor(private ctx: GameContext) {}

  init(): void {
    /* builders register at import; the first scan runs on the first update */
    installAirportPrefetch(this.ctx); // ASK-T1-mxrih38l: cold airport cells of the warm jobs go to the placement worker
    this.spanDrop = this.ctx.perf.id('structures.drop');
    this.spanScan = this.ctx.perf.id('structures.scan');
    this.spanCells = this.ctx.perf.id('structures.cells');
  }

  private buildSpan(type: string): number {
    let id = this.buildSpans.get(type);
    if (id === undefined) {
      id = this.ctx.perf.id(`structures.build:${type}`);
      this.buildSpans.set(type, id);
    }
    return id;
  }

  dispose(): void {
    this.ctx.tasks.cancel('structures');
    this.task = null;
    this.scan = null;
    this.clear();
  }

  /** Focus (ABSOLUTE): the controlled thing, else the camera. */
  focusAbs(out: { x: number; z: number }): { x: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    out.x = f.x + this.ctx.origin.offset.x;
    out.z = f.z + this.ctx.origin.offset.z;
    return out;
  }

  private readonly f = { x: 0, z: 0 };

  /** Cheap: timers + queueing. The scan and the builds run in the ctx.tasks job. */
  update(dt: number): void {
    // G07 flat worlds (Terrain.setSuspended): nothing stands in the void
    const susp = !!(this.ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    if (susp !== this.hidden) {
      this.hidden = susp;
      for (const s of this.live.values()) s.inst?.setHidden?.(susp);
    }
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.5;
      this.scanWanted = true;
    }
    // a big focus jump (teleport): rescan around the new place now (a running scan is for the old one: drop it)
    const f = this.focusAbs(this.f);
    if (Math.abs(f.x - this.scanX) > JUMP || Math.abs(f.z - this.scanZ) > JUMP) {
      this.scan = null;
      this.scanWanted = true;
    }
    if (this.scanWanted && !this.scan) this.startScan();
    if (this.scan || this.current || this.dropQ.length || this.hasPending()) this.ensureTask();
  }

  /** Force a rescan next frame (teleports, seed change, reset, quality change). */
  poke(): void {
    this.scanT = 0;
  }

  /**
   * Radius (m) around the current focus inside which every lattice cell is settled (cachedOnly queries are exact
   * there), 0 while a scan around a new place is still running or after the memo was cleared.
   */
  settledRadius(): number {
    if (this.doneGen !== latticeGeneration()) return 0;
    const f = this.focusAbs(this.f);
    return Math.max(0, this.warmRadius - len2(f.x - this.doneX, f.z - this.doneZ));
  }

  private ensureTask(): void {
    if (this.task && !this.task.done && !this.task.cancelled) return;
    this.task = this.ctx.tasks.enqueue('structures', this.step);
  }

  private hasPending(): boolean {
    for (const r of this.live.values()) if (!r.inst && !r.failed) return true;
    return false;
  }

  /** The ctx.tasks slice: builds (nearest first) + the sliced scan within the frame budget. True = nothing left. */
  private readonly step = (): boolean => {
    const covered = this.ctx.tasks.covered();
    const budget = Math.max(0.5, covered ? CONFIG.perf.taskBudgetFadeMs : CONFIG.perf.taskBudgetMs);
    const t0 = performance.now();
    const end = t0 + budget;
    const P = this.ctx.perf;
    if (this.dropQ.length) {
      P.begin(this.spanDrop);
      this.drainDrops(t0 + budget * 0.5);
      P.end(this.spanDrop);
    }
    if ((this.current || this.hasPending()) && performance.now() < end) this.buildUntil(this.scan ? t0 + budget * 0.5 : end);
    if (this.scan && performance.now() < end) {
      P.begin(this.spanScan);
      this.scanUntil(end);
      P.end(this.spanScan);
    }
    const ms = performance.now() - t0;
    this.stats.maxSliceMs = Math.max(this.stats.maxSliceMs * 0.995, ms);
    return !(this.scan || this.current || this.dropQ.length || this.hasPending());
  };

  /** Dispose queued far structures until `end` (at least one). */
  private drainDrops(end: number): void {
    const q = this.dropQ;
    let first = true;
    while (q.length && (first || performance.now() < end)) {
      first = false;
      this.dispose1(q.pop()!);
    }
  }

  // ─────────────────────────────── scan ───────────────────────────────
  private startScan(): void {
    this.scanWanted = false;
    const f = this.focusAbs(this.f);
    this.scanX = f.x;
    this.scanZ = f.z;
    this.scanT0 = performance.now();
    // too far: out of `live` now (needs no lattice), disposed in the task slices (drainDrops)
    for (const [k, rec] of this.live) {
      const b = builders.get(rec.site.type);
      const d = len2(rec.site.ax - f.x, rec.site.az - f.z);
      rec.dist = d;
      if (!b || d > b.viewDistance() * 1.3) {
        this.live.delete(k);
        if (this.current === rec) this.current = null;
        this.dropQ.push(rec);
      }
    }
    this.ctx.perf.begin(this.spanCells);
    this.collectCells(f.x, f.z);
    this.ctx.perf.end(this.spanCells);
    this.scan = this.typeList.length ? this.scanJob() : null;
    this.stats.scanning = this.scan ? 1 : 0;
    this.countLive();
  }

  /** Every lattice cell of every registered type within max(view, warmRadius), nearest first (reused arrays). */
  private collectCells(fx: number, fz: number): void {
    this.typeList.length = 0;
    this.viewList.length = 0;
    this.nCells = 0;
    for (const [id, b] of builders) {
      const t = structureType(id);
      if (!t) continue;
      const ti = this.typeList.length;
      const view = b.viewDistance();
      this.typeList.push(t);
      this.viewList.push(view);
      const R = Math.max(view, this.warmRadius);
      const S = t.spacing;
      // a site lies within [0.18, 0.82] of its cell: its nearest possible point is ≥ the centre distance − 0.32·S·√2
      // (inclusion); the order uses the centre distance itself (the best guess of where the site is)
      const slack = 0.32 * S * Math.SQRT2;
      const i0 = Math.floor((fx - R) / S), i1 = Math.floor((fx + R) / S);
      const j0 = Math.floor((fz - R) / S), j1 = Math.floor((fz + R) / S);
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const d = len2((i + 0.5) * S - fx, (j + 0.5) * S - fz);
          if (d - slack > R) continue;
          this.pushCell(ti, i, j, d);
        }
      }
    }
    const order = this.order;
    order.length = this.nCells;
    for (let k = 0; k < this.nCells; k++) order[k] = k;
    order.sort(this.byDist);
    this.stats.cells = this.nCells;
    this.viewCells = 0;
    this.scanK = 0;
    for (let k = this.nCells - 1; k >= 0; k--) {
      const c = order[k];
      const t = this.cellT[c];
      if (this.cellD[c] - 0.32 * this.typeList[t].spacing * Math.SQRT2 > this.viewList[t]) continue;
      this.viewCells = k + 1;
      break;
    }
  }

  /**
   * T5 hook (FR-0010, `wait loaded`): what is still to come around the focus: scan = cells left that can hold a site in
   * view (the far ones only fill the place lists) · build = known sites within r m that are not standing yet.
   */
  loading(r: number, out: { scan: number; build: number }): void {
    out.scan = out.build = 0;
    if (this.hidden) return;
    const f = this.focusAbs(this.f);
    if (Math.abs(f.x - this.scanX) > JUMP || Math.abs(f.z - this.scanZ) > JUMP) out.scan = 1;
    else if (this.scan)
      for (let k = this.scanK; k < this.viewCells; k++) {
        const c = this.order[k];
        if (this.cellD[c] - 0.32 * this.typeList[this.cellT[c]].spacing * Math.SQRT2 <= r) out.scan++;
      }
    for (const s of this.live.values()) if (!s.inst && !s.failed && len2(s.site.ax - f.x, s.site.az - f.z) <= r) out.build++;
  }

  private pushCell(ti: number, i: number, j: number, d: number): void {
    const n = this.nCells;
    if (n >= this.cellT.length) {
      const grow = <T extends Int16Array | Int32Array | Float64Array>(a: T, mk: (n: number) => T): T => {
        const b = mk(a.length * 2);
        b.set(a);
        return b;
      };
      this.cellT = grow(this.cellT, (m) => new Int16Array(m));
      this.cellI = grow(this.cellI, (m) => new Int32Array(m));
      this.cellJ = grow(this.cellJ, (m) => new Int32Array(m));
      this.cellD = grow(this.cellD, (m) => new Float64Array(m));
    }
    this.cellT[n] = ti;
    this.cellI[n] = i;
    this.cellJ[n] = j;
    this.cellD[n] = d;
    this.nCells = n + 1;
  }

  /** The sliced scan: guaranteed sites, then every cell nearest first; a memo miss yields (one probe set per slice). */
  private *scanJob(): Generator<void, void, void> {
    const seed = CONFIG.game.seed;
    const cx = this.scanX, cz = this.scanZ;
    let sites = 0;
    const gs = guaranteedStructureSites(seed); // once per seed (Wonders.init warmed it behind the loading screen)
    const gen = latticeGeneration(); // after the seed check above (it may clear the memo)
    for (const g of gs) if (this.consider(g)) sites++;
    for (let k = 0; k < this.order.length; k++) {
      this.scanK = k;
      const c = this.order[k];
      const t = this.typeList[this.cellT[c]];
      const i = this.cellI[c], j = this.cellJ[c];
      let s = cellSiteCached(t, i, j, seed);
      if (s === undefined) {
        // ASK-T1-mxr31e5j: a cold far cell probes far terrain (cold highway routes, up to hundreds of ms): during an
        // arrival only the cells near the focus settle (the wonder you land at), the rest wait for the hold to end
        while (this.cellD[c] > ARRIVAL_NEAR && arrivalHold(this.ctx)) {
          this.parked = true;
          yield;
        }
        s = yield* cellSiteJob(t, i, j, seed);
      }
      if (s && this.consider(s)) sites++;
    }
    this.stats.sites = sites;
    this.stats.lastScanMs = Math.round(performance.now() - this.scanT0);
    if (gen === latticeGeneration()) {
      this.doneX = cx;
      this.doneZ = cz;
      this.doneGen = gen;
    }
  }

  /** A kept site: a pending record when it is within its type's view distance (of the live focus). */
  private consider(s: StructureSite): boolean {
    const b = builders.get(s.type);
    if (!b) return false;
    const f = this.focusAbs(this.f);
    const d = len2(s.ax - f.x, s.az - f.z);
    const rec = this.live.get(s.key);
    if (rec) {
      rec.dist = d;
      return true;
    }
    const view = b.viewDistance();
    if (d < view) this.live.set(s.key, { site: s, inst: null, job: null, dist: d, failed: false });
    return d < view;
  }

  private scanUntil(end: number): void {
    const job = this.scan;
    if (!job) return;
    try {
      for (;;) {
        const w0 = warmWaitTick();
        if (job.next().done) {
          if (this.scan === job) this.scan = null;
          break;
        }
        if (warmWaitTick() !== w0) break; // ASK-T1-mxrih38l: waiting for the airport worker
        if (this.parked) {
          this.parked = false;
          break;
        }
        if (performance.now() >= end) break;
      }
    } catch (err) {
      reportError('[structures] scan failed', err);
      if (this.scan === job) this.scan = null;
    }
    this.stats.scanning = this.scan ? 1 : 0;
    this.countLive();
  }

  private countLive(): void {
    let n = 0;
    for (const rec of this.live.values()) if (rec.inst) n++;
    this.stats.live = n;
  }

  // ─────────────────────────────── builds ───────────────────────────────
  private drop(k: string, rec: LiveStructure): void {
    this.live.delete(k);
    this.dispose1(rec);
  }

  /** Abandon / dispose one record (already out of `live`). */
  private dispose1(rec: LiveStructure): void {
    if (this.current === rec) this.current = null;
    if (rec.job) {
      const job = rec.job;
      rec.job = null;
      try {
        job.return(null); // the builder's finally blocks dispose its partial work
      } catch (err) {
        reportError('[structures] abandoning a build failed', err);
      }
    }
    if (rec.inst) {
      try {
        this.onDisposed?.(rec);
        rec.inst.dispose();
      } catch (err) {
        reportError('[structures] dispose failed', err);
      }
      rec.inst = null;
      this.stats.disposed++;
    }
  }

  /**
   * ASK-T1-mxr2b6m4: the builders' ground probes (terrain.heightAt / world.groundHeightAt away from the loaded
   * colliders) run corridorsInRect on the main thread: a far site's first probe routed every highway around it in one
   * frame (300–780 ms per teleport hop). The region is warmed first in slices (warmRegion.ts), then the build runs.
   */
  private *warmThenBuild(b: StructureBuilder, site: StructureSite): Generator<void, StructureInstance | null, void> {
    const r = (structureType(site.type)?.radius ?? 500) + 300;
    yield* warmRegionJob(site.ax - r, site.az - r, site.ax + r, site.az + r);
    return yield* b.build(site, this.ctx);
  }

  /** Step builds, nearest pending site first, until `end` (at least one step). */
  private buildUntil(end: number): void {
    let first = true;
    // during an arrival only the sites around you start (the wonder you landed at); the far ones wait for the hold
    const hold = arrivalHold(this.ctx);
    while (first || performance.now() < end) {
      first = false;
      let rec = this.current;
      if (!rec) {
        let best: LiveStructure | null = null;
        for (const r of this.live.values()) if (!r.inst && !r.failed && (!best || r.dist < best.dist)) best = r;
        if (!best || (hold && best.dist > BUILD_NEAR)) {
          this.stats.building = 0;
          return;
        }
        const b = builders.get(best.site.type);
        if (!b) {
          best.failed = true;
          continue;
        }
        try {
          best.job = this.warmThenBuild(b, best.site);
        } catch (err) {
          reportError(`[structures] build ${best.site.key} failed`, err);
          best.failed = true;
          continue;
        }
        this.current = rec = best;
        this.jobT = 0;
      }
      this.stats.building = 1;
      const t0 = performance.now();
      const w0 = warmWaitTick();
      const span = this.buildSpan(rec.site.type);
      this.ctx.perf.begin(span);
      try {
        const job = rec.job;
        if (!job) {
          this.current = null;
          continue;
        }
        const r = job.next();
        if (r.done) {
          rec.job = null;
          rec.inst = r.value;
          this.current = null;
          if (!rec.inst) rec.failed = true;
          else {
            this.stats.built++;
            if (this.hidden) rec.inst.setHidden?.(true);
            this.onBuilt?.(rec);
            this.countLive();
          }
        }
      } catch (err) {
        reportError(`[structures] build ${rec.site.key} threw`, err);
        rec.job = null;
        rec.failed = true;
        this.current = null;
      } finally {
        this.ctx.perf.end(span);
      }
      this.jobT += performance.now() - t0;
      if (!rec.job) {
        this.stats.lastBuildMs = Math.round(this.jobT * 10) / 10;
        this.stats.building = 0;
      }
      if (warmWaitTick() !== w0) return; // ASK-T1-mxrih38l: the build waits for the airport worker: end this pass
    }
  }

  /** Dispose everything (feature dispose / seed change). */
  clear(): void {
    for (const [k, rec] of Array.from(this.live)) this.drop(k, rec);
    while (this.dropQ.length) this.dispose1(this.dropQ.pop()!);
    this.current = null;
  }
}
