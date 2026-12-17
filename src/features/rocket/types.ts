import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Clouds } from './Clouds';
import type { DebrisRain } from './Debris';
import type { LaunchSite } from './Site';

/** Shared geometry / materials of every site (built once at init, never disposed while the feature lives). */
export interface RocketKit {
  material: THREE.Material;
  complex: THREE.BufferGeometry;
  /** stage1, stage2, stage3, crawler, arm, tower section, hall section (BatchedMesh geometry order). */
  batchGeos: THREE.BufferGeometry[];
  plume: { geo: THREE.BufferGeometry; mat: THREE.ShaderMaterial };
}

/** What a LaunchSite needs from the feature system. */
export interface RocketHost {
  readonly ctx: GameContext;
  readonly clouds: Clouds;
  readonly debris: DebrisRain;
  readonly lowQ: boolean;
  onLiftoff(s: LaunchSite): void;
  onExplode(s: LaunchSite, where: 'pad' | 'air', p: THREE.Vector3): void;
  /** Staggered secondary blasts (site frame points, game-time delays). */
  secondary(s: LaunchSite, list: { at: number; x: number; y: number; z: number; r: number }[]): void;
  /** Run fn after `s` s of game time (one-shot moments only). */
  later(s: number, fn: () => void): void;
}

declare module '../../core/events' {
  interface GameEvents {
    /** S12: engines lit on the pad (LOCAL position): F11 rumble, F03 director cam. */
    rocketIgnition: { position: THREE.Vector3; site: string };
    /** S12: a rocket exploded (LOCAL): 'pad' = the pad apocalypse, 'air' = mid-air breakup, 'stage' = a stage crashed. */
    rocketExplode: { position: THREE.Vector3; radius: number; site: string; where: 'pad' | 'air' | 'stage' };
    /** S12: lift-off (LOCAL pad position). */
    rocketLiftoff: { position: THREE.Vector3; site: string };
  }
}

export {};
