import type * as THREE from 'three';

/**
 * T6-N01 · Scrapyards: public API (`ctx.scrapyards`, OPTIONAL). Coordinates LOCAL unless stated.
 * The start city's huge yard is placed by the feature itself (east of the city); S05 towns get one each
 * (the feature listens to `towns.loaded`; T5 may also call `addSite` on an industrial lot).
 */
export interface ScrapyardSiteSpec {
  /** Ground centre (LOCAL). The main aisle runs along the yard's local X (rotated by yaw). */
  position: THREE.Vector3;
  yaw: number;
  seed?: number;
  /** 'city' = 260 × 160 m, 'town' = 120 × 80 m, 'tower' = one free-standing 10-high car tower (Spawn). */
  size?: YardSize;
  name?: string;
}

export interface ScrapyardSiteInfo {
  readonly id: number;
  readonly name: string;
  /** LOCAL ground centre (kept current across origin shifts). */
  readonly position: THREE.Vector3;
  readonly yaw: number;
  readonly size: YardSize;
  readonly built: boolean;
}

export type YardSize = 'city' | 'town' | 'tower';

export interface IScrapyards {
  addSite(spec: ScrapyardSiteSpec): number;
  removeSite(id: number): void;
  readonly sites: readonly ScrapyardSiteInfo[];
  nearest(p: THREE.Vector3): ScrapyardSiteInfo | null;
  /** Topple stacks of a site (every column, or one). Returns columns promoted. */
  topple(siteId: number, col?: number): number;
  /** Crush the player car now (in the nearest yard's crusher) → cube car. */
  crush(): string;
  shred(on: boolean): void;
  command(line: string): string;
}

declare module '../../game/contracts' {
  interface GameContext {
    /** T6-N01 scrapyards (src/features/scrapyard). */
    scrapyards?: IScrapyards;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    scrapyard: IScrapyards;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** Columns of crushed cars came down (slabs = bodies made). position LOCAL. */
    'scrapyard.topple': { site: number; position: THREE.Vector3; slabs: number; columns: number };
    /** A crusher stroke (1..3) / a car cubed. */
    'scrapyard.crush': { site: number; position: THREE.Vector3; stroke: number; player: boolean };
    /** The shredder ate something (tons) / jammed / blew up. */
    'scrapyard.shred': { site: number; position: THREE.Vector3; tons: number; phase: 'eat' | 'jam' | 'explode' };
  }
}
