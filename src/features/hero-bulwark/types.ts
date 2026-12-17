import type * as THREE from 'three';
import type { DamageInput } from '../damage/types';

/** T8-N10 · Bulwark phases: idle → grow → hold → inhale → (burst | shatter) → fade → idle; drop → fade. */
export type DomePhase = 'idle' | 'grow' | 'hold' | 'inhale' | 'fade';

/** The public API (`ctx.features.heroBulwark`). LOCAL coordinates. */
export interface BulwarkApi {
  /** A dome stands (any phase but idle / fade): the D01 / lightning hooks ask this first. */
  readonly up: boolean;
  readonly phase: DomePhase;
  /** LOCAL centre and radius (m). */
  readonly center: THREE.Vector3;
  readonly radius: number;
  /** Raise it round the hero now (r m, default by form; it stays until release / drop). */
  raise(o?: { r?: number; form?: string }): string;
  /** Throw it round a LOCAL point / the crosshair (null) instead: the cage. */
  cage(target: THREE.Vector3 | null, r?: number): string;
  /** Throw everything caught back out (inhale → burst). */
  release(): string;
  /** Let it fade (nothing thrown back: what it holds falls). */
  drop(): string;
  /** 0..1 */
  integrity(): number;
  /** Is a LOCAL point inside the shell? */
  inside(p: THREE.Vector3): boolean;
  /** D01 hook: a hit crossing the shell → a copy whose targets on the far side are skipped (else the same input). */
  clip(input: DamageInput): DamageInput;
  /** E03 hook: a bolt ending inside the dome → moved onto the shell (true). */
  bolt(p: THREE.Vector3): boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    /** T8-N10 Bulwark (the ki dome). */
    heroBulwark: BulwarkApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T8-N10: a Bulwark beat (raise / full / hit / cage / inhale / burst / shatter / drop / lastStand). LOCAL, shared temp. */
    'heroBulwark.event': { kind: string; position: THREE.Vector3; r: number; integrity: number; caught: number };
  }
}
