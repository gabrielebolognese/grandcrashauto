import type * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';

/**
 * P05 · helicopters: public types. Mode 'heli' (Z00 PlayerModes), `ctx.features.heli` (HeliApi), events.
 */

export type HeliTypeId = 'mantis' | 'atlas' | 'skyline';
export const HELI_TYPES: readonly HeliTypeId[] = ['mantis', 'atlas', 'skyline'];

/** Damageable parts (index = part id in the model's aFx.w and in the HP table). */
export const PART = { cabin: 0, engine: 1, tailBoom: 2, mainRotor: 3, tailRotor: 4, stubL: 5, stubR: 6, gear: 7, ramp: 8, turret: 9 } as const;
export type HeliPart = keyof typeof PART;
export const PART_NAMES: readonly HeliPart[] = ['cabin', 'engine', 'tailBoom', 'mainRotor', 'tailRotor', 'stubL', 'stubR', 'gear', 'ramp', 'turret'];

export interface HeliSpec {
  name: string;
  kind: string;
  icon: string;
  mass: number;
  /** main rotor diameter (m) */
  rotorD: number;
  topKmh: number;
  cruiseKmh: number;
  dashKmh: number;
  maxPitchDeg: number;
  maxRollDeg: number;
  yawRateDeg: number;
  /** climb / descent rate (m/s) with UP / DOWN held (assist) */
  climb: number;
  descend: number;
  /** crash explosion radius (m) */
  blastR: number;
  /** part HP (cabin, engine, tailBoom, mainRotor, tailRotor, stubs) */
  hp: { mainRotor: number; tailRotor: number; tailBoom: number; cabin: number; engine: number; stub: number };
  /** rotor revolutions per second at 100 % */
  rotorHz: number;
}

export interface HeliInfo {
  id: number;
  type: HeliTypeId;
  player: boolean;
  /** LOCAL */
  position: THREE.Vector3;
  speedKmh: number;
  agl: number;
  rpm: number;
  state: 'flying' | 'landed' | 'parked' | 'hover' | 'spinout' | 'autorotation' | 'crashed';
}

export interface HeliApi {
  /** Become a helicopter here (G03): `heli.<type>`. */
  readonly types: readonly HeliTypeId[];
  /** The player's heli (null = not flying one). */
  readonly player: HeliInfo | null;
  list(): HeliInfo[];
  /** Direct part damage of the player's heli (or heli #id). */
  damageHeli(part: HeliPart, amount: number, id?: number): boolean;
  /** F near a parked / hovering heli: take it (from 'foot' or 'car'). */
  boardFrom(from: 'foot' | 'car'): boolean;
  /**
   * Sling-load hook point of the player's heli (Y08 magnet, winches, tow cables), null while not flying one or
   * once it crashed / lost its blades / has no body. The SAME object is returned every call (refreshed on read,
   * no allocation): read it at use time, don't keep it across frames.
   */
  readonly active: HeliHook | null;
  /**
   * The flying-blade pool (P05 Blades): one blade from `hub` (LOCAL) along unit `dir`, `len` m, launched with `vel`,
   * spinning about `axis` at `spin` rad/s; it slices what it crosses for 2 s. Used by the Halcyon's torn fan pods.
   */
  readonly blades?: { spawn(hub: THREE.Vector3, dir: THREE.Vector3, len: number, chord: number, vel: THREE.Vector3, axis: THREE.Vector3, spin: number): void };
}

/** Stable hook API of the player's heli (`ctx.features.heli.active`). */
export interface HeliHook {
  /** heli id (changes when the player swaps helis: re-attach joints then) */
  readonly id: number;
  readonly type: HeliTypeId;
  /** the airframe's Rapier body (attach joints here) */
  readonly body: RAPIER_T.RigidBody;
  /** hook point in the body's LOCAL frame (under the belly, centre line) */
  readonly hookLocal: THREE.Vector3;
  /** airframe mass (kg) */
  readonly mass: number;
  /** LOCAL world velocity (m/s, last fixed step) */
  readonly vel: THREE.Vector3;
  /** yaw (rad, 0 = +Z) */
  readonly heading: number;
  /** interpolated visual root (render pose: draw cables from here) */
  readonly root: THREE.Object3D;
  /** teleport the heli (LOCAL position, yaw, velocity) */
  place(pos: THREE.Vector3, yaw: number, vel: THREE.Vector3): void;
}

declare module '../../game/contracts' {
  interface PlayerModes {
    heli: true;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    heli: HeliApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A heli crashed (exploded). position LOCAL. */
    'heli.crash': { id: number; type: HeliTypeId; position: THREE.Vector3; player: boolean };
    /** The main rotor hit something: the blades shear off. */
    'heli.bladeStrike': { id: number; type: HeliTypeId; position: THREE.Vector3; player: boolean };
    /** Tail rotor / boom lost: the spin-out starts. */
    'heli.spinOut': { id: number; type: HeliTypeId; player: boolean };
    /** A part was destroyed. */
    'heli.partLost': { id: number; part: HeliPart; player: boolean };
  }
}
