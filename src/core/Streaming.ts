import { CONFIG } from '../config';
import type { GameContext, IStreaming } from '../game/contracts';
import { len2 } from './math';

interface Pending {
  ax: number;
  az: number;
  radius: number;
  air: boolean;
  t0: number;
  /** terrain.selectFrame at prepare: readiness counts only after a selection from the new camera. */
  sel0: number;
  frames: number;
  resolve: (r: { ms: number; timedOut: boolean }) => void;
}

/**
 * Z09 · Fast teleport & streaming (`ctx.streaming`, owner T1). One call per arrival, at full cover, ABSOLUTE coords:
 *  1. re-centre the floating origin on the arrival (> 1 km from the local origin; G02 usually did it already),
 *  2. cancel terrain worker jobs for the place you left (queued + in flight),
 *  3. prioritise: the collider chunks under the arrival, the coarse terrain tiles covering the view (coarsest first),
 *     then the finer tiles nearest first, scatter last (terrain.prioritize; highways.prioritize when present),
 *  4. boost the budgets while a cover hides the screen (uploads × 3, collider builds 4 / frame, ctx.tasks 6 ms),
 *  5. resolve when the view has no tile holes and (ground) the colliders exist; timeout 2 s (phone 3 s), air 0.8 s.
 * The boost ends the frame the cover lifts. Prefetch (`{ prefetch: true }`): coarse tiles + collider data at low
 * priority, no shift, no boost (god menu / map hover). Calls only optional terrain / highway hooks.
 */
export class Streaming implements IStreaming {
  private job: Pending | null = null;
  private boostOn = false;
  private boostT = 0;
  /** A caller turned the boost on itself (boost(true)): it stays until boost(false). */
  private manual = false;
  /** Z09-u: `why` = what the arrival still waited for when it timed out (sel · frames · holes · colliders · prov = exact chunks only missing). */
  last: { ms: number; timedOut: boolean; air: boolean; ax: number; az: number; why?: string; holes?: number } | null = null;
  private notReady = '';
  readonly stats = { prepares: 0, prefetches: 0, timeouts: 0, shifts: 0, msSum: 0, earlies: 0 };

  constructor(private ctx: GameContext) {}

  private get cfg(): typeof CONFIG.streaming {
    return CONFIG.streaming;
  }

  get busy(): boolean {
    return this.job !== null;
  }

  /** Z09-e: real ms (performance.now) until which an arrival counts as just revealed. */
  private quietUntil = 0;

  /** Z09-e: an arrival streams, the budgets are boosted, or it settled < `placesQuietS` ago (registry place providers answer stale). */
  get quiet(): boolean {
    return this.job !== null || this.boostOn || performance.now() < this.quietUntil;
  }

  get boosted(): boolean {
    return this.boostOn;
  }

  prepare(ax: number, az: number, o?: { radius?: number; air?: boolean; prefetch?: boolean }): Promise<{ ms: number; timedOut: boolean }> {
    const { ctx } = this;
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return Promise.resolve({ ms: 0, timedOut: true });
    const C = this.cfg;
    if (o?.prefetch) {
      // warm-up only: no shift, no boost, low priority; nobody waits for it
      this.stats.prefetches++;
      try {
        ctx.terrain.prefetchAt?.(ax, az, C.prefetchRadius, C.prefetchS);
      } catch {
        /* terrain */
      }
      return Promise.resolve({ ms: 0, timedOut: false });
    }
    this.stats.prepares++;
    // a newer arrival replaces a pending one (the old waiter gets its answer now)
    if (this.job) this.settle(true);
    // 1 · re-centre: the arrival becomes local first (core moves the player with everything else)
    const off = ctx.origin.offset;
    const lx = ax - off.x;
    const lz = az - off.z;
    if (len2(lx, lz) > C.recentreDist) {
      const step = CONFIG.world.originShiftStep || 128;
      const sx = Math.round(lx / step) * step;
      const sz = Math.round(lz / step) * step;
      if (sx || sz) {
        ctx.origin.shift(sx, sz);
        this.stats.shifts++;
      }
    }
    // Z09-d: CONFIG radius caps what the caller asks (the Teleporter asks 160 m = 9–16 chunks; the focus colliders keep
    // streaming at top priority after the reveal)
    const radius = Math.min(o?.radius ?? C.radius, C.radius);
    // 2 + 3 · cancel + prioritise
    try {
      ctx.terrain.prioritize?.(ax, az, radius, C.rushS, !!o?.air);
    } catch {
      /* terrain */
    }
    try {
      ctx.highways?.prioritize?.(ax, az, radius);
    } catch {
      /* highways */
    }
    // 4 · boost while a cover hides the screen (an uncovered placement streams at normal budgets: no visible hitch)
    if (ctx.ui?.fadeCovered) this.setBoost(true);
    return new Promise((resolve) => {
      this.job = { ax, az, radius, air: !!o?.air, t0: performance.now(), sel0: ctx.terrain.selectFrame ?? 0, frames: 0, resolve };
    });
  }

