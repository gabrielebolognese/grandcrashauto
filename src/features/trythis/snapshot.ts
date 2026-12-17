import { CONFIG } from '../../config';
import type { GameContext, WeatherKind } from '../../game/contracts';

/**
 * G13 · The player's own world before a preset changed it: director (mode + frequency), chaos (level + rate), the
 * clock (hour + lock), the weather setting and the road-traffic density. Taken once before the first preset of a
 * chain, restored on a reset, on the next preset (under its warp) and on boot when the last session ended mid-preset.
 * Plain JSON (it is saved).
 *
 * The preset's own hour and weather are G10 holds (env `holdClock` / `holdWeather`, owner 'trythis', session-only):
 * the player's settings (`timeLocked`, `weather`) are not written, except a weather lock on another kind, which beats
 * every hold and is lifted to auto for the preset (the snapshot gives it back).
 */
export interface Snapshot {
  director: { mode: string; freq: string } | null;
  chaos: { level: number; rate: number } | null;
  hours: number | null;
  timeLocked: boolean;
  weather: string;
  traffic: string | null;
  /** Taken by a build that holds the clock (G10) instead of writing `timeLocked`: the lock is not restored. Snapshots
   * saved by the first G13 builds (no field) still give `timeLocked` back. */
  holds?: boolean;
}

const OWNER = 'trythis';

/** env's G10 side, read duck-typed: `settleWeather` is the hold that jumps at once (asked of T3, see holdWeather). */
interface EnvHolds {
  holdClock?(owner: string, on: boolean): void;
  holdWeather?(owner: string, kind: WeatherKind | null): void;
  settleWeather?(owner: string, kind: WeatherKind | null): void;
}

const holds = (ctx: GameContext) => ctx.env as unknown as EnvHolds;

interface DirectorLike {
  readonly mode?: string;
  readonly freq?: string;
  setMode?(m: string, toast?: boolean): void;
  setFreq?(f: string): void;
}

const dir = (ctx: GameContext) => ctx.features.director as unknown as DirectorLike | undefined;

export function take(ctx: GameContext): Snapshot {
  const d = dir(ctx);
  const c = ctx.features.chaos;
  const h = ctx.env.clockHours;
  return {
    director: d?.mode ? { mode: d.mode, freq: d.freq ?? 'normal' } : null,
    chaos: c ? { level: c.level, rate: Number.isFinite(c.rateScale) ? c.rateScale : 1 } : null,
    hours: h !== undefined && Number.isFinite(h) ? h : null,
    timeLocked: !!ctx.settings.values.timeLocked,
    weather: String(ctx.settings.values.weather ?? 'auto'),
    traffic: ctx.features.traffic?.density ?? null,
    holds: true,
  };
}

/** Put the world back. `hour` = also turn the clock back (only behind a cover: it jumps). */
export function restore(ctx: GameContext, s: Snapshot, hour: boolean): void {
  releaseHolds(ctx);
  const d = dir(ctx);
  try {
    if (s.director && d?.setMode && d.mode !== s.director.mode) d.setMode(s.director.mode);
    if (s.director && d?.setFreq && d.freq !== s.director.freq) d.setFreq(s.director.freq);
  } catch (err) {
    console.warn('[trythis] director restore failed', err);
  }
  const c = ctx.features.chaos;
  try {
    if (c && s.chaos) {
      if (c.level !== s.chaos.level) c.setLevel(s.chaos.level as never, true);
      c.rateScale = s.chaos.rate;
    }
  } catch (err) {
    console.warn('[trythis] chaos restore failed', err);
  }
  try {
    const v = ctx.settings.values;
    const patch: Record<string, unknown> = {};
    if (!s.holds && !!v.timeLocked !== s.timeLocked) patch.timeLocked = s.timeLocked; // (old snapshots wrote the lock)
    if (String(v.weather) !== s.weather) patch.weather = s.weather;
    if (Object.keys(patch).length) ctx.settings.set(patch as never);
    if (hour && s.hours !== null && ctx.env.setTime) ctx.env.setTime(s.hours);
  } catch (err) {
    console.warn('[trythis] clock / weather restore failed', err);
  }
  try {
    const t = ctx.features.traffic;
    if (t && s.traffic && t.density !== s.traffic) t.setDensity(s.traffic as never);
  } catch (err) {
    console.warn('[trythis] traffic restore failed', err);
  }
}

