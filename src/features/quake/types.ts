import type * as THREE from 'three';
import type { SinkSize } from './config';

/**
 * F13 · Earthquakes & sinkholes: public API (`ctx.features.quake`). Coordinates LOCAL unless a field says ABSOLUTE.
 */

export type QuakePhase = 'p' | 's' | 'tail' | 'end';
export type SinkPhase = 'crack' | 'sag' | 'open' | 'closed';

export interface QuakeStart {
  magnitude: number;
  /** LOCAL epicentre (y ignored). */
  position: THREE.Vector3;
  /** Override the duration (s). */
  seconds?: number;
  /** An aftershock (no aftershocks / surprise of its own). */
  aftershock?: boolean;
  source?: string;
}

export interface QuakeApi {
  /** Start a quake; returns its id. */
  start(o: QuakeStart): number;
  /** Open a sinkhole at a LOCAL point; returns its id (−1 = refused: water, too many). */
  sinkhole(position: THREE.Vector3, size: SinkSize | number, source?: string): number;
  /** Every quake stops now (pits stay open; `clearPits` closes them). */
  stopAll(): number;
  clearPits(): number;
  /** Ground acceleration (g) at a LOCAL point right now (all quakes). */
  accelAt(x: number, z: number): number;
  status(): QuakeStatus;
}

export interface QuakeStatus {
  active: boolean;
  magnitude: number;
  /** Acceleration (g) at the camera. */
  a: number;
  phase: QuakePhase | null;
  bodies: number;
  collapsed: number;
  faults: number;
  geysers: number;
  sinkholes: { x: number; z: number; r: number; phase: SinkPhase; swallowed: number }[];
}

declare module '../../core/events' {
  interface GameEvents {
    /** F13: a quake changed phase (p = first tremor, s = the strong shaking, tail, end). position LOCAL (epicentre). */
    quake: { position: THREE.Vector3; magnitude: number; phase: QuakePhase };
    /** F13: a sinkhole changed phase (crack = it starts, sag, open = the collapse). position LOCAL. */
    sinkhole: { position: THREE.Vector3; radius: number; phase: SinkPhase };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    quake: QuakeApi;
  }
}
