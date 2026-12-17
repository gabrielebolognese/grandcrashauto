import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { ParkSound } from './sound';

/** What a park gets from the feature system. */
export interface ParkHost {
  readonly ctx: GameContext;
  readonly sound: ParkSound | null;
  /** Focus (controlled thing / camera) this frame, LOCAL. */
  readonly focus: THREE.Vector3;
  /** Ragdoll budget across all parks: may launch one more now? */
  takeRagdoll(): boolean;
  noteRagdoll(id: number): void;
  /** A big moment near the camera (toast + slow-mo breath). */
  moment(text: string, slow: number, at: THREE.Vector3): void;
}

/** One ride / attraction of a park (coaster, wheel, tower, carousel, mascots, stalls). */
export interface Ride {
  /** Geometries + instance reservations (before the parts batch exists); a generator yields between slices. */
  prepare(): void | Generator<void, void, void>;
  /** Instances, D01 / D03 registration (after the parts batch exists). */
  place(): void;
  update(dt: number): void;
  /** Colliders / bodies on (near) or off (far). */
  physics(on: boolean): void;
  /** Back to new (park reset, D01 restore near the park). */
  restore(): void;
  dispose(): void;
}
