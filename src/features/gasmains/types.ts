import type * as THREE from 'three';

/**
 * D08 · Gas mains & pipelines: public API (`ctx.features.gasmains`, owner T6). LOCAL coordinates unless stated.
 * Users: F06 chaos (gas-main event), F13 faults, E08, S07.
 */
export interface GasApi {
  /** Light the network at the node nearest to `pos` (≤ maxDist m, default 60). Returns the node lit or -1. */
  ignite(pos: THREE.Vector3, maxDist?: number): number;
  /** A leaking valve near `pos` ('big' fills a block faster). Returns the leak id or -1. */
  leak(pos: THREE.Vector3, size?: 'small' | 'big'): number;
  /** Nearest node within maxDist (LOCAL position written to `out`), -1 = none. */
  nearestNode(pos: THREE.Vector3, maxDist: number, out?: THREE.Vector3, kind?: 'city' | 'pipe' | 'any'): number;
  /** Re-seat covers, repair pipes, clear leaks. */
  restore(): void;
  /** Show / hide the x-ray gas lines. */
  showLines(on: boolean): void;
  readonly linesOn: boolean;
  readonly stats: { nodes: number; burning: number; frontM: number; covers: number; leaks: number; pipelines: number; stations: number };
}

export type GasBlastKind = 'manhole' | 'pipeline' | 'sphere' | 'leak' | 'meter';

declare module '../../core/events' {
  interface GameEvents {
    /** D08: a gas blast (manhole geyser, pipeline fireball, storage-sphere BLEVE, fuel-air leak blast). LOCAL position. */
    gasBlast: { position: THREE.Vector3; kind: GasBlastKind };
    /** D08: a front started (ignition) at a LOCAL position. */
    'gasmains.ignite': { position: THREE.Vector3; pipeline: boolean };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    gasmains: GasApi;
  }
}
