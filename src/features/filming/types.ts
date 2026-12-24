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
  /** FR-0029: game seconds the reset played, and real ms of them slept for loading. */
  gameSeconds?: number;
  waitedMs?: number;
  dirty: string[];
  /** CONFIG numbers the last scene had changed. */
  restored: number;
}

/** FR-0029 · gca.film.run: many film steps in one call (the recorder's loop, in the page). */
export interface FilmRunOptions {
  /** FR-0031: no simulation: each step shows the open replay tape at that film frame (src/features/scenetape). */
  replay?: boolean;
  /** FR-0031: film frame 0 = this frame of the tape (a render that starts later in the take). */
  replayFrom?: number;
  /** Film steps to play (steps a `wait loaded` holds come on top). */
  n: number;
  /** Game seconds per film step (1 / fps). */
  dt: number;
  /** The frame number of the first step of this call (0 = frame 0 of the shot). */
  from?: number;
  /** Which steps are filmed: every one, none, or these frame numbers (a rehearsal's contact sheet). */
  grab?: 'all' | 'none' | number[];
  /** Draw the steps that are not filmed too (a preroll). false = one drawn frame per game second. */
  drawAll?: boolean;
  /** The recorder's local frame sink (http://127.0.0.1:<port>/frame): raw RGBA, bottom row first, POSTed in frame order. */
  sink?: string;
  /** Film the extra cameras (`cams add`) as well. */
  cams?: boolean;
  /** The text view at every frame number that is a multiple of this. */
  stateEvery?: number;
  /** Stop before the next step when a scene command replied "error…". */
  strict?: boolean;
  /** A preroll: give loading its real time (only while something loads). */
  pace?: boolean;
  /** Return after about this many real ms (default 1500). */
  budgetMs?: number;
}

export interface FilmRunResult {
  done: number;
  /** Of `done`: steps held by `wait loaded`. */
  held: number;
  states: { i: number; text: string }[];
  /** --strict: the scene command that failed (the loop stopped before the next step). */
  bad: FilmCommandRecord | null;
  /** A frame could not be read or delivered: the take is lost (the recorder films it again the classic way). */
  error: string | null;
  ms: number;
  /** Real ms slept for loading. */
  waitedMs: number;
  /** Pictures the recorder has confirmed so far. */
  sent: number;
}

/** Real ms by cause since the take began (both the classic loop and gca.film.run add to it). */
export interface FilmTiming {
  steps: number;
  drawn: number;
  grabbed: number;
  /** Physics + update of the film steps. */
  simMs: number;
  /** Drawing the main picture (CPU side: with a synchronous readback the GPU's share shows up in readMs). */
  renderMs: number;
  /** Extra cameras: their draws + readback starts. */
  camsMs: number;
  /** Reading pictures back from the GPU. */
  readMs: number;
  /** Classic loop: row flip + JPEG + base64 in the page. */
  encodeMs: number;
  /** Fast loop: handing raw frames to the recorder. */
  sendMs: number;
  /** Fast loop: waited for the GPU to finish a frame · for the recorder to take one. */
  gpuWaitMs: number;
  sinkWaitMs: number;
  /** Waiting for the offline sound of a step. */
  soundMs: number;
  /** Text views. */
  stateMs: number;
  /** Slept for loading. */
  paceMs: number;
  /** Fast loop: summed time from "frame drawn" to "GPU handed it over" (not a cost: it overlaps the next step). */
  gpuLagMs: number;
  /** Raw bytes handed to the recorder. */
  bytes: number;
}

export interface FilmDrainResult {
  sent: number;
  error: string | null;
  timing: FilmTiming;
}

export interface FilmingApi {
  /** FR-0029: what the fast loop can do in this build (run = its version, raw = raw frames to a sink). */
  caps(): { run: number; raw: boolean };
  /** FR-0029: play many film steps in the page; `state` = the text view. */
  run(o: FilmRunOptions, state: () => string): Promise<FilmRunResult>;
  /** FR-0029: after the last run(): every picture delivered. */
  drain(): Promise<FilmDrainResult>;
  /** FR-0029: real time by cause since the take began (reset = start over). */
  timing(reset?: boolean): FilmTiming;
  /** FR-0029: one classic film step / its sound, timed (gca.film.frame / advance). */
  step(dt: number, draw?: boolean): void;
  sound(): Promise<void> | null;
  /** FR-0029: the classic loop read a picture back (ms) and made its JPEG (ms). */
  grabbed(readMs: number, encodeMs: number): void;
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
