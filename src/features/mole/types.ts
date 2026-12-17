import type * as THREE from 'three';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** T6-N08: driving the Mole tunnel-boring machine (generic block: moveY thrust, moveX steer, up / down pitch, boost overdrive). */
    mole: true;
  }
  interface GameContext {
    /** T6-N08 Mole tunnel-boring machine (src/features/mole). */
    mole?: IMole;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    mole: IMole;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A crack line opened on the surface above the Mole (LOCAL point, strength 0..2). */
    'mole.crack': { position: THREE.Vector3; strength: number };
    /** The Mole burst out of the ground (LOCAL portal centre). */
    'mole.breakout': { position: THREE.Vector3 };
    /** Blast ring / explode: a sinkhole opened (LOCAL, radius). */
    'mole.blast': { position: THREE.Vector3; radius: number; huge: boolean };
    /** The Mole went back under (LOCAL portal centre). */
    'mole.dive': { position: THREE.Vector3 };
  }
}

export type MoleCam = 'bore' | 'xray' | 'surface' | 'head';
export const MOLE_CAMS: readonly MoleCam[] = ['bore', 'xray', 'surface', 'head'];

export interface MoleStats {
  active: boolean;
  depth: number;
  speedKmh: number;
  boredM: number;
  cracks: number;
  manholes: number;
  geysers: number;
  toppled: number;
  hopped: number;
  portals: number;
  rings: number;
  xray: boolean;
  surfaced: boolean;
  cam: MoleCam;
  overdrive: boolean;
}

export interface IMole {
  readonly active: boolean;
  /** Put the Mole underground at a LOCAL point (default: under what you control), depth m below the ground. */
  spawn(at?: THREE.Vector3 | null, depth?: number, yaw?: number): void;
  /** Autopilot thrust −1..1 (null = hand back to the stick). */
  thrust(v: number | null): void;
  /** Autopilot steer −1..1 (+ = right) for `secs` (0 = hold). */
  steer(v: number, secs?: number): void;
  /** Target pitch in degrees (−30 dive … +30 climb). */
  pitchTo(deg: number): void;
  breakout(): void;
  blast(): string;
  xray(on: boolean): void;
  /** Fill every tunnel: rings, portals and the path go. */
  fill(): void;
  readonly stats: MoleStats;
  command(args: string[]): string;
}