/** The `weather` command's words → the setting's kinds. */
const WEATHER: Record<string, WeatherKind | 'auto'> = {
  clear: 'clear', sunny: 'clear', clouds: 'fewClouds', fewclouds: 'fewClouds', cloudy: 'cloudy', overcast: 'overcast',
  drizzle: 'lightRain', rain: 'heavyRain', storm: 'storm', thunder: 'storm', fog: 'fog', snow: 'snow', auto: 'auto',
  sandstorm: 'sandstorm', dust: 'sandstorm', // T3 hook (B05-b): G10 sandstorm
};

export function weatherKind(word: string): WeatherKind | 'auto' | null {
  return WEATHER[word.toLowerCase()] ?? null;
}

// ─────────────────────────────── G10 holds ───────────────────────────────
/** Hold (or release) the clock at the preset's hour: a G10 hold, the player's own `timeLocked` is never written. */
export function holdClock(ctx: GameContext, on: boolean): void {
  try {
    holds(ctx).holdClock?.(OWNER, on);
  } catch (err) {
    console.warn('[trythis] clock hold failed', err);
  }
}

/**
 * The preset's weather as a G10 hold (behind the warp's cover). The player's own lock (settings) beats every hold, so a
 * lock on another kind is lifted to auto (the snapshot gives it back). Settled at once when env offers
 * `settleWeather` (the hold that jumps: no rain carried into a dry scene, and the player's weather back exactly on
 * release); until then env blends a held kind in over `CONFIG.env.weather.lockedTransition` (8 s, too slow under a
 * 2 s warp), so that is lowered to `blendS` for a moment: call `releaseBlend` with the returned value ~1 s later
 * (NaN = nothing to give back). An env without holds: the setting itself, as the first G13 builds did.
 */
export function holdWeather(ctx: GameContext, kind: WeatherKind, blendS: number): number {
  const env = holds(ctx);
  const own = String(ctx.settings.values.weather ?? 'auto');
  try {
    if (!env.holdWeather) {
      const prev = lowerBlend(blendS);
      if (own !== kind) ctx.settings.set({ weather: kind as never });
      return prev;
    }
    if (own !== 'auto' && own !== kind) ctx.settings.set({ weather: 'auto' as never });
    if (env.settleWeather) {
      env.settleWeather(OWNER, kind);
      return NaN;
    }
    // TODO(G13-b): drop this blend with T3's env.settleWeather (asked)
    const prev = lowerBlend(blendS);
    env.holdWeather(OWNER, kind);
    return prev;
  } catch (err) {
    console.warn('[trythis] weather hold failed', err);
    return NaN;
  }
}

/** Both holds off (the clock runs, the weather goes back to the player's / auto; settled back exactly when env can). */
export function releaseHolds(ctx: GameContext): void {
  const env = holds(ctx);
  try {
    env.holdClock?.(OWNER, false);
    if (env.settleWeather) env.settleWeather(OWNER, null);
    else env.holdWeather?.(OWNER, null);
  } catch (err) {
    console.warn('[trythis] releasing the holds failed', err);
  }
}

function lowerBlend(blendS: number): number {
  const W = (CONFIG.env as unknown as { weather?: { lockedTransition?: number } }).weather;
  if (!W || !Number.isFinite(W.lockedTransition) || !(blendS > 0)) return NaN;
  const prev = W.lockedTransition!;
  W.lockedTransition = Math.min(prev, blendS);
  return prev;
}

export function releaseBlend(prev: number): void {
  const W = (CONFIG.env as unknown as { weather?: { lockedTransition?: number } }).weather;
  if (W && Number.isFinite(prev)) W.lockedTransition = prev;
}
