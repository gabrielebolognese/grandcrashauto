import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';

/**
 * G13 · The player's own world before a preset changed it: director (mode + frequency), chaos (level + rate), the
 * clock (hour + lock), the weather setting and the road-traffic density. Taken once before the first preset of a
 * chain, restored on a reset, on the next preset (under its warp) and on boot when the last session ended mid-preset.
 * Plain JSON (it is saved).
 */
export interface Snapshot {
  director: { mode: string; freq: string } | null;
  chaos: { level: number; rate: number } | null;
  hours: number | null;
  timeLocked: boolean;
  weather: string;
  traffic: string | null;
}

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
  };
}

/** Put the world back. `hour` = also turn the clock back (only behind a cover: it jumps). */
export function restore(ctx: GameContext, s: Snapshot, hour: boolean): void {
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
    if (!!v.timeLocked !== s.timeLocked) patch.timeLocked = s.timeLocked;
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
const WEATHER: Record<string, string> = {
  clear: 'clear', sunny: 'clear', clouds: 'fewClouds', fewclouds: 'fewClouds', cloudy: 'cloudy', overcast: 'overcast',
  drizzle: 'lightRain', rain: 'heavyRain', storm: 'storm', thunder: 'storm', fog: 'fog', snow: 'snow', auto: 'auto',
};

export function weatherKind(word: string): string | null {
  return WEATHER[word.toLowerCase()] ?? null;
}

/**
 * Lock the weather to `kind`, blending in `blendS` s instead of env's slower locked blend (the warp lasts ~2 s): env
 * reads CONFIG.env.weather.lockedTransition when the lock changes, so it is lowered for a moment and given back by
 * `releaseBlend` (call it ~1 s later). Returns the value to give back (NaN = nothing changed).
 */
export function setWeather(ctx: GameContext, kind: string, blendS: number): number {
  const W = (CONFIG.env as unknown as { weather?: { lockedTransition?: number } }).weather;
  let prev = NaN;
  if (W && Number.isFinite(W.lockedTransition) && blendS > 0) {
    prev = W.lockedTransition!;
    W.lockedTransition = Math.min(prev, blendS);
  }
  try {
    if (String(ctx.settings.values.weather) !== kind) ctx.settings.set({ weather: kind as never });
  } catch (err) {
    console.warn('[trythis] weather failed', err);
  }
  return prev;
}

export function releaseBlend(prev: number): void {
  const W = (CONFIG.env as unknown as { weather?: { lockedTransition?: number } }).weather;
  if (W && Number.isFinite(prev)) W.lockedTransition = prev;
}
