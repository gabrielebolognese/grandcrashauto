import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';

/**
 * G07 / T2-N14 · Earth's suspend switch, shared by every "other world" (flat worlds, pocket planets): terrain (W01),
 * the city / world (T2 hook in World.ts) and the highways (T2 hook in Highways.ts) hide and stop streaming. Airports
 * unload while terrain is suspended (T2 hook in AirportSystem.update). Idempotent per module. The first suspend saves
 * Earth's hour + sky-traffic density; resuming puts the density back and RETURNS the hour (emit it in `worldProfile`
 * 'earth'). Swapping worlds never resumes in between.
 */
export function suspendEarth(ctx: GameContext, on: boolean): number | undefined {
  // Earth's hour and the sky-traffic density are saved once, on the way out (a world swap keeps them)
  const tr = CONFIG.missiles?.traffic as { density?: number } | undefined;
  let hour: number | undefined;
  if (on && !saved.on) {
    saved.on = true;
    saved.hour = ctx.env.clockHours;
    if (tr && typeof tr.density === 'number') {
      saved.sky = tr.density;
      tr.density = 0; // a CONFIG write, not the saved setting: the sky refills when you leave (or reload)
    }
  } else if (!on && saved.on) {
    saved.on = false;
    hour = saved.hour;
    if (tr && saved.sky !== null) tr.density = saved.sky;
    saved.sky = null;
  }
  for (const [what, fn] of [
    ['terrain', () => ctx.terrain?.setSuspended?.(on)],
    ['world', () => ctx.world.setSuspended?.(on)],
    ['highways', () => ctx.highways?.setSuspended?.(on)],
  ] as const) {
    try {
      fn();
    } catch (err) {
      reportError(`[earth] ${what} ${on ? 'suspend' : 'resume'} failed`, err);
    }
  }
  return hour;
}

const saved = { on: false, hour: undefined as number | undefined, sky: null as number | null };

/** Earth is suspended by one of the other worlds. */
export function earthSuspended(): boolean {
  return saved.on;
}

/** Where you were on Earth (ABSOLUTE), how you moved: "earth" lands you there exactly (G02 exact). */
export interface EarthReturn {
  ax: number;
  az: number;
  /** deg, 0 = north */
  heading: number;
  speed: number;
  /** In the air: metres over the ground; 0 = on the ground. */
  alt: number;
  /** On a deck / roof above the terrain: its height (absolute y). */
  deckY?: number;
  playable: string;
}

/**
 * Another world that replaces Earth (T2-N14 pocket planets). The flat world (G07) owns the Earth-facing entry points
 * (`earth` command, G02's `restoreEarth()` before any other teleport, Game's R hook `reset()`, `leaveFlatWorld`):
 * while one of these is active they are handed to it. Worlds are mutually exclusive: entering one leaves the others
 * inside the same warp (`dropForSwap` at full cover, its Earth return pose carried over).
 */
export interface OtherWorld {
  readonly name: string;
  readonly active: boolean;
  /** Back to Earth through a G02 warp (the `earth` command / card). */
  leave(): string;
  /** At full cover: Earth back NOW, return pose dropped (a teleport elsewhere). */
  restoreEarth(): void;
  /** At full cover inside ANOTHER world's warp: tear down without resuming Earth; returns the saved Earth pose. */
  dropForSwap(): EarthReturn | null;
  /** Game's R: true = handled (planes respawn over the world). */
  reset(): boolean;
}

const worlds: OtherWorld[] = [];

export function registerOtherWorld(w: OtherWorld): () => void {
  worlds.push(w);
  return () => {
    const i = worlds.indexOf(w);
    if (i >= 0) worlds.splice(i, 1);
  };
}

/** The other world that is up (at most one), else null. */
export function activeOtherWorld(): OtherWorld | null {
  for (const w of worlds) if (w.active) return w;
  return null;
}

/** Every other world except `self` torn down for a swap (at full cover); returns the first Earth pose found. */
export function dropOtherWorlds(self: string): EarthReturn | null {
  let r: EarthReturn | null = null;
  for (const w of worlds) {
    if (w.name === self || !w.active) continue;
    try {
      r = w.dropForSwap() ?? r;
    } catch (err) {
      reportError(`[earth] ${w.name} swap failed`, err);
    }
  }
  return r;
}