  /**
   * Z09-n: the terrain half of prepare()'s prioritise (cancel + rush at the ABSOLUTE arrival), nothing else. The Teleporter calls
   * it as its cover goes opaque: its exact-height warm frames (250–600 ms of main-thread routing each, Z09-n GPU run)
   * used to run BEFORE the anchor's prepare(), with the workers still building the place being left.
   */
  early(ax: number, az: number, o?: { radius?: number; air?: boolean }): void {
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return;
    const C = this.cfg;
    const radius = Math.min(o?.radius ?? C.radius, C.radius);
    this.stats.earlies++;
    // terrain only: its workers sit idle behind the warm frames; highways rush in main-thread task slices and
    // re-focus, so they start at the anchor's prepare() as before
    try {
      this.ctx.terrain.prioritize?.(ax, az, radius, C.rushS, !!o?.air);
    } catch {
      /* terrain */
    }
    // Z09-o (asked T5): the arrival cell's highway routes in sliced jobs, no re-focus (the warm / anchor then read the
    // route cache instead of routing in one main-thread frame). Optional: absent until T5 adds it.
    try {
      (this.ctx.highways as { early?: (ax: number, az: number, r: number) => void } | undefined)?.early?.(ax, az, radius);
    } catch {
      /* highways */
    }
  }

  boost(on: boolean): void {
    this.manual = on;
    this.setBoost(on);
  }

  private setBoost(on: boolean): void {
    if (on === this.boostOn) return;
    this.boostT = 0;
    this.boostOn = on;
    try {
      this.ctx.terrain.setBoost?.(on ? this.cfg.uploadBoost : 1);
    } catch {
      /* terrain */
    }
  }

  /** Every frame, every state (Game, after the streaming focus). */
  update(realDt: number): void {
    const job = this.job;
    const covered = !!this.ctx.ui?.fadeCovered;
    if (job) {
      job.frames++;
      const C = this.cfg;
      const mobile = this.ctx.quality.isMobile;
      const limit = job.air ? C.airTimeoutS : mobile ? C.groundTimeoutMobileS : C.groundTimeoutS;
      const age = (performance.now() - job.t0) / 1000;
      if (this.ready(job)) this.settle(false);
      else if (age >= limit) this.settle(true);
    }
    // 5 · the boost ends the frame the cover lifts (a caller's own boost(true) stays until boost(false))
    if (!this.manual) {
      const want = covered && (this.job !== null || this.boostOn) && this.boostT <= this.cfg.boostMaxS;
      if (want !== this.boostOn) this.setBoost(want);
      if (this.boostOn) this.boostT += realDt;
    }
  }

  private ready(job: Pending): boolean {
    const { ctx } = this;
    // a tile selection from the NEW camera (the player is placed right after prepare) must have run
    const sel = ctx.terrain.selectFrame;
    if (sel !== undefined && sel - job.sel0 < 2) return this.why('sel');
    if (job.frames < 3) return this.why('frames');
    const off = ctx.origin.offset;
    const x = job.ax - off.x;
    const z = job.az - off.z;
    try {
      const ok = ctx.terrain.arrivalReady ? ctx.terrain.arrivalReady(x, z, job.radius, job.air) : job.air || ctx.terrain.isReady(x, z, job.radius);
      if (!ok) {
        // Z09-u: name the wall (cheap: only while a job waits)
        const t = ctx.terrain as { tiles?: { stats?: { holes?: number } } };
        this.notReady = (t.tiles?.stats?.holes ?? 0) > 0 ? 'holes' : 'colliders';
      }
      return ok;
    } catch {
      return true;
    }
  }

  private why(w: string): false {
    this.notReady = w;
    return false;
  }

  private settle(timedOut: boolean): void {
    const job = this.job;
    if (!job) return;
    this.job = null;
    this.quietUntil = performance.now() + Math.max(0, this.cfg.placesQuietS) * 1000;
    const ms = Math.round(performance.now() - job.t0);
    if (timedOut) this.stats.timeouts++;
    this.stats.msSum += ms;
    this.last = { ms, timedOut, air: job.air, ax: Math.round(job.ax), az: Math.round(job.az) };
    if (timedOut) {
      this.last.why = this.notReady || 'replaced';
      this.last.holes = (this.ctx.terrain as { tiles?: { stats?: { holes?: number } } }).tiles?.stats?.holes ?? -1;
    }
    this.notReady = '';
    job.resolve({ ms, timedOut });
  }

  json(): Record<string, unknown> {
    const s = this.stats;
    const n = s.prepares - (this.job ? 1 : 0);
    // Z09-t: provisional (natural-ground) arrival collider chunks: received / swapped for the exact ones / bodies re-snapped
    const prov = (this.ctx.terrain as { provisionalStats?: { got: number; swapped: number; resnapped: number } }).provisionalStats ?? null;
    return { busy: this.busy, boosted: this.boostOn, last: this.last, prepares: s.prepares, prefetches: s.prefetches, timeouts: s.timeouts, shifts: s.shifts, earlies: s.earlies, avgMs: n > 0 ? Math.round(s.msSum / n) : 0, quiet: this.quiet, prov: prov ? { ...prov } : null };
  }

  dispose(): void {
    if (this.job) this.settle(true);
    if (this.boostOn) this.setBoost(false);
  }
}
