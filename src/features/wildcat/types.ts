import type * as THREE from 'three';

/** T7-N08 · Wildcat public types. */
export type FieldState = 'calm' | 'gas' | 'fire' | 'toppling' | 'down';
export type LegId = 'ne' | 'nw' | 'se' | 'sw';

export interface FieldInfo {
  id: string;
  name: string;
  /** ABSOLUTE */
  x: number;
  z: number;
  depth: number;
  state: FieldState;
  seaRadius: number;
  legs: number;
  ruptured: boolean;
  capped: boolean;
  realised: boolean;
}

/** `ctx.features.wildcat` */
export interface WildcatApi {
  fields(): FieldInfo[];
  /** nearest field to an ABSOLUTE point (null = none discovered yet) */
  nearest(ax: number, az: number): FieldInfo | null;
  blowout(id?: string): string;
  ignite(id?: string): string;
  sea(id?: string, r?: number): string;
  topple(id?: string, legs?: LegId): string;
  rupture(id?: string, valve?: number): string;
  snuff(id?: string): string;
  reset(id?: string): string;
  /** buoyancy multiplier of the sea at a LOCAL point (1 = normal, 0.55 inside a boiling sea) */
  aerated(x: number, z: number): number;
  info(): unknown;
}

declare module '../../game/features' {
  interface FeatureMap {
    wildcat: WildcatApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A well blew out (gas phase begins). LOCAL position of the wellbay. */
    'wildcat.blowout': { field: string; position: THREE.Vector3 };
    /** The gas cloud found a spark (LOCAL cloud centre, radius m). */
    'wildcat.ignite': { field: string; position: THREE.Vector3; radius: number };
    /** The fire column was blown off the well. */
    'wildcat.snuffed': { field: string; position: THREE.Vector3 };
    /** The platform began to topple / hit the sea. */
    'wildcat.topple': { field: string; position: THREE.Vector3; phase: 'start' | 'impact' };
    /** The seabed pipeline ruptured (LOCAL point on the surface above it). */
    'wildcat.rupture': { field: string; position: THREE.Vector3 };
  }
}
