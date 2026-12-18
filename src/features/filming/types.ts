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

export interface FilmingApi {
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
  /** Seeded Math.random for this page (null = the browser's own again). Returns the seed. */
  seed(n: number | null): number | null;
}

declare module '../../game/features' {
  interface FeatureMap {
    filming: FilmingApi;
  }
}
