/** FR-0010 · `wait loaded`: public API (ctx.features.loaded). */
import type { GameContext } from '../../game/contracts';

/** Something that is still on its way, in plain words with a count: { what: 'roads', n: 12 }. */
export interface LoadItem {
  what: string;
  n: number;
  /** false = scenery work without a known place (a feature's build jobs): the wait gives up on it after `patienceS`. */
  must: boolean;
}

/** What `wait loaded` looks at (LOCAL coordinates are resolved by the system each time: targets are ABSOLUTE). */
export interface LoadScope {
  /** Metres around the player and the targets (Infinity = everything the game streams in there). */
  radius: number;
  /** Extra points (ABSOLUTE x / z), e.g. the thing the scene is about to crash into. */
  targets: { x: number; z: number; name: string }[];
}

/** One running wait (the agent's queue polls it every step; not polled for 5 s = the scene was cancelled). */
export interface LoadWait {
  /** null = still waiting, else the reply ("ready in …" or "error: still loading …"). */
  poll(): string | null;
}

export interface LoadedApi {
  /** Start a wait from the words after `wait loaded` (`[radius] [at X Z | on <place>] [max S]`); a string = it cannot (error). */
  begin(args: string): LoadWait | string;
  /** A `wait loaded` holds the scene right now. */
  readonly holding: boolean;
  /** What is missing now (a fresh list). */
  missing(scope?: Partial<LoadScope>): LoadItem[];
}

/** A feature that streams big things in outside ctx.tasks says what is missing: how many pieces, 0 = all there. */
export interface LoadSource {
  /** Plain words for the reply: "roads", "ships". */
  what: string;
  /** radius = m around the player (may be Infinity). Cheap: asked every frame while a scene waits. */
  left(ctx: GameContext, radius: number): number;
}

declare module '../../game/features' {
  interface FeatureMap {
    loaded: LoadedApi;
  }
}
