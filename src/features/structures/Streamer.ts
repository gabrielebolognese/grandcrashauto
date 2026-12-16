import type * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { sitesInRect } from './lattice';
import type { StructureSite } from './types';

/**
 * S01 · Structure streamer (main thread, postVehicle slot): every 0.5 s it lists the sites (structures/lattice.ts)
 * within each registered type's view distance of the focus, builds at most ONE instance at a time as a sliced
 * generator job (≤ `budgetMs` per frame, like Highways.runJobs), and disposes instances beyond 1.3 × their view
 * distance (their wreck state goes with them: the next visit finds them whole). G07 flat worlds hide everything.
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
  /** A sliced job: yield between chunks of work, return the instance (null = skip this site). */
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

export class StructureStreamer implements FeatureSystem {
  readonly name = 'structures';
  readonly live = new Map<string, LiveStructure>();
  readonly stats = { live: 0, building: 0, built: 0, disposed: 0, sites: 0, lastBuildMs: 0, maxSliceMs: 0 };
  /** Called after an instance is built / before it is disposed (wonders keep their registry in sync). */
  onBuilt: ((s: LiveStructure) => void) | null = null;
  onDisposed: ((s: LiveStructure) => void) | null = null;
  budgetMs = 3;
  private scanT = 0;
  private sites: StructureSite[] = [];
  private types: string[] = [];
  private hidden = false;
  private current: LiveStructure | null = null;
  private jobT = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    /* builders register at import; the first scan runs on the first update */
  }

  dispose(): void {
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
      this.scan();
    }
    this.runJob();
  }

  /** Force a rescan next frame (teleports, seed change, reset). */
  poke(): void {
    this.scanT = 0;
  }

  private scan(): void {
    const f = this.focusAbs(this.f);
    this.types.length = 0;
    let maxView = 0;
    for (const [id, b] of builders) {
      this.types.push(id);
      maxView = Math.max(maxView, b.viewDistance());
    }
    if (!this.types.length) return;
    sitesInRect(f.x - maxView, f.z - maxView, f.x + maxView, f.z + maxView, CONFIG.game.seed, this.sites, this.types);
    this.stats.sites = this.sites.length;
    // new sites in range
    for (const s of this.sites) {
      const b = builders.get(s.type);
      if (!b) continue;
      const d = Math.hypot(s.ax - f.x, s.az - f.z);
      const rec = this.live.get(s.key);
      if (rec) {
        rec.dist = d;
        continue;
      }
      if (d < b.viewDistance()) this.live.set(s.key, { site: s, inst: null, job: null, dist: d, failed: false });
    }
    // too far: dispose
    for (const [k, rec] of this.live) {
      const b = builders.get(rec.site.type);
      const d = Math.hypot(rec.site.ax - f.x, rec.site.az - f.z);
      rec.dist = d;
      if (!b || d > b.viewDistance() * 1.3) this.drop(k, rec);
    }
    let n = 0;
    for (const rec of this.live.values()) if (rec.inst) n++;
    this.stats.live = n;
  }

  private drop(k: string, rec: LiveStructure): void {
    if (this.current === rec) this.current = null;
    rec.job = null;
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
    this.live.delete(k);
  }

  /** Build the nearest pending site, a slice per frame. */
  private runJob(): void {
    let rec = this.current;
    if (!rec) {
      let best: LiveStructure | null = null;
      for (const r of this.live.values()) if (!r.inst && !r.failed && (!best || r.dist < best.dist)) best = r;
      if (!best) {
        this.stats.building = 0;
        return;
      }
      const b = builders.get(best.site.type);
      if (!b) return;
      try {
        best.job = b.build(best.site, this.ctx);
      } catch (err) {
        reportError(`[structures] build ${best.site.key} failed`, err);
        best.failed = true;
        return;
      }
      this.current = rec = best;
      this.jobT = 0;
    }
    this.stats.building = 1;
    const t0 = performance.now();
    const budget = Math.max(0.5, this.budgetMs);
    try {
      while (rec.job) {
        const r = rec.job.next();
        if (r.done) {
          rec.job = null;
          rec.inst = r.value;
          this.current = null;
          if (!rec.inst) rec.failed = true;
          else {
            this.stats.built++;
            if (this.hidden) rec.inst.setHidden?.(true);
            this.onBuilt?.(rec);
          }
          break;
        }
        if (performance.now() - t0 > budget) break;
      }
    } catch (err) {
      reportError(`[structures] build ${rec.site.key} threw`, err);
      rec.job = null;
      rec.failed = true;
      this.current = null;
    }
    const ms = performance.now() - t0;
    this.jobT += ms;
    this.stats.maxSliceMs = Math.max(this.stats.maxSliceMs * 0.995, ms);
    if (!rec.job) this.stats.lastBuildMs = Math.round(this.jobT * 10) / 10;
  }

  /** Dispose everything (feature dispose / seed change). */
  clear(): void {
    for (const [k, rec] of Array.from(this.live)) this.drop(k, rec);
    this.current = null;
  }
}
