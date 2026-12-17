/**
 * ASK-T1-mxr31e5j (Z09-f teleport timing) · lazy place providers for T4's biomes / wonders / disasters.
 *
 * A place provider is asked synchronously by the registry (wondersUi's 6 s sweep, the Teleporter, Teleport menu, the
 * director…). After a long jump the old providers redid their regional search on the spot (lattices, `findBiome`,
 * the giants block, far `terrain.heightAt` = cold highway routes): 0.7–4 s single frames, ~15 s of main thread per
 * jump. Here a provider:
 *  - ANSWERS FROM ITS CACHE, always (< 1 ms): the last list (places are ABSOLUTE: still valid, just from the old
 *    neighbourhood) or [] before the first search;
 *  - when the focus left the cached region (`reuse` m) or the list is older than `maxAge`, queues the search as a
 *    generator (`steps`: `yield` between expensive sub-searches) in `ctx.tasks` (owner = the feature, low priority);
 *  - the job waits while an arrival streams (`ctx.streaming.quiet`), while the fade covers the screen and `HOLD_MS`
 *    after both, then advances the generator within the 2 ms task budget (one step at least per turn); after a heavy
 *    step every lazy provider pauses a moment (`cool`), so cold searches are spread out instead of chained;
 *  - an empty result keeps the previous (still valid) list and retries after `RETRY_MS`.
 * No origin-shift handling needed: everything is ABSOLUTE.
 */
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { PlaceDef } from '../../game/registry';
import type { TaskHandle } from '../../core/Tasks';
import { warmWaitTick } from './warmAirports';

/** A place search: yield between expensive steps, return the list (ABSOLUTE places). */
export type PlaceSteps = Generator<void, PlaceDef[], void>;

export interface LazyPlacesOpts {
  feature: string;
  /** Search again once the focus is this far (m) from where the cached list was computed. */
  reuse: number;
  /** Search again in the background once the list is this old (s). Default: never (only on moves). */
  maxAge?: number;
  /** Cheap: is the feature up (its system built, terrain there)? False = answer the cache, queue nothing. */
  ready?: (ctx: GameContext) => boolean;
  /** The search around an ABSOLUTE point (ax, az = the focus when it was queued). */
  steps: (ctx: GameContext, ax: number, az: number) => PlaceSteps;
}

export interface LazyPlaceProvider {
  (ctx: GameContext): PlaceDef[];
  /** registry: the provider's perf / placeStats name. */
  feature: string;
  /** Forget the region (the next call queues a fresh search; the old list is still answered meanwhile). */
  invalidate(): void;
  /** Run the pending / a fresh search to completion NOW (commands that need the exact answer). Slow when cold. */
  now(ctx: GameContext): PlaceDef[];
}

const EMPTY: PlaceDef[] = [];
/** Quiet time after an arrival / fade before any lazy search runs (ms). */
const HOLD_MS = 2500;
/** An empty search result is retried after (ms). */
const RETRY_MS = 30000;
/** A step slower than this pauses every lazy search for 2× its time (capped) so the hitches don't chain. */
const HEAVY_MS = 12;
const COOL_CAP_MS = 400;
const SLICE_MS = 2;

let holdUntil = 0;
let coolUntil = 0;

/**
 * True while an arrival streams / the fade covers the screen and `HOLD_MS` after: cold regional work (corridors, far
 * terrain probes) waits, so it lands after the player has control instead of stretching the arrival.
 */
export function arrivalHold(ctx: GameContext): boolean {
  const now = performance.now();
  if (ctx.streaming?.quiet || ctx.tasks.covered()) {
    holdUntil = now + HOLD_MS;
    return true;
  }
  return now < holdUntil;
}

function focusAbs(ctx: GameContext, out: { x: number; z: number }): { x: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  out.x = f.x + ctx.origin.offset.x;
  out.z = f.z + ctx.origin.offset.z;
  return out;
}

