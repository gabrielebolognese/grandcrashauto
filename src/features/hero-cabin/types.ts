/**
 * H06 · Hero inside planes (owner T8): public API. `ctx.features.heroCabin`. Kestrel boards a flying plane through a
 * window (or H05's punch through the roof), walks the cabin as the walker's hero mode (src/walk/Walker.ts), and leaves
 * it the loud way: smash out through the hull, burst up through the roof, rip a wing off from a window seat, take the
 * controls and shove the yoke, or blink out. Every exit hands the airframe to the sky first (G03 leave-behind), so the
 * plane flies on / breaks up as a sky plane (`traffic` lists it).
 */
export interface HeroCabinApi {
  /** Kestrel walks a plane cabin right now (the weapons' FIRE stays live for his fists: T8 hook in Weapons.ts). */
  readonly fists: boolean;
  /** He walks a cabin (walker hero mode) / sits at the controls of the plane he boarded. */
  readonly inside: boolean;
  readonly pilot: boolean;
  /** Sky plane id the F key would board now (hero mode, within range), -1 = none. */
  readonly candidate: number;
  /** Can this sky plane be boarded (real, intact, with a cabin)? */
  boardable(id: number): boolean;
  /**
   * Board sky plane `id` (the hero becomes its pilot-less passenger: the plane is yours, the hero walks the cabin).
   * `roof` (root space): he crashes in through the roof (H05 punch-through) instead of a window. Report text.
   */
  board(id: number, o?: { swoop?: boolean; roof?: { x: number; y: number; z: number } }): string;
  /** Out through the nearest wall / up through the roof / gone in a blink (hover = no plane speed: R). Report text. */
  smashOut(): string;
  burstUp(): string;
  blinkOut(hover?: boolean): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    heroCabin: HeroCabinApi;
  }
}
