import * as THREE from 'three';
import { CONFIG } from '../../../config';
import { reportError } from '../../../core/debugOverlay';
import type { TaskHandle } from '../../../core/Tasks';
import type { GameContext } from '../../../game/contracts';
import { siteCached, siteCell, siteOfCell, type VioletSiteKind, type VioletSiteRef } from '../../../terrain/gen/violetSites';
import { CFG } from '../config';
import type { VStructure } from './types';

/**
 * B14-b · Local structure streamer of the violet forest (TODO(W05): hand the sites to W05's tiered lattice and the
 * builders to S01's `registerStructureBuilder` once biome structures have slots there). Every 0.5 s, while the violet
 * forest is within reach, it settles the site cells around the focus (nearest first) and keeps one built structure
 * per site within its kind's view distance; beyond 1.3 × it disposes them (their damage goes with them). ALL heavy
 * work (site probes, geometry, colliders) runs in ONE ctx.tasks job (owner 'violet.structures': ≤ 2 ms per frame,
 * 6 ms behind the fade). Flat worlds (G07) hide everything. Zero cost away from the violet woods.
 */

export const KINDS: VioletSiteKind[] = ['walkway', 'lodge', 'dome', 'arch', 'garden'];

export type StructureFactory = (ref: VioletSiteRef) => VStructure | null;

interface Rec {
  ref: VioletSiteRef;
  s: VStructure | null;
  job: Generator<void, boolean, void> | null;
  dist: number;
  failed: boolean;
  /** performance.now() until which it stays whatever the focus (a command takes the player there). */
  keep: number;
}

const _f = new THREE.Vector3();

export class VioletStreamer {
  readonly live = new Map<string, Rec>();
  readonly stats = { live: 0, built: 0, disposed: 0, sites: 0, building: 0, lastScanMs: 0 };
  private factories = new Map<VioletSiteKind, StructureFactory>();
  private scanT = 0;
  private scan: Generator<void, void, void> | null = null;
  private current: Rec | null = null;
  private task: TaskHandle | null = null;
  private hidden = false;
  private sx = 1e18;
  private sz = 1e18;
  private nearT = 0;
  private near = false;

  constructor(private ctx: GameContext) {}

  register(kind: VioletSiteKind, f: StructureFactory): void {
    this.factories.set(kind, f);
  }

  /** View distance of a kind (m), quality-scaled. */
  view(kind: VioletSiteKind): number {
    const V = CFG.structures.view as Record<string, number>;
    const q = this.ctx.quality.level === 'low' ? 0.75 : 1;
    return (V[kind] ?? 2000) * q;
  }

  /** Focus (ABSOLUTE x/z): the controllable, else the camera. */
  focusAbs(out: { x: number; z: number }): { x: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    out.x = f.x + this.ctx.origin.offset.x;
    out.z = f.z + this.ctx.origin.offset.z;
    return out;
  }
  private readonly fa = { x: 0, z: 0 };

  /** Cheap per frame: gates + timers + queueing; the work runs in the tasks job. */
  update(dt: number): void {
    const susp = !!(this.ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    if (susp !== this.hidden) {
      this.hidden = susp;
      for (const r of this.live.values()) r.s?.setHidden(susp);
    }
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 1;
      this.near = CFG.structures.on && (this.ctx.terrain?.biomeWeightNear?.('violet', CFG.structures.reach) ?? 0) > 0;
    }
    this.scanT -= dt;
    const f = this.focusAbs(this.fa);
    const jumped = Math.abs(f.x - this.sx) > 2000 || Math.abs(f.z - this.sz) > 2000;
    if (jumped) {
      this.scan = null;
      this.scanT = 0;
    }
    if (this.scanT <= 0 && !this.scan) {
      this.scanT = 0.5;
      if (this.near || this.live.size) this.startScan();
    }
    for (const r of this.live.values()) {
      if (!r.s || r.job) continue;
      try {
        r.s.update(dt);
      } catch (err) {
        reportError(`[violet] ${r.ref.key} update`, err);
      }
    }
    if (this.scan || this.current || this.hasPending()) this.ensureTask();
  }

  fixedUpdate(dt: number): void {
    for (const r of this.live.values()) {
      if (!r.s || r.job || !r.s.fixedUpdate) continue;
      try {
        r.s.fixedUpdate(dt);
      } catch (err) {
        reportError(`[violet] ${r.ref.key} fixed`, err);
      }
    }
  }

  private ensureTask(): void {
    if (this.task && !this.task.done && !this.task.cancelled) return;
    this.task = this.ctx.tasks.enqueue('violet.structures', this.step);
  }

  private hasPending(): boolean {
    for (const r of this.live.values()) if (!r.s && !r.failed) return true;
    return false;
  }

