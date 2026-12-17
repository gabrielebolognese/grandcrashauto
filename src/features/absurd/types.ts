import type * as THREE from 'three';
import type { SpecialHook } from '../fleet/types';
import type { AbsurdFx } from './AbsurdFx';
import type { AbsurdCar } from './defs';

/** V07 · what the absurd special hooks get from the feature system. */
export interface AbsurdHost {
  readonly fx: AbsurdFx;
  /** Seconds since the feature started (game time). */
  readonly time: number;
  /** Visual / physics scale of the driven generated vehicle (Become scale). */
  drivenScale(): number;
  /** HUD chip: icon, 0..1 ring (negative hides it), text. */
  meter(icon: string, frac: number, text: string): void;
  /** The chute tore: flapping shreds. */
  chuteTorn(): void;
  /** `absurd.<kind>` event for F11 / the director. */
  event(kind: string, value: number, position?: THREE.Vector3): void;
}

/** A driven toy's special hook + its stats for `absurd stats`. */
export interface ToyHook extends SpecialHook {
  readonly kind: AbsurdCar;
  stats(): Record<string, unknown>;
}
