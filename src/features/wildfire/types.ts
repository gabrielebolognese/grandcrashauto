import type * as THREE from 'three';

/**
 * D05 · Wildfire: fire that spreads (OPTIONAL `ctx.fire`, consumers call `ctx.fire?.ignite(...)`). Coordinates LOCAL.
 * A sparse 16 m grid (ABSOLUTE cell keys) burns downwind / uphill through forests, fields and grass, stops at roads,
 * rivers and rain, leaves black scars and charred trees, and damages what stands in it through D01 'fire'.
 */
export interface IFireSpread {
  /** Light every burnable cell within `radius` m of a LOCAL point (at least the cell under it). intensity 0..1 = head start. */
  ignite(pos: THREE.Vector3, radius: number, intensity?: number): void;
  /** Put out every burning cell within `radius` m of a LOCAL point (they stay burnt: no re-ignition). */
  extinguish(pos: THREE.Vector3, radius: number): void;
  /** Fire intensity 0..1 at a LOCAL point (0 = not burning). */
  at(x: number, z: number): number;
  /** FR-0021: the 16 m cell at an ABSOLUTE point lies under lava: its burn scar goes, and none is drawn there later. */
  bury?(ax: number, az: number): void;
  /** Forget every buried cell (the lava is gone). */
  unbury?(): void;
  readonly stats: { burning: number; burnt: number; clusters: number; whirls: number };
}

declare module '../../core/events' {
  interface GameEvents {
    /** 1 Hz for the nearest 3 fire clusters (F11 crackle / roar). position LOCAL (REUSED), intensity 0..1, cells burning. */
    'wildfire.cluster': { position: THREE.Vector3; intensity: number; cells: number; distance: number };
    /** A fire whirl spun up / died (LOCAL position, REUSED). */
    'wildfire.whirl': { phase: 'start' | 'end'; position: THREE.Vector3 };
    /** Something lit a fire (cells = how many cells caught at once). */
    'wildfire.ignite': { position: THREE.Vector3; radius: number; cells: number; source: string };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    wildfire: IFireSpread;
  }
}

declare module '../../game/contracts' {
  interface GameContext {
    /** D05 fire spread (src/features/wildfire). */
    fire?: IFireSpread;
  }
}
