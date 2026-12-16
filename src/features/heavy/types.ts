import type * as THREE from 'three';

/**
 * V04 · Heavy machines (feature `heavy`): public types. The tank, dozer, excavator and tractor are driven in the new
 * player mode 'machine' (skid steer on the generic input block); the mining truck and the 20 m monster truck are V01
 * defs driven like cars (mode 'car') with wheel crush. Coordinates LOCAL unless stated.
 */

export type MachineKind = 'tank' | 'dozer' | 'excavator' | 'tractor';
export type HeavyKind = MachineKind | 'miner' | 'behemoth';
export const MACHINE_KINDS: readonly MachineKind[] = ['tank', 'dozer', 'excavator', 'tractor'];
export const HEAVY_KINDS: readonly HeavyKind[] = ['tank', 'dozer', 'excavator', 'tractor', 'miner', 'behemoth'];

export interface IHeavy {
  /** The machine you drive now (mode 'machine'), else null. */
  readonly kind: MachineKind | null;
  /** Become a heavy machine at the nearest road (the `machine <kind>` command). */
  become(kind: HeavyKind): string;
  /** The `machine …` command. */
  command(args: string[]): string;
  readonly stats: { shells: number; penetrations: number; crushed: number; quakes: number; chunks: number };
}

declare module '../../game/contracts' {
  interface PlayerModes {
    /** V04: a tracked machine (tank, dozer, excavator, tractor): generic block = drive (skid steer) + look = aim. */
    machine: true;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    heavy: IHeavy;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** V04: the tank cannon fired (muzzle LOCAL, dir unit). */
    'heavy.fire': { position: THREE.Vector3; dir: THREE.Vector3 };
    /** V04: a shell punched through a building (entry / exit LOCAL). */
    'heavy.penetrate': { entry: THREE.Vector3; exit: THREE.Vector3; count: number };
    /** V04: a lowered plough cut a furrow from a to b (LOCAL), width m (S03 flattens crops). */
    'heavy.plough': { a: THREE.Vector3; b: THREE.Vector3; width: number };
    /** V04: something heavy crushed a vehicle (LOCAL). */
    'heavy.crush': { position: THREE.Vector3; load: number; what: 'fleet' | 'parked' | 'prop' };
    /** V04: a behemoth landing shook the ground (LOCAL, vertical impact speed m/s). */
    'heavy.quake': { position: THREE.Vector3; speed: number; radius: number };
  }
}
