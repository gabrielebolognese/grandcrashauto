/**
 * T7-N09 · Searchlight (air raid): public types. Mode 'flak' (the flak gun playable: core's generic input block,
 * drag-to-look on phones), `ctx.features.searchlight` (SearchlightApi), events.
 */
import type * as THREE from 'three';

declare module '../../game/contracts' {
  interface PlayerModes {
    flak: true;
  }
}

export type RaidPhase = 'off' | 'sirens' | 'defences' | 'stream' | 'aftermath';

export interface RaidStartOpts {
  /** Turn the night on (env.setTime(23)) when it is day. */
  night?: boolean;
  /** Bombers per wave (else 6–15). */
  bombers?: number;
  /** Skip the 90 s build-up: lights on, balloons up, guns loaded, the first wave inbound now. */
  quick?: boolean;
  /** Which parts run (default all). */
  lights?: boolean;
  flak?: boolean;
  balloons?: boolean;
  stream?: boolean;
  /** N09-b night fighters: false = none, true = on even on phones, a number = that many pairs (default: config). */
  fighters?: boolean | number;
  name?: string;
}

export interface SearchlightApi {
  /** Start a raid on ABSOLUTE (ax, az) (default: where you are). Report text. */
  start(ax?: number, az?: number, o?: RaidStartOpts): string;
  /** End the raid: everything goes, the fires stay. Report text. */
  stop(): string;
  lights(on: boolean): string;
  flak(on: boolean): string;
  balloons(on: boolean): string;
  stream(on: boolean, size?: number): string;
  /** Cone a target ('player' | 'nearest' bomber), report text. */
  cone(target?: string): string;
  /** The nearest real plane flies into the nearest cable. */
  cutNearest(): string;
  /** N09-b: Places ▸ a city ▸ Air raid here (ABSOLUTE; teleports you there first when far). Report text. */
  raidPlace(ax: number, az: number, name: string, placeId?: string): string;
  /** N09-b: night fighter pairs on (n pairs) / off. Report text. */
  fighters(on: boolean, pairs?: number): string;
  /** Shoot n balloons (falling cables). */
  shootBalloons(n?: number): string;
  readonly active: boolean;
  readonly phase: RaidPhase;
  info(): Record<string, unknown>;
}

declare module '../../game/features' {
  interface FeatureMap {
    searchlight: SearchlightApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** The raid changed phase (start = 'sirens', end = 'off'). ABSOLUTE centre. */
    'searchlight.phase': { phase: RaidPhase; ax: number; az: number };
    /** A wing (or a rotor) met a balloon cable. LOCAL point (reused vector: copy to keep). */
    'searchlight.cut': { position: THREE.Vector3; player: boolean; what: 'wing' | 'rotor' | 'snap' };
    /** A light coned something / the player. */
    'searchlight.coned': { player: boolean; lights: number };
  }
}
