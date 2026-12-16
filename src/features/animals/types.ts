import type * as THREE from 'three';

/**
 * C05 · Animals: public API (`ctx.features.animals`, owner T5). LOCAL coordinates everywhere.
 * Birds slice (ASK-T8: F02 shockwaves knock flocks out of the sky): flocks of starlings (murmurations), gulls, geese
 * and pigeons, driven in the vertex shader. Herds (cows, horses, sheep…) come with the rest of C05.
 */
export type BirdKindName = 'starling' | 'gull' | 'goose' | 'pigeon';

export interface FlockSpawn {
  kind: BirdKindName;
  /** LOCAL position: x / z = flock centre; y = flight centre height (air flocks; default: ground + the kind's altitude). */
  position: THREE.Vector3;
  count?: number;
  /** Spread (m). */
  radius?: number;
  /** Starts on the ground (pigeons, gulls on a beach): takes off when something comes close. Default: pigeons. */
  ground?: boolean;
  /** Geese: formation heading (yaw, 0 = +Z). */
  heading?: number;
}

export interface FlockInfo {
  id: number;
  kind: BirdKindName;
  count: number;
  alive: number;
  /** ABSOLUTE x / z, y of the flock centre. */
  ax: number;
  az: number;
  y: number;
  grounded: boolean;
  ambient: boolean;
}

export interface AnimalsApi {
  /**
   * F02 / blasts: every bird within `radius` of `center` (LOCAL) is knocked out of the sky (tumbles and falls, bursts
   * outward when the strength is high, charred near a nuke), the rest of each hit flock scatters. strength 0..1 (the
   * front's strength there). Cheap when no flock is near: call it every fixed step with the growing front radius.
   * Returns the number of birds knocked by this call.
   */
  knockFlocks(center: THREE.Vector3, radius: number, strength: number): number;
  /** Startle flocks within radius (no birds hurt): they burst away from `center` and re-form; ground flocks take off.
   * Returns the number of flocks scattered. */
  scatterFlocks(center: THREE.Vector3, radius: number, strength?: number): number;
  /** Add a flock. Returns its id (0 = refused: budget, no free slot, feature off). */
  addFlock(o: FlockSpawn): number;
  removeFlock(id: number): boolean;
  /** Every flock now. */
  flocks(): FlockInfo[];
  /** Live birds (not knocked). */
  readonly birds: number;
}

declare module '../../game/features' {
  interface FeatureMap {
    animals: AnimalsApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** Birds knocked out of the sky (blast, shockwave, a plane or a car through a flock). position LOCAL (shared temp). */
    'animals.knock': { position: THREE.Vector3; count: number; source: string };
    /** A plane swallowed birds: engine (1-based) caught fire (0 = birds hit, no fire). position LOCAL (shared temp). */
    'animals.birdStrike': { position: THREE.Vector3; engine: number; sky: boolean };
    /** A flock burst into the air (threat, horn, blast). position LOCAL (shared temp). */
    'animals.scatter': { position: THREE.Vector3; count: number };
  }
}
