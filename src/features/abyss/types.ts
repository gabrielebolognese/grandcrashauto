/**
 * T7-N04 · ABYSS: public types. Player mode 'sub' (Z00 PlayerModes: core's generic input block + touch move stick),
 * `ctx.features.abyss` (AbyssApi), events.
 */
import type * as THREE from 'three';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** T7-N04: at the helm of a submarine (W/S throttle bands, A/D rudder, Space / Ctrl dive planes, Shift flank). */
    sub: true;
  }
}

export type SubKind = 'marlin' | 'kraken';
export type SubCamMode = 'chase' | 'periscope' | 'torpedo' | 'wreck';
export type AbyssWeapon = 'torpedo' | 'wire' | 'silo' | 'decoy' | 'mine';

export interface AbyssApi {
  /** Become a submarine (Become handoff: dives under the nearest water within 3 km). Report text. */
  become(kind: SubKind, depth?: number): Promise<string>;
  /** Blow to the surface (normal surfacing, not the breach). */
  surface(): string;
  /** Hold a depth (m below the surface). */
  dive(depth: number): string;
  /** Fire a torpedo / missile at a target phrase or ship id ('#12'). */
  fire(kind: AbyssWeapon, words: string[]): string;
  /** A silo salvo of n (1 / 4 / 16) at ABSOLUTE (ax, az). */
  salvo(n: number, ax: number, az: number, nuke?: boolean): string;
  ping(): string;
  decoy(): string;
  info(): Record<string, unknown>;
  /** F11 hook (T7 hook in Audio.ts): the world low-pass cap while the camera is under water (20000 = off). */
  readonly muffleHz: number;
  /** The camera is under the water now (0..1 blend). */
  readonly under: number;
  /** SH02 board flow (T7 hook in ShipPlayer): F beside a surfaced sub (LOCAL point) → her helm. */
  boardNear?(p: THREE.Vector3): boolean;
  /** The BOARD prompt label when a surfaced sub is in reach of a LOCAL point (null = none). */
  boardLabel?(p: THREE.Vector3): string | null;
}

declare module '../../game/features' {
  interface FeatureMap {
    abyss: AbyssApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A torpedo broke a ship's back (LOCAL point under the keel). */
    'abyss.keelBreak': { shipId: string; position: THREE.Vector3; split: boolean };
    /** A silo missile left the water (LOCAL). */
    'abyss.launch': { position: THREE.Vector3; n: number };
    /** The player's sub breached the surface on an emergency blow (LOCAL bow point, vertical speed m/s). */
    'abyss.breach': { position: THREE.Vector3; speed: number };
    /** Active sonar ping (LOCAL). */
    'abyss.ping': { position: THREE.Vector3 };
  }
}