  private readonly step = (): boolean => {
    const covered = this.ctx.tasks.covered();
    const budget = Math.max(0.5, covered ? CONFIG.perf.taskBudgetFadeMs : CONFIG.perf.taskBudgetMs);
    const t0 = performance.now();
    const end = t0 + budget;
    if (this.current || this.hasPending()) this.buildUntil(this.scan ? t0 + budget * 0.5 : end);
    if (this.scan && performance.now() < end) {
      try {
        for (;;) {
          if (this.scan.next().done) {
            this.scan = null;
            break;
          }
          if (performance.now() >= end) break;
        }
      } catch (err) {
        reportError('[violet] structure scan', err);
        this.scan = null;
      }
    }
    return !(this.scan || this.current || this.hasPending());
  };

  // ─────────────────────────────── scan ───────────────────────────────

  private startScan(): void {
    const f = this.focusAbs(this.fa);
    this.sx = f.x;
    this.sz = f.z;
    // out of range: dispose now (cheap)
    const now = performance.now();
    for (const [k, r] of this.live) {
      r.dist = Math.sqrt((r.ref.x - f.x) ** 2 + (r.ref.z - f.z) ** 2);
      if (r.keep > now) continue;
      if (!this.near || r.dist > this.view(r.ref.kind) * 1.3) this.drop(k, r);
    }
    this.countLive();
    if (!this.near) return;
    this.scan = this.scanJob(f.x, f.z);
  }

