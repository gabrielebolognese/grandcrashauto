import type * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { CarVisual } from '../game/contracts';
import type { GenPhysicsDef } from './tuning';

/**
 * T6-N15 · The seam between PlayerVehicle and Junkworks (src/features/junkworks). A CarBuild with `junk` is not a
 * hero car: `JUNK_HOOK.make(junk)` builds its visual (merged parts + instanced wheels, one chassis box per part in
 * `dims.colliders`) and physics def (any wheel count, per-wheel roles); PlayerVehicle drives it through its
 * generated-vehicle path and calls the host back at the moments only Junkworks knows how to handle.
 */
export interface JunkHost {
  readonly visual: CarVisual;
  readonly def: GenPhysicsDef;
  /** The vehicle is built: its chassis body and one collider per `dims.colliders` box (same order). */
  attached(body: RAPIER.RigidBody, colliders: RAPIER.Collider[]): void;
  /** X: true = handled (the exploded view runs and calls vehicle.explode() itself later). */
  explode(): boolean;
  /** R / reset: every part back on (called after the vehicle repaired its own state). */
  repair(): void;
  /** Raycast wheel i leaves the car (a hard hit, a blast, the explosion): Junkworks throws the real wheel part. */
  wheelOff(i: number, velocity: THREE.Vector3 | null): void;
  /** The vehicle is going away (despawn / a new body). */
  despawn(): void;
}

export const JUNK_HOOK: {
  make: ((junk: unknown) => JunkHost | null) | null;
  /** T6-N15-b: the driven machine's gun / turret parts are the car's gun mounts (X03's hood pair stays folded away) */
  ownsGuns: boolean;
} = { make: null, ownsGuns: false };
