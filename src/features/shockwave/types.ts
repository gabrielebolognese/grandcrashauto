import type * as THREE from 'three';
import type { FxKit } from '../../fx/kit';
import type { ShockTierName } from './config';

/**
 * F02 · Shockwaves: public API (`ctx.features.shockwave`, owner T8). LOCAL coordinates everywhere.
 * Callers: F01 `fx.blast` (medium+, it passes `inner` = its own damage reach so the core is not hit twice), legacy car /
 * plane explosions (Fx decorate), citydamage collapses (small), F04 meteors, F13 quakes, H07 orb, Y05 stomps.
 */
export interface ShockSpawn {
  /** LOCAL centre. */
  position: THREE.Vector3;
  /** Size class (default 'medium'). */
  tier?: ShockTierName;
  /** Override the tier's visual reach (m) / front speed (m/s) / push Δv at 10 % reach (m/s). */
  reach?: number;
  speed?: number;
  dv?: number;
  /** × everything the wave does (push, bend, damage, camera). Default 1. */
  strength?: number;
  /** Radius (m) the caller already damaged / pushed (F01's damage reach): no pushes or D01 annuli inside it. */
  inner?: number;
  /** 'blast' | 'agent' | 'spawn' | 'citydamage' | 'chaos.meteor' … */
  source?: string;
  /** Far above the ground (an air blast): no ground ring / dust wall, the shell + condensation ring only. */
  airOnly?: boolean;
  /** A pure air blast (no fireball): flash + boom + NPC reaction come from F02 itself. */
  pure?: boolean;
  /** D01 damage annuli (default: tier ≥ medium). */
  damage?: boolean;
}

export interface ShockWaveInfo {
  readonly id: number;
  readonly tier: ShockTierName;
  /** Current front radius / visual reach (m). */
  readonly r: number;
  readonly reach: number;
  readonly age: number;
}

export interface ShockwaveApi {
  /** Start a wave. Returns its id (0 = refused: bad position, feature off). */
  spawn(o: ShockSpawn): number;
  /** Speed (m/s) of a live wave whose centre is within 20 m of pos (null = none): NPC knock timing. */
  frontSpeedAt(pos: THREE.Vector3): number | null;
  /** Seconds from now until the front of the wave centred within 20 m of pos reaches distance d (null = none). */
  arrivalAt(pos: THREE.Vector3, d: number): number | null;
  /** Push Δv (m/s) at distance d of the wave centred within 20 m of pos (0 = none). */
  dvAt(pos: THREE.Vector3, d: number): number;
  /** Distance (m) inside which that wave knocks people down (0 = none). */
  knockReachAt(pos: THREE.Vector3): number;
  /** Streetlight multiplier at a LOCAL x/z (1 = lit, 0 = blinked off by a passing front / a power surge). */
  lampDim(x: number, z: number): number;
  /** H07: streetlights within r m of LOCAL x/z sag and stutter for `seconds` (real time), strength 0..1 (r 0 = stop). */
  surge?(x: number, z: number, r: number, seconds: number, strength: number): void;
  /** End every wave now (reset). */
  clear(): void;
  /** Live waves. */
  readonly live: number;
  readonly waves: readonly ShockWaveInfo[];
}

declare module '../../game/features' {
  interface FeatureMap {
    shockwave: ShockwaveApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** F02: a wave started (pure = an air blast without a fireball: Audio booms it). position LOCAL (shared temp). */
    'shockwave.spawned': { position: THREE.Vector3; tier: ShockTierName; reach: number; pure: boolean; id: number };
    /** F02: the front passed the camera (Audio: pressure duck). strength 0..1. */
    'shockwave.front': { strength: number; tier: ShockTierName; echo: boolean };
    /** F02: the front touched a parked car: its alarm starts (Audio delays it by distance). position LOCAL (shared temp). */
    'shockwave.alarm': { position: THREE.Vector3 };
  }
}

declare module '../../game/contracts' {
  interface IFx {
    /** F02: the particle kit (pools, scratch spawn, fx clock), null when the GPU particle path failed. */
    readonly particleKit?: FxKit | null;
    /** F02: dust colour (linear rgb) of the surface at a LOCAL x/z into out[o..o+2]. */
    dustColorAt?(x: number, z: number, out: number[] | Float32Array, o?: number): void;
  }
  interface INpcSystem {
    /** F02: a pure air blast (no fire, no legacy event): heads turn, people within the knock reach fall in order. */
    shock?(pos: THREE.Vector3, nominalRadius: number): void;
  }
}
