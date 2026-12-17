import type * as THREE from 'three';
import type { MeteorSize } from './config';

/** F04 events (spec names, not namespaced: F08 slow-mo, F09 water, F11 sound, F12 replay, E04 tsunami listen). */
declare module '../../core/events' {
  interface GameEvents {
    /** A meteor was called: it lands at `position` (LOCAL) in `eta` s (game time). `from` = where it appears. */
    meteorIncoming: { id: number; position: THREE.Vector3; from: THREE.Vector3; eta: number; size: MeteorSize; source: string };
    /** A meteor (or an airburst fragment) hit. energy in J (½mv²). onWater: E04 raises a tsunami for giant+. radius = crater radius (m, F03 framing). */
    meteorImpact: { id: number; position: THREE.Vector3; size: MeteorSize; energy: number; onWater: boolean; source: string; fragment: boolean; radius: number };
    /**
     * Meteor sounds through the Audio T4 hook until F11 owns them: 'roar' (centred, rises for `seconds`, cut at the
     * impact), 'boom' (sonic boom double crack, distance-delayed), 'airburst' (a high bang).
     */
    'meteors.sfx': { kind: 'roar' | 'boom' | 'airburst'; position: THREE.Vector3; seconds: number; gain: number; big: number; radius: number };
  }
}

export interface DropOptions {
  /** LOCAL target point. y: the ground / water there is used unless `air` (a point in the sky: planes). */
  target: THREE.Vector3;
  size?: MeteorSize;
  /** Compass heading the rock comes FROM (deg, 0 = north, 90 = east). Default: random, in front of the camera. */
  from?: number;
  /** Entry elevation (deg above the horizon). Default random 25–60. */
  angle?: number;
  /** Seconds to impact. Default: the size's flight time. */
  eta?: number;
  /** Airburst at 2 km: true / false / 'auto' (= breakupChance for big+). Default 'auto'. */
  breakup?: boolean | 'auto';
  /** The target is a point in the air (keep target.y): it flies through and on to the ground. */
  air?: boolean;
  /** Aim at this sky plane (its position at the impact time, corrected on the way). */
  skyPlaneId?: number;
  /** Aim at the player's plane. */
  playerPlane?: boolean;
  /** Hunt the player on the ground (car / on foot / hero): it leads you and re-aims until 2 s before impact. */
  homing?: boolean;
  /** Who asked: 'command' | 'spawn' | 'shower' | 'chaos' | 'api' … */
  source?: string;
}

export interface ShowerOptions {
  /** LOCAL centre; null / absent = follows the player. */
  center?: THREE.Vector3 | null;
  radius?: number;
  count?: number;
  seconds?: number;
  /** Share of big meteors (0..1). */
  bigShare?: number;
  /** Extra share of giant ones (0..1, default 0). */
  giantShare?: number;
}

export interface FlyingInfo {
  id: number;
  size: MeteorSize;
  /** Seconds to the planned impact (game time). */
  eta: number;
  /** ABSOLUTE x / z of where it is now, altitude above the ground. */
  x: number;
  z: number;
  agl: number;
  /** ABSOLUTE impact point. */
  tx: number;
  tz: number;
  fragment: boolean;
  /** It is hunting the player (meteor … on me). */
  homing: boolean;
}

export interface MeteorsStatus {
  flying: FlyingInfo[];
  impacts: number;
  ejecta: number;
  shower: { on: boolean; left: number; total: number; radius: number; follow: boolean } | null;
  last: { size: MeteorSize; x: number; z: number; onWater: boolean; what: string; t: number } | null;
  airbursts: number;
  planesHit: number;
  /** The impact-winter sky (seconds left, weight) or null. */
  winter: { left: number; weight: number } | null;
}

/** Public API: ctx.features.meteors (F06 chaos, E09 moonfall, F16 bolides, E08 apocalypse use it). */
export interface MeteorsApi {
  /** Call a rock onto `target`. Returns its id (0 = refused: pool full / bad point). */
  drop(o: DropOptions): number;
  /** Rain meteors over an area (replaces a running shower). */
  shower(o?: ShowerOptions): void;
  stopShower(): void;
  /** Cancel every flying meteor, fragment and pending ejecta (R does this). */
  cancelAll(): void;
  cancel(id: number): void;
  readonly showering: boolean;
  readonly flyingCount: number;
  status(): MeteorsStatus;
  /** Live meteor position (LOCAL) by id, or null once it landed. */
  positionOf(id: number): THREE.Vector3 | null;
  /** T2 hook (T2-N07-b): a wormhole carried rock `id`: free flight from pos (LOCAL) at vel m/s, same id. False = gone. */
  redirect?(id: number, pos: THREE.Vector3, vel: THREE.Vector3): boolean;
  /** T8 hook (T8-N10): every flying rock that is not held (LOCAL live vectors: copy what you keep). */
  forEachLive?(fn: (id: number, pos: THREE.Vector3, vel: THREE.Vector3, r: number, size: string) => void): void;
  /** T8 hook (T8-N10): hold rock `id` still at pos (LOCAL) in a ki dome's shell; null = let it fly on. redirect() throws it. */
  hold?(id: number, pos: THREE.Vector3 | null): boolean;
  /**
   * The impact winter (W07 `impactWinter` sky: ash lid, dim orange sun, ash fall, the wind drops) for `seconds` at
   * `weight` 0..1 (default 1); seconds ≤ 0 clears it. Big impacts start it by themselves; E08's aftermath, E09.
   */
  winter(seconds: number, weight?: number): void;
}

declare module '../../game/features' {
  interface FeatureMap {
    meteors: MeteorsApi;
  }
}
