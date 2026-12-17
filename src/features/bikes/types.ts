import type * as THREE from 'three';

/**
 * V06 · Motorbikes & quads (feature `bikes`): public types. Bikes are V01 fleet vehicles (custom geometry through the
 * fleet batches, D01 damage, death) ridden in the new player mode 'bike' (generic input block + Q / E actions).
 * Coordinates LOCAL unless stated.
 */

export type BikeKind = 'sport' | 'scooter' | 'dirt' | 'cruiser' | 'quad';
export const BIKE_KINDS: readonly BikeKind[] = ['sport', 'scooter', 'dirt', 'cruiser', 'quad'];

export interface BikeStats {
  kind: BikeKind | null;
  speedKmh: number;
  airborne: boolean;
  /** Flips of the current jump (pitch + roll), and landed stunts this session. */
  flips: number;
  stunts: number;
  /** The rider is off the bike right now (ragdoll / waiting to get back on). */
  ejected: boolean;
  ejections: number;
  /** Longest rider flight this session (m from the bike to where he first hit the ground). */
  longestThrow: number;
  wheelieS: number;
}

export interface IBikes {
  /** The bike you ride now (mode 'bike'), else null. */
  readonly kind: BikeKind | null;
  /** Become a bike on the nearest road (the `bike <kind>` command). */
  become(kind: BikeKind): string;
  command(args: string[]): string;
  readonly stats: BikeStats;
}

declare module '../../game/contracts' {
  interface PlayerModes {
    /** V06: a motorbike or quad: generic block = throttle / steer, up = rear brake, boost = nitro, Q / E = wheelie / stoppie / flips. */
    bike: true;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    bikes: IBikes;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** V06: engine voice at 10 Hz (F11 audio): rpm 0..1 of the redline, throttle 0..1, nitro on. */
    'bikes.engine': { rpm: number; throttle: number; boost: boolean; kind: string };
    /** V06: the rider left the bike: 'crash' (impact / bad landing / loop-out), 'bail' (F at speed), 'explode'. */
    'bikes.eject': { position: THREE.Vector3; velocity: THREE.Vector3; reason: 'crash' | 'bail' | 'explode' | 'loop' | 'land' };
    /** V06: a landed flip (pitch flips back > 0 / fwd < 0, roll flips). */
    'bikes.flip': { position: THREE.Vector3; back: number; fwd: number; rolls: number; airTime: number };
  }
}
