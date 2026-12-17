import type * as THREE from 'three';

/**
 * T6-N09 · Gigafactory: public API (`ctx.gigafactory` / `ctx.features.gigafactory`, OPTIONAL). Coordinates LOCAL
 * unless stated. The start city's plant is surveyed by the feature (north / east of the city); S05 towns of ≥ 40 lots
 * get a smaller one (no silo, 12 arms) through `towns.loaded`.
 */
export type PlantSize = 'city' | 'town';

export interface GigaSiteInfo {
  readonly id: number;
  readonly name: string;
  readonly size: PlantSize;
  /** LOCAL ground centre (kept current across origin shifts). */
  readonly position: THREE.Vector3;
  readonly yaw: number;
  readonly built: boolean;
}

/** What the line builds: a garage build (CarBuild share data) or a fleet def; null = a surprise. */
export interface LineOrder {
  build?: import('../../vehicle/CarBuild').CarBuild;
  defId?: string;
  color?: string;
}

/** One body of a Frankencar (part 0 = the base: chassis, wheels, engine). Pose in the base's model frame. */
export interface FrankenPart {
  def: string;
  color: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  roll: number;
  pitch: number;
}

export interface FrankenRecipe {
  name: string;
  parts: FrankenPart[];
}

export interface IGigafactory {
  readonly sites: readonly GigaSiteInfo[];
  nearest(p: THREE.Vector3): GigaSiteInfo | null;
  /** Put the player's car on the nearest plant's line (order = what it comes out as; default the LINE ORDER or a surprise). */
  build(order?: LineOrder | null): string;
  haywire(on: boolean): string;
  restore(): void;
  openSilo(): string;
  /** Spawn a Frankencar (2–4 random fleet bodies, or these def ids) in front of the player; returns its fleet def id. */
  frankencar(defs?: string[]): string | null;
  readonly stats: { builds: number; haywires: number; welds: number; thrown: number; stamped: number; poured: number };
  command(line: string): string;
}

declare module '../../game/contracts' {
  interface GameContext {
    /** T6-N09 gigafactory (src/features/gigafactory). */
    gigafactory?: IGigafactory;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    gigafactory: IGigafactory;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** The build ride: start / a station reached / the new car applied / released on the roof track. position LOCAL. */
    'gigafactory.build': { site: number; phase: 'start' | 'station' | 'swap' | 'done'; station: number; position: THREE.Vector3 };
    /** HAYWIRE on / off (cause: 'crash' | 'damage' | 'control' | 'command' | 'restore'). */
    'gigafactory.haywire': { site: number; on: boolean; cause: string; position: THREE.Vector3 };
    /** Robots fused bodies into a Frankencar (parts = bodies, player = the player's car was one of them). */
    'gigafactory.weld': { site: number; position: THREE.Vector3; parts: number; player: boolean; defId: string };
    /** The car silo: shudder (hit) / slide (cars falling inside) / pour (it leans and empties) / open (cars roll out). */
    'gigafactory.silo': { site: number; phase: 'shudder' | 'slide' | 'pour' | 'open'; position: THREE.Vector3 };
  }
}