export function lazyPlaces(o: LazyPlacesOpts): LazyPlaceProvider {
  let list: PlaceDef[] = EMPTY;
  let cx = NaN;
  let cz = NaN;
  let at = 0;
  let retryAt = 0;
  let dirty = false;
  // pending search
  let tx = NaN;
  let tz = NaN;
  let gen: PlaceSteps | null = null;
  /** The ctx.tasks job (owner = the feature: a feature's own tasks.cancel(owner) may drop it, so check the handle). */
  let task: TaskHandle | null = null;
  const p = { x: 0, z: 0 };

  const finish = (res: PlaceDef[] | null | undefined): void => {
    gen = null;
    cx = tx;
    cz = tz;
    tx = tz = NaN; // nothing pending (a queued job sees this and ends)
    at = performance.now();
    if (res && res.length) {
      list = res;
      retryAt = 0;
    } else retryAt = at + RETRY_MS;
  };

  const abort = (): void => {
    if (!gen) return;
    try {
      gen.return(EMPTY);
    } catch {
      /* already closed */
    }
    gen = null;
  };

  const job = (ctx: GameContext) => (): boolean => {
    if (!gen && !Number.isFinite(tx)) return true;
    if (arrivalHold(ctx)) return false;
    const now = performance.now();
    if (now < coolUntil) return false;
    try {
      if (!gen) {
        dirty = false; // an invalidate() from here on (even from inside the search) asks again
        gen = o.steps(ctx, tx, tz);
      }
      const end = now + SLICE_MS;
      for (;;) {
        const t0 = performance.now();
        const w0 = warmWaitTick();
        const r = gen.next();
        const ms = performance.now() - t0;
        if (ms > HEAVY_MS) coolUntil = performance.now() + Math.min(COOL_CAP_MS, ms * 2);
        if (r.done) {
          finish(r.value);
          return true;
        }
        if (ms > HEAVY_MS || warmWaitTick() !== w0 || performance.now() >= end) return false;
      }
    } catch (err) {
      console.warn(`[places] ${o.feature} search failed`, err);
      finish(null);
      return true;
    }
  };

  const want = (ctx: GameContext, ax: number, az: number): void => {
    // a search is already on its way for (about) this point
    const live = !!task && !task.done && !task.cancelled;
    if (live && Number.isFinite(tx) && len2(tx - ax, tz - az) < o.reuse * 0.5) return;
    abort();
    tx = ax;
    tz = az;
    if (!live) task = ctx.tasks.enqueue(o.feature, job(ctx), -1);
  };

  const stale = (now: number): boolean =>
    dirty ||
    !Number.isFinite(cx) ||
    len2(cx - p.x, cz - p.z) >= o.reuse ||
    (o.maxAge !== undefined && now - at > o.maxAge * 1000) ||
    (retryAt > 0 && now > retryAt);

  const fn = ((ctx: GameContext): PlaceDef[] => {
    if (!ctx.game || !ctx.origin || !ctx.tasks) return list;
    if (o.ready && !o.ready(ctx)) return list;
    focusAbs(ctx, p);
    if (stale(performance.now())) want(ctx, p.x, p.z);
    return list;
  }) as LazyPlaceProvider;
  fn.feature = o.feature;
  fn.invalidate = () => {
    dirty = true;
  };
  fn.now = (ctx: GameContext): PlaceDef[] => {
    if (!ctx.game || !ctx.origin || (o.ready && !o.ready(ctx))) return list;
    focusAbs(ctx, p);
    if (!stale(performance.now())) return list;
    if (!gen || len2(tx - p.x, tz - p.z) >= o.reuse * 0.5) {
      abort();
      tx = p.x;
      tz = p.z;
    }
    try {
      if (!gen) {
        dirty = false; // an invalidate() from here on (even from inside the search) asks again
        gen = o.steps(ctx, tx, tz);
      }
      for (let guard = 0; guard < 100000; guard++) {
        const r = gen.next();
        if (r.done) {
          finish(r.value);
          break;
        }
      }
    } catch (err) {
      console.warn(`[places] ${o.feature} search failed`, err);
      finish(null);
    }
    return list;
  };
  return fn;
}

/** Run a step generator to the end now (the sync callers of a search written as steps). */
export function drain<T>(g: Generator<void, T, void>): T {
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}
