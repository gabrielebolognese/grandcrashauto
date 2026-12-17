/**
 * T7-N06 · Gyre gunship: public types. Mode 'gyre' (Z00 PlayerModes: core's generic input block, the touch move stick
 * is hidden), `ctx.features.gyre` (GyreApi), events.
 */
import type * as THREE from 'three';

declare module '../../game/contracts' {
  interface PlayerModes {
    gyre: true;
  }
}

export type GyreGun = 'gatling' | 'cannon' | 'howitzer';
export type GyreView = 'sensor' | 'outside' | 'wing' | 'ground';
export type ThermalMode = 'white' | 'black' | 'off';

export interface GyreApi {
  /** Become the gunship orbiting ABSOLUTE (ax, az) (default: where you are). Report text. */
  become(at?: { x: number; z: number }, alt?: number, r?: number): Promise<string>;
  /** Move the orbit (ABSOLUTE centre, height above the centre's ground, radius). Report text. */
  orbit(ax: number, az: number, alt?: number, r?: number): string;
  /** Pylon lock on a target phrase ('nearest train', a place…) or 'off'. Report text. */
  lock(words: string[]): string;
  thermal(mode: ThermalMode): string;
  /** Aim at a phrase and fire n rounds of a gun ('gatling' | 'cannon' | 'howitzer'). Report text. */
  fire(gun: GyreGun, words: string[], n?: number): string;
  /** An AI gunship orbiting ABSOLUTE (ax, az). Report text. */
  ai(ax: number, az: number): string;
  info(): Record<string, unknown>;
  /** The player gunship's plane root (null while not flying it). */
  readonly root: THREE.Object3D | null;
}

declare module '../../game/features' {
  interface FeatureMap {
    gyre: GyreApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A Gyre round left a gun port (LOCAL, reused vectors: copy to keep). */
    'gyre.fired': { gun: GyreGun; position: THREE.Vector3; ai: boolean };
    /** The long fall started (two engines out) / the gunship hit the ground. */
    'gyre.fall': { phase: 'start' | 'impact'; position: THREE.Vector3 };
  }
}
