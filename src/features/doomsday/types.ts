import type * as THREE from 'three';

/**
 * X06 · Doomsday weapons: public types (`ctx.features.doomsday`, owner T7). LOCAL coordinates unless stated otherwise.
 * Consumers: MissileSystem (every silo / map / `nuke …` nuke ends in `doomsday.nuke`), props (EMP streetlights read
 * `empDim`), any lane that wants a doomsday effect at a point (`fire(kind, at)`).
 */

export type DoomKind = 'nuke' | 'sunbreaker' | 'laser' | 'blackhole' | 'gravity' | 'freeze' | 'tornado';
export const DOOM_KINDS: readonly DoomKind[] = ['nuke', 'sunbreaker', 'laser', 'blackhole', 'gravity', 'freeze', 'tornado'];

export interface NukeOpts {
  /** 'nuke' = the full one (silo, nuke bomb, map); 'sunbreaker' = the handheld one. Default 'nuke'. */
  size?: 'nuke' | 'sunbreaker';
  /** Who asked ('missiles.nuke', 'doomsday.sunbreaker', 'agent'…). */
  source?: string;
  /** Height above the ground the blast goes off (an airburst > 0). Default: where it is. */
  air?: boolean;
}

export interface NukeLogEntry {
  /** ABSOLUTE centre. */
  ax: number;
  az: number;
  size: 'nuke' | 'sunbreaker';
  /** Game seconds since the flash. */
  age: number;
  /** Stage times (game s after the flash) that already ran. */
  stages: { name: string; t: number }[];
  /** Shock front speed (m/s) measured from the ring (F02) or our own annuli. */
  ringSpeed: number;
  annuli: number;
  fires: number;
  emp: number;
  skyHit: number;
}

export interface IDoomsday {
  /** A nuke at a LOCAL point (ground burst at the surface under it unless air). Returns its id. */
  nuke(pos: THREE.Vector3, o?: NukeOpts): number;
  /** Any doomsday effect at a LOCAL point (the laser sweeps from it along `heading` deg). Report text ("error: …"). */
  fire(kind: DoomKind, at: THREE.Vector3, o?: { heading?: number; name?: string; source?: string }): string;
  /** The orbital laser along an ABSOLUTE polyline (map / command). Report text. */
  laserPath(points: readonly { ax: number; az: number }[], name?: string): string;
  /** Streetlights (props): 0 inside a live EMP (blinking back at its end), 1 outside. LOCAL x, z. */
  empDim(x: number, z: number): number;
  /** Live EMP fields (0 = empDim is 1 everywhere: check it first). */
  readonly empLive: number;
  /** End every field (black hole / gravity / freeze / tornado / laser) now: bodies restored first. */
  endFields(): void;
}

declare module '../../game/features' {
  interface FeatureMap {
    doomsday: IDoomsday;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** X06: an electromagnetic pulse (nukes): lights and engines within radius die for `seconds`. position LOCAL. */
    emp: { position: THREE.Vector3; radius: number; seconds: number };
    /** X06: a doomsday effect started ('nuke' | 'sunbreaker' | 'laser' | 'blackhole' | 'gravity' | 'freeze' | 'tornado'). */
    'doomsday.started': { kind: DoomKind; position: THREE.Vector3; radius: number };
    /** X06: a frozen thing shattered (position LOCAL). */
    'doomsday.shatter': { position: THREE.Vector3; size: number };
    /** X06: the black hole burst, throwing `bodies` back out. */
    'doomsday.burst': { position: THREE.Vector3; bodies: number };
  }
}
