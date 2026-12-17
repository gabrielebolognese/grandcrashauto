import type * as THREE from 'three';

/**
 * T6-N04 · Railbreaker public types: the player mode, `ctx.features.railbreaker`, events.
 */

export type BreakerPreset = 'freight' | 'tankers' | 'cars' | 'monster';
export type BreakerCam = 'chase' | 'gantry' | 'side' | 'tail';

export interface IRailbreaker {
  /** Put the Railbreaker at LOCAL `at` heading `yaw` (default: in front of the camera), returns a report. */
  spawn(at?: THREE.Vector3, yaw?: number): string;
  cut(on: boolean): void;
  /** Agent / autopilot input: steer −1..1 (+ = right), throttle 0..1. */
  steer(v: number): void;
  throttle(v: number): void;
  preset(id: BreakerPreset): string;
  lift(): string;
  ghost(): string;
  command(args: string[]): string;
  readonly stats: {
    speedKmh: number;
    laidKm: number;
    wagons: number;
    derailed: number;
    tankersBlown: number;
    cut: boolean;
    ghostTrains: number;
  };
}

declare module '../../game/contracts' {
  interface PlayerModes {
    /** T6-N04: driving the Railbreaker (generic block: moveX = gantry steer, moveY = throttle, boost = overdrive, up = CUT). */
    breaker: true;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    railbreaker: IRailbreaker;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T6-N04: wagons left the laid track (LOCAL position, speed m/s, how many at once, cause). */
    'railbreaker.derail': { position: THREE.Vector3; speed: number; cars: number; cause: string };
    /** T6-N04: a laid line passed a kilometre mark (km laid this session). */
    'railbreaker.lay': { km: number };
    /** T6-N04: CUT engaged / released. */
    'railbreaker.cut': { on: boolean };
    /** T6-N04: a tank wagon ruptured (LOCAL). */
    'railbreaker.tanker': { position: THREE.Vector3; index: number };
  }
}
