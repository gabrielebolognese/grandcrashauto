import type * as THREE from 'three';
import type { CanopyKit } from './Canopy';

export type SkyPhase = 'off' | 'freefall' | 'wingsuit' | 'canopy';

/** C07 public API: `ctx.features.skydive`. */
export interface SkydiveApi {
  readonly phase: SkyPhase;
  /** m/s while skydiving (0 otherwise), raised near the terrain: the wind sound reads it. */
  readonly windSpeed: number;
  readonly speed: number;
  readonly agl: number;
  /** F while falling (a plane again right here). True = handled. */
  interact(): boolean;
  /** X / pad SPECIAL1 under a canopy: cut it away (back to freefall). True = handled. */
  cutAway(): boolean;
  /** Space: freefall → wingsuit, wingsuit → chute. */
  primary(): boolean;
  /** Pull the chute (freefall / wingsuit). */
  pull(): boolean;
  /** C08: the shared canopy kit (ejected pilots' chutes use free slots; set() them every frame, alloc / free). */
  readonly canopies?: CanopyKit | null;
  /** C08 ejection: out of the plane (it flies on, empty), falling from pos at vel (LOCAL). */
  ejectTo?(pos: THREE.Vector3, vel: THREE.Vector3, yaw: number): boolean;
  /** T8-N09 dock seam: while set (freefall), the body follows this LOCAL pose (rewrite it every frame, null = let go). */
  docked?: { pos: THREE.Vector3; vel: THREE.Vector3; yaw: number } | null;
  /** T8-N09: asked first by interact() (F while falling); true = handled. */
  dockHook?: (() => boolean) | null;
}

declare module '../../core/events' {
  interface GameEvents {
    /** C07: exit / wingsuit / chute (deploy starts; the snap ~0.3 s later) / land (on the feet) / splat / cut / stall /
     *  missile (wingsuit into something) / plane (became a plane). who: 'player' | 'formation'. */
    'skydive.phase': { phase: 'exit' | 'wingsuit' | 'chute' | 'land' | 'splat' | 'cut' | 'stall' | 'missile' | 'plane'; position: THREE.Vector3; speed: number; who?: 'player' | 'formation' };
    /** C07: a wingsuit proximity pass ended (closest clearance m, speed m/s). */
    'skydive.pass': { distance: number; speed: number; position: THREE.Vector3 };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    skydive: SkydiveApi;
  }
}
