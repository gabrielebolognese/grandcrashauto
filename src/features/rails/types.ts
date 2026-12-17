import type * as THREE from 'three';

/**
 * R03 · Railways & trains (feature `rails`): public types.
 *
 * `IRails` is the contract R01 (T5, owner of the road/rail network) may implement as `ctx.rails` to stream real rail
 * lines with the network. Until it exists R03 runs its own demo line (the Lakeside Loop, src/features/rails/demoLine.ts)
 * and draws it itself; once `ctx.rails` exists, R03 drops its line + track mesh and runs trains on R01's lines.
 * Lines are ABSOLUTE (floating origin: never shifted); train positions are 1D arc lengths along a line.
 */
export interface RailLine {
  id: string;
  /** ABSOLUTE x,y,z every ~10 m (embankments / bridges / tunnels already in y). Closed lines do not repeat point 0. */
  points: Float64Array;
  length: number;
  closed: boolean;
  /** Arc-length ranges [s0, s1] on bridges / in tunnels, and level-crossing positions (s). */
  bridges: [number, number][];
  tunnels: [number, number][];
  crossings: number[];
  /** Display name (optional). */
  name?: string;
  /** R03-b: line speed for its ambient express (km/h) and its character (ambient consists, places). */
  speedKmh?: number;
  style?: 'loop' | 'highspeed' | 'mountain';
  /** T6-N04: an external open-ended line (Railbreaker's laid track): trains run off the end, no ambient spawns. */
  openEnd?: boolean;
}

export interface IRails {
  lines(): readonly RailLine[];
  /** Nearest line to ABSOLUTE (ax, az): arc length s and horizontal distance. */
  nearest(ax: number, az: number): { line: RailLine; s: number; dist: number } | null;
  /** Bumped whenever lines appear / disappear. */
  readonly version: number;
}

export type ConsistKind = 'freight' | 'passenger' | 'express' | 'container' | 'tanker';
export type WagonKind = 'loco' | 'boxcar' | 'tank' | 'flat' | 'hopper' | 'coach' | 'expressHead' | 'express' | 'container';

/** ctx.features.rails: what other features / the video maker can use. */
export interface IRailsFeature {
  /** Lines R03 runs trains on (R01's or the demo loop). */
  lines(): readonly RailLine[];
  /** The `train …` command. */
  command(args: string[]): string;
  /** Trains alive (count) and derailed ones. */
  readonly stats: { trains: number; cars: number; derails: number; dynamic: number; launched: number; horn: number };
  /** T6-N04: run a freight on an external open-ended line (`lead` m before its end); returns its 50 m broken flags. */
  addExternalLine?(line: RailLine, kmh: number, cars: number, lead: number): Uint8Array | null;
  removeExternalLine?(id: string): void;
  /** T6-N04: trains on a line (any state). */
  trainsOn?(id: string): number;
}

declare module '../../game/contracts' {
  interface PlayerModes {
    /** R03: driving a locomotive (generic block: moveY = throttle lever, up / grab = emergency brake). */
    train: true;
  }
  interface GameContext {
    /** R01 (T5) rail network, when it exists (see src/features/rails/types.ts). */
    rails?: IRails;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    rails: IRailsFeature;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** R03: a train left the rails (LOCAL position, speed m/s, cars involved). */
    'rails.derail': { position: THREE.Vector3; speed: number; cars: number };
    /** R03: a train horn starts / stops (LOCAL) — F11 can voice it with Doppler. */
    'rails.horn': { position: THREE.Vector3; on: boolean };
    /** R03: a train reaches a level crossing (LOCAL) — R04 traffic can stop there. */
    'rails.crossing': { position: THREE.Vector3 };
  }
}
