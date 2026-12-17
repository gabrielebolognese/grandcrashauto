import type * as THREE from 'three';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** Y06: operating a crane (generic block: move = slew / boom-or-trolley, up/down = cable, boost = pump). */
    crane: true;
  }
  interface GameContext {
    /** Y06 wrecking-ball cranes (src/features/cranes). */
    cranes?: ICranes;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    cranes: ICranes;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** The wrecking ball hit something (LOCAL contact, speed m/s, D01 impulse). */
    'cranes.hit': { position: THREE.Vector3; speed: number; impulse: number };
    /** The cable was cut (crawler) or a load released (tower). LOCAL. */
    'cranes.cut': { position: THREE.Vector3; speed: number; kind: 'ball' | 'load' };
  }
}

export type CraneKind = 'crawler' | 'tower';

export interface CraneSiteSpec {
  /** LOCAL ground centre of the lot. */
  position: THREE.Vector3;
  yaw: number;
  seed?: number;
  /** Lot size (m), default 60 × 45 (clamped). */
  w?: number;
  d?: number;
  name?: string;
}

export interface CraneSiteInfo {
  readonly id: number;
  readonly name: string;
  /** LOCAL, kept current across origin shifts. */
  readonly position: THREE.Vector3;
  readonly yaw: number;
}

export interface ICranes {
  /** S05 towns / anyone: a whole construction site (fence, skeleton, stacks, cabins, a tower + a crawler crane). */
  addSite(spec: CraneSiteSpec): number;
  removeSite(id: number): void;
  readonly sites: readonly CraneSiteInfo[];
}
