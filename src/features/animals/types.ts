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

/** C05 herd species (S03 farms ask for cow / pig / sheep / chicken / horse; B07 / W03 add wild ones). */
export type HerdSpecies = 'cow' | 'pig' | 'sheep' | 'chicken' | 'horse' | 'deer' | 'strider' | 'leaper' | 'ox';

/**
 * A herd request (S03 pens / pastures, B07 zones, W03 fauna). Area LOCAL at the call: a pen rectangle (centre, half
 * extents, yaw: calm animals keep inside; its fence is soft: stampedes break out) or a pasture circle (`radius`).
 */
export interface HerdSpawn {
  species: HerdSpecies;
  /** C05 spec alias of `species` (B07 / W03 callers). */
  kind?: HerdSpecies;
  count: number;
  center: THREE.Vector3;
  /** Pasture circle radius (m), when no rectangle is given. */
  radius?: number;
  /** Pen rectangle half extents (m) + yaw. */
  hx?: number;
  hz?: number;
  yaw?: number;
  /** Deterministic placement / looks. */
  seed?: number;
  /** S03: a chicken coop stands at this LOCAL point (C05's "coop burst" releases the flock when it is hit). */
  coop?: THREE.Vector3;
  /** Owner tag (stats, `animals list`). */
  owner?: string;
  /** B07 great crossing: a migration polyline (ABSOLUTE x, z pairs) the herd follows as a long column. */
  path?: ArrayLike<number>;
}

export interface HerdInfo {
  id: number;
  species: HerdSpecies;
  count: number;
  /** ABSOLUTE centroid. */
  ax: number;
  az: number;
  stampede: boolean;
  /** Animals in the air / ragdolled now. */
  flying: number;
  owner: string;
  wild: boolean;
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
  /** C05 herds: add a herd → id (0 = refused: budget, feature off), remove it on unload. */
  addHerd?(o: HerdSpawn): number;
  removeHerd?(id: number): void;
  /** Animals alive in a herd (0 when unknown). */
  herdCount?(id: number): number;
  /** Every herd now. */
  herds?(): HerdInfo[];
  /** Stampede the herds within `radius` of a LOCAL point, away from it. Returns the number of herds. */
  stampedeAt?(center: THREE.Vector3, radius: number): number;
  /** Throw the animals within `radius` of a LOCAL point outward at ~speed m/s (blasts do it by themselves). */
  launchAt?(center: THREE.Vector3, radius: number, speed: number): number;
  // T2 hook (T2-N07-b): wormhole gates. visit(prev, now, out) per animal (LOCAL); true = carried: points × out.m, + out.dv m/s.
  portalPass?(visit: (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, out: { m: THREE.Matrix4; dv: THREE.Vector3 }) => boolean, out: { m: THREE.Matrix4; dv: THREE.Vector3 }): number;
  // T4 hook (F07): tornado vortex. Animals within radius (horizontal) of (cx, cz) ask `field(x, y, z, vx, vy, vz, out)`
  // (LOCAL) for a velocity change (m/s, false = leave it): standing ones are launched with it, flying ones kicked.
  vortex?(cx: number, cz: number, radius: number, field: (x: number, y: number, z: number, vx: number, vy: number, vz: number, out: THREE.Vector3) => boolean): number;
  /** F02 shock front: animals in the horizontal annulus [inner, outer] of a LOCAL centre fly outward at dv m/s. */
  ringLaunch?(center: THREE.Vector3, inner: number, outer: number, dv: number): number;
  /**
   * A loose animal at any height: `pos` = LOCAL feet position, launched as a ragdoll (chickens tumble) at `vel` m/s;
   * it settles into a herd of 1 grazing where it lands. Returns the herd id (0 = refused: budget, feature off).
   * Remove it with removeHerd(id); herdPos(id) follows it in the air.
   */
  spawnLoose?(kind: HerdSpecies, pos: THREE.Vector3, vel: THREE.Vector3, o?: { owner?: string; seed?: number }): number;
  /** LOCAL position of a herd (its first animal, in the air too) into `out`; null when the herd is gone. */
  herdPos?(id: number, out: THREE.Vector3): THREE.Vector3 | null;
  // T2 hook (T2-N13-b): petrify. Herd animals within radius of a LOCAL point hold still (pose, mid-air tumble) in
  // the packed sRGB colour hex; unpetrify lets them go (shatter > 0 = thrown at ~shatter m/s). Any hit breaks the stone.
  // Birds in the radius turn to stone too and drop like rocks, shattering where they land (T5; unpetrify skips them).
  petrify?(center: THREE.Vector3, radius: number, hex: number): number;
  unpetrify?(center: THREE.Vector3, radius: number, shatter?: number): number;
  /** Animals in every herd. */
  readonly animals?: number;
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
    /** A herd started a stampede. position LOCAL (shared temp). */
    'animals.stampede': { position: THREE.Vector3; species: HerdSpecies; count: number };
    /** The player's car hit an animal at `speed` m/s (relative). position LOCAL (shared temp). */
    'animals.hit': { position: THREE.Vector3; species: HerdSpecies; speed: number };
    /** A chicken coop burst open. position LOCAL (shared temp). */
    'animals.coop': { position: THREE.Vector3 };
  }
}