  private *scanJob(fx: number, fz: number): Generator<void, void, void> {
    const t0 = performance.now();
    const seed = CONFIG.game.seed;
    const cells: { kind: VioletSiteKind; i: number; j: number; d: number }[] = [];
    for (const kind of KINDS) {
      if (!this.factories.has(kind)) continue;
      const C = siteCell(kind);
      const R = this.view(kind) + C * 0.5;
      const i0 = Math.floor((fx - R) / C), i1 = Math.floor((fx + R) / C);
      const j0 = Math.floor((fz - R) / C), j1 = Math.floor((fz + R) / C);
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const d = Math.sqrt(((i + 0.5) * C - fx) ** 2 + ((j + 0.5) * C - fz) ** 2);
          if (d - C * 0.75 > R) continue;
          cells.push({ kind, i, j, d });
        }
      }
    }
    cells.sort((a, b) => a.d - b.d);
    let sites = 0;
    for (const c of cells) {
      const cached = siteCached(c.kind, c.i, c.j, seed);
      const ref = siteOfCell(c.kind, c.i, c.j, seed);
      if (ref) {
        sites++;
        this.consider(ref);
      }
      if (!cached) yield; // a memo miss = terrain probes: one per slice
    }
    this.stats.sites = sites;
    this.stats.lastScanMs = Math.round(performance.now() - t0);
  }

  private consider(ref: VioletSiteRef): void {
    const f = this.focusAbs(this.fa);
    const d = Math.sqrt((ref.x - f.x) ** 2 + (ref.z - f.z) ** 2);
    const r = this.live.get(ref.key);
    if (r) {
      r.dist = d;
      return;
    }
    if (d < this.view(ref.kind)) this.live.set(ref.key, { ref, s: null, job: null, dist: d, failed: false, keep: 0 });
  }

  /** Build this site now whatever the focus (a command is about to teleport the player there); kept 10 s. */
  expect(ref: VioletSiteRef): void {
    let r = this.live.get(ref.key);
    if (!r) {
      r = { ref, s: null, job: null, dist: 0, failed: false, keep: 0 };
      this.live.set(ref.key, r);
    }
    r.keep = performance.now() + 10000;
    r.dist = 0;
    this.near = true;
    this.nearT = 3;
    this.ensureTask();
  }

  // ─────────────────────────────── builds ───────────────────────────────

  private buildUntil(end: number): void {
    let first = true;
    while (first || performance.now() < end) {
      first = false;
      let rec = this.current;
      if (!rec) {
        let best: Rec | null = null;
        for (const r of this.live.values()) if (!r.s && !r.failed && (!best || r.dist < best.dist)) best = r;
        if (!best) return;
        const make = this.factories.get(best.ref.kind);
        const s = make ? make(best.ref) : null;
        if (!s) {
          best.failed = true;
          continue;
        }
        best.s = s;
        try {
          best.job = s.build();
        } catch (err) {
          reportError(`[violet] build ${best.ref.key}`, err);
          best.failed = true;
          best.s = null;
          continue;
        }
        this.current = rec = best;
      }
      this.stats.building = 1;
      try {
        const job = rec.job;
        if (!job) {
          this.current = null;
          continue;
        }
        const res = job.next();
        if (res.done) {
          rec.job = null;
          this.current = null;
          this.stats.building = 0;
          if (!res.value) {
            rec.s?.dispose();
            rec.s = null;
            rec.failed = true;
          } else {
            this.stats.built++;
            if (this.hidden) rec.s?.setHidden(true);
            this.countLive();
          }
        }
      } catch (err) {
        reportError(`[violet] build ${rec.ref.key} threw`, err);
        try {
          rec.s?.dispose();
        } catch {
          /* partial */
        }
        rec.s = null;
        rec.job = null;
        rec.failed = true;
        this.current = null;
        this.stats.building = 0;
      }
    }
  }

  private drop(k: string, r: Rec): void {
    if (this.current === r) this.current = null;
    if (r.job) {
      try {
        r.job.return(false);
      } catch {
        /* ignore */
      }
      r.job = null;
    }
    if (r.s) {
      try {
        r.s.dispose();
      } catch (err) {
        reportError(`[violet] dispose ${r.ref.key}`, err);
      }
      r.s = null;
      this.stats.disposed++;
    }
    this.live.delete(k);
  }

  private countLive(): void {
    let n = 0;
    for (const r of this.live.values()) if (r.s && !r.job) n++;
    this.stats.live = n;
  }

  // ─────────────────────────────── queries ───────────────────────────────

  /** Built structures (optionally of one kind), nearest to the focus first. */
  built(kind?: VioletSiteKind): VStructure[] {
    const out: { s: VStructure; d: number }[] = [];
    const f = this.focusAbs(this.fa);
    for (const r of this.live.values()) {
      if (!r.s || r.job || (kind && r.ref.kind !== kind)) continue;
      out.push({ s: r.s, d: (r.ref.x - f.x) ** 2 + (r.ref.z - f.z) ** 2 });
    }
    return out.sort((a, b) => a.d - b.d).map((o) => o.s);
  }

  /** Everything built (iteration without allocation for the per-frame hooks). */
  forEachBuilt(fn: (s: VStructure) => void): void {
    for (const r of this.live.values()) if (r.s && !r.job) fn(r.s);
  }

  /** Force a rescan now (teleports, commands). */
  poke(): void {
    this.scanT = 0;
    this.nearT = 0;
  }

  /** Build every pending structure now (commands right after a teleport: they need it standing). */
  flush(maxMs = 400): void {
    const t0 = performance.now();
    if (!this.scan && this.near) this.startScan();
    while (performance.now() - t0 < maxMs && (this.scan || this.current || this.hasPending())) {
      if (this.scan) {
        try {
          if (this.scan.next().done) this.scan = null;
        } catch (err) {
          reportError('[violet] structure scan', err);
          this.scan = null;
        }
        continue;
      }
      this.buildUntil(performance.now() + 50);
    }
  }

  /** Nearest site of a kind to an ABSOLUTE point within `radius` (m), built or not (memoized cells; probes on a miss). */
  nearestSite(kind: VioletSiteKind, ax: number, az: number, radius: number): VioletSiteRef | null {
    const g = this.searchSite(kind, ax, az, radius);
    for (;;) {
      const s = g.next();
      if (s.done) return s.value;
    }
  }

  /**
   * Z09-i: the same search as a sliceable generator: cells in rings outward from the point's cell, stopping as soon as
   * a whole ring lies farther than the best hit so far (a ring k site is ≥ (k-1.5)·cell away). Yields after every
   * cell that needed terrain probes (memoized cells are free), so a caller can spread a cold search over frames.
   */
  *searchSite(kind: VioletSiteKind, ax: number, az: number, radius: number): Generator<void, VioletSiteRef | null, void> {
    const C = siteCell(kind);
    const seed = CONFIG.game.seed;
    const ci = Math.floor(ax / C);
    const cj = Math.floor(az / C);
    const rings = Math.ceil(radius / C) + 1;
    let best: VioletSiteRef | null = null;
    let bd = radius * radius;
    for (let ring = 0; ring <= rings; ring++) {
      // half a cell of slack: groves / lake lodges may sit a little past their cell's edge
      const minD = (ring - 1.5) * C;
      if (ring >= 2 && minD * minD > bd) break;
      for (let i = ci - ring; i <= ci + ring; i++) {
        const step = ring === 0 || i === ci - ring || i === ci + ring ? 1 : 2 * ring;
        for (let j = cj - ring; j <= cj + ring; j += step) {
          const cold = !siteCached(kind, i, j, seed);
          const r = siteOfCell(kind, i, j, seed);
          if (r) {
            const d = (r.x - ax) ** 2 + (r.z - az) ** 2;
            if (d < bd) {
              bd = d;
              best = r;
            }
          }
          if (cold) yield;
        }
      }
    }
    return best;
  }

  /** The built structure of a site key, if standing. */
  get(key: string): VStructure | null {
    const r = this.live.get(key);
    return r && r.s && !r.job ? r.s : null;
  }

  shift(dx: number, dz: number): void {
    for (const r of this.live.values()) r.s?.shift(dx, dz);
  }

  restore(): void {
    for (const r of this.live.values()) if (r.s && !r.job) r.s.restore();
  }

  dispose(): void {
    this.ctx.tasks.cancel('violet.structures');
    this.task = null;
    this.scan = null;
    for (const [k, r] of Array.from(this.live)) this.drop(k, r);
    this.current = null;
  }

  /** Reused scratch for callers that want the focus as a LOCAL vector. */
  focusLocal(): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus;
    return f ? _f.copy(f) : _f.copy(this.ctx.engine.camera.position);
  }
}
