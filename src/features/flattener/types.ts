import type * as THREE from 'three';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** T6-N10 Flattener / Tamper road rollers (generic block). */
    roller: true;
  }
  interface GameContext {
    /** T6-N10 Flattener (src/features/flattener). */
    flattener?: IFlattener;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    flattener: IFlattener;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** Something went under a drum (LOCAL position). */
    'flattener.crush': { position: THREE.Vector3; kind: FlattenKind; mass: number };
    /** The Flattener's drum came off its yoke. */
    'flattener.uncouple': { position: THREE.Vector3 };
    /** A runaway drum hit a building (speed m/s). */
    'flattener.runawayHit': { position: THREE.Vector3; speed: number };
  }
}

export type FlattenKind = 'car' | 'truck' | 'building' | 'prop' | 'tree' | 'player';
export type RollerSize = 'tamper' | 'mega';
export type RollerCam = 'chase' | 'drum' | 'rear' | 'top';

export interface FlattenerStats {
  mode: RollerSize | null;
  speed: number;
  drum: 'coupled' | 'rolling' | 'rest';
  drumSpeed: number;
  stickers: number;
  flattened: { cars: number; buildings: number; props: number };
  pancaked: boolean;
  ai: number;
  flutter: number;
}

export interface IFlattener {
  /** A machine at pose (LOCAL; default ahead of the player). ai = it drives forward on its own. */
  spawn(kind: RollerSize, pose?: { position: THREE.Vector3; yaw: number } | null, ai?: boolean): boolean;
  /** The player car pancaked / pumped back up. */
  pancake(on: boolean): void;
  readonly pancaked: boolean;
  /** Fluttering sheets from the stickers within r of center (LOCAL). Returns how many peeled. */
  peel(center: THREE.Vector3, r: number, dir?: THREE.Vector3 | null): number;
  clear(): void;
  readonly stats: FlattenerStats;
  command(args: string[]): string;
}
