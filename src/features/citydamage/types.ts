import type * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { DamageMaterial } from '../damage/types';
import type { BoxPart, RoofPart, TankPart } from '../../world/gen/model';

/**
 * D02 · Destructible cities: public API (`ctx.cityDamage`, OPTIONAL). Every generator that draws buildings with the
 * world's facade shader (start city, S05 towns, B16 canopy cities, B27 neon metropolis, S02 terminals) registers its
 * lots once with `registerSet`; a lot stays one cheap instance until something really hits it, then D02 swaps it for
 * a pre-sliced fracture set (perimeter chunks round a concrete core per slab, same facade shader, windows aligned).
 * Coordinates are LOCAL (scene) at the time of the call; D02 keeps them ABSOLUTE internally.
 */

/** One box section of a building (= the world's BoxPart fields, LOCAL): body, setback, crown, fin, parapet… */
export interface SectionLike {
  cx: number; cz: number; y: number; w: number; h: number; d: number; yaw: number; style: number;
  color: number; accent: number; seed: number; floorH: number; baseOff: number; groundH: number; lit: number;
  tower?: boolean;
}
/** A gable roof riding the top slab (ridge along local X; base y). */
export interface RoofLike { cx: number; cz: number; y: number; w: number; d: number; h: number; yaw: number; color: number }
/** A rooftop water tank (radius r, height h, base y). */
export interface TankLike { cx: number; cz: number; y: number; r: number; h: number; color: number }

export interface LotSpec {
  id: number; x: number; z: number; w: number; d: number; h: number; yaw: number; y: number;
  sections: SectionLike[]; roofs?: RoofLike[]; tanks?: TankLike[];
  /** D01 material of the lot box (default: 'glass' when most of the facade is curtain wall, else 'concrete'). */
  material?: DamageMaterial;
}

export interface BuildingSetSpec {
  /** Unique set name ('city', 'town-<key>', 'neon-<cell>'…). */
  name: string;
  lots: LotSpec[];
  /** Hide / show the generator's own instances of a lot (D02 draws it while live or ruined). */
  hide(lotId: number, hidden: boolean): void;
  /** The lot's own static collider (disabled while live/ruined, re-enabled on restore). Optional. */
  collider?(lotId: number): RAPIER.Collider | null;
  /**
   * Optional chunk material (B27 neon facades): a material DEDICATED to D02, derived from the world facade shader (its
   * vertex shader keeps `vec3 lp = position * scl;`). D02 patches it once with the fracture attributes (aPiece / aParent)
   * and draws this set's chunks with it (+1 draw call while any of them is live). Not disposed by D02.
   */
  material?: THREE.Material;
}

export interface CityDamageStats { live: number; chunks: number; collapsed: number; ruins: number; registered: number; activations: number }

export interface ICityDamage {
  /** Register a generator's buildings; returns unregister (chunk unload: live buildings of the set are dropped). */
  registerSet(s: BuildingSetSpec): () => void;
  /** Swap a lot for its fracture set now (false = unknown, ruined or over budget). */
  activate(set: string, lotId: number): boolean;
  /** Fail a slab at once (default: the lowest third of the building) → pancake / lean. */
  collapse(set: string, lotId: number, slab?: number): void;
  /** Slab count of a lot (D07 places charges by slab = D01 part index). */
  slabs(set: string, lotId: number): number;
  /** Every registered section within radius (LOCAL); live = drawn by D02 right now (D06 windows). */
  forEachSection(center: THREE.Vector3, radius: number, fn: (set: string, lotId: number, s: SectionLike, i: number, live: boolean) => void): void;
  readonly stats: CityDamageStats;
  /** FR-0027: every building that came apart (ABSOLUTE place, floors gone of all; down = a ruin). */
  broken?(): { name: string; x: number; z: number; floors: number; of: number; down: boolean }[];
}

// ── events (module augmentation) ──
declare module '../../core/events' {
  interface GameEvents {
    /** A lot became a live fracture set. position LOCAL (lot base centre). */
    'citydamage.activated': { set: string; lot: number; position: THREE.Vector3; height: number };
    /** A slab failed and the floors above started to come down. */
    'citydamage.collapse': { set: string; lot: number; position: THREE.Vector3; height: number; lean: boolean };
    /** One slab crushed at the crush front (audio thumps, camera). size = footprint radius (m). */
    'citydamage.crush': { position: THREE.Vector3; size: number; slab: number };
    /** The building is down: rubble pile + dust wall. */
    'citydamage.down': { set: string; lot: number; position: THREE.Vector3; height: number };
  }
}

// ── public feature API ──
declare module '../../game/features' {
  interface FeatureMap {
    citydamage: ICityDamage;
  }
}

declare module '../../game/contracts' {
  interface GameContext {
    /** D02 destructible cities (src/features/citydamage). */
    cityDamage?: ICityDamage;
  }
  // T5 world hook (implemented by src/world/World.ts, OPTIONAL): a lot's render parts + hiding its instances
  interface IWorld {
    buildingLot?(lotId: number): { parts: BoxPart[]; roofs: RoofPart[]; tanks: TankPart[] } | null;
    setBuildingHidden?(lotId: number, hidden: boolean): void;
  }
}
