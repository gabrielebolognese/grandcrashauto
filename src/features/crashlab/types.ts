import type * as THREE from 'three';

/** T6-N02 · Crash Lab public API (ctx.features.crashlab / ctx.crashlab). */
/** 'world' = nothing built at the face: the portable rail (`lab here`) fires into whatever stands ahead. */
export type LabTarget = 'block' | 'glass' | 'bus' | 'stack' | 'tower' | 'headon' | 'world';
export const LAB_TARGETS: LabTarget[] = ['block', 'glass', 'bus', 'stack', 'tower', 'headon'];
export type LabDummies = 0 | 2 | 4 | 20;

export interface LabReport {
  n: number;
  payload: string;
  target: LabTarget;
  kmh: number;
  peakG: number;
  mj: number;
  massT: number;
  parts: number;
  panes: number;
  dummies: number;
  thrown: number;
  furthest: number;
  mach: boolean;
  broke: boolean;
}

export interface ICrashLab {
  /** The main site (ABSOLUTE rail start + heading), null until surveyed. */
  readonly site: { ax: number; az: number; yaw: number } | null;
  readonly armed: boolean;
  readonly firing: boolean;
  speedKmh: number;
  target: LabTarget;
  dummies: LabDummies;
  readonly last: LabReport | null;
  go(): string;
  here(): string;
  fire(): string;
  abort(): void;
  reset(): void;
  next(): string;
  command(args: string[]): string;
}

declare module '../../core/events' {
  interface GameEvents {
    /** The sled fired (LOCAL start, target, km/h). */
    'crashlab.fire': { position: THREE.Vector3; target: LabTarget; kmh: number };
    /** Contact (LOCAL point, km/h, MJ). */
    'crashlab.impact': { position: THREE.Vector3; kmh: number; mj: number; target: LabTarget };
    /** The results card. */
    'crashlab.report': { report: LabReport };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    crashlab: ICrashLab;
  }
}

declare module '../../game/contracts' {
  interface GameContext {
    /** T6-N02 Crash Lab (src/features/crashlab). */
    crashlab?: ICrashLab;
  }
}
