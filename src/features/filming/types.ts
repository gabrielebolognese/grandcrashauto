/**
 * Z13 · filming kit public API (ctx.features.filming). The agent's `gca.film.*` calls go through it; the recorder
 * (public/endpoint/film.mjs) is its only client. Nothing here runs unless a recorder asks.
 */
export interface FilmCommandRecord {
  /** Game clock (engine.time, s) when it ran; queued = it waited in the scene's queue. */
  gameT: number;
  cmd: string;
  reply: string;
  ok: boolean;
  queued: boolean;
}

/** gca.film.skip: steps played, real ms spent waiting for loading, real ms in all. */
export interface FilmSkipResult {
  done: number;
  /** FR-0010: of these, steps held by `wait loaded` (on top of the n asked for). */
  held: number;
  waitedMs: number;
  ms: number;
}

/** gca.film.reset: dirty = what is not as it was after the page load (empty = film the next scene here). */
export interface FilmResetResult {
  ok: boolean;
  ms: number;
  dirty: string[];
  /** CONFIG numbers the last scene had changed. */
  restored: number;
}

export interface FilmingApi {
  /** FR-0009: play up to n steps of dt s without drawing, as fast as the machine allows, for about budgetMs. */
  skip(n: number, dt: number, budgetMs?: number): Promise<FilmSkipResult>;
  /** FR-0009: game seconds a teleport takes in the running take (0 = as long as it loads): the same arrival in every fast take. */
  readonly arrivalS: number;
  /** FR-0009: 0 = nothing loads · 1 = terrain / shaders catch up · 2 = the scene waits for loading. */
  waiting(): number;
  /** FR-0009: remember the freshly loaded game (once, before the first scene). */
  baseline(): string;
  /** FR-0009: give the world back between two takes. */
  reset(): Promise<FilmResetResult>;
  /** Start a take's event log (clears the previous one). */
  logBegin(fps: number): string;
  /** The next film step renders MP4 frame 0. */
  logMark(): number;
  /** Stop recording; everything the take logged. */
  logEnd(): Record<string, unknown>;
  /** A scene command is about to run (agent hook): events it causes name it as their cause. */
  noteCommand(cmd: string): void;
  /** A scene command ran (agent hook): its reply. */
  onCommand(cmd: string, reply: string, queued: boolean): void;
  /** Scene commands so far (this take). */
  commands(): FilmCommandRecord[];
  /** FR-0010: the recorder leaves the preroll steps a `wait loaded` holds out of the count (call after logBegin). */
  countHeld(on: boolean): boolean;
  readonly heldSteps: number;
  /** FR-0010: a preroll film step was just played (before its sound step). */
  stepped(): void;
  /** Seeded Math.random for this page (null = the browser's own again). Returns the seed. */
  seed(n: number | null): number | null;
}

declare module '../../game/features' {
  interface FeatureMap {
    filming: FilmingApi;
  }
}
