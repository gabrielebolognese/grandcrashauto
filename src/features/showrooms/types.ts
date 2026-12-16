import type * as THREE from 'three';

/**
 * S04 · Car garages & showrooms: public API (`ctx.showrooms`, OPTIONAL). Coordinates LOCAL unless stated.
 * S05 towns call `addSite` on a free lot; the start city claims the lot nearest `CityData.garage` by itself.
 */
export interface ShowroomSiteSpec {
  /** Front-centre of the hall on the ground (LOCAL), the glass faces local +Z rotated by yaw (forward = sin/cos yaw). */
  position: THREE.Vector3;
  yaw: number;
  name?: string;
  seed?: number;
  /** Frontage / depth (m); defaults 36 × 22, clamped by CONFIG.features.showrooms. */
  w?: number;
  d?: number;
  /** S04-b: a solid floor slab (collider) on a plinth this deep (m) for sites on open, sloping ground (towns). */
  plinth?: number;
  /** S04-b: floor height above the street at the glass (m): ramps lead up to it at the front and the service door. */
  step?: number;
}

export interface ShowroomSiteInfo {
  readonly id: number;
  readonly name: string;
  /** LOCAL front-centre + glass facing yaw. */
  readonly position: THREE.Vector3;
  readonly yaw: number;
  readonly broken: number;
  readonly panes: number;
}

export interface IShowrooms {
  addSite(spec: ShowroomSiteSpec): ShowroomSiteInfo | null;
  removeSite(id: number): void;
  readonly sites: readonly ShowroomSiteInfo[];
  nearest(p: THREE.Vector3): ShowroomSiteInfo | null;
  /** Garage UI → drive out of the site the garage was opened from (or the world spawn). */
  driveOut(o: { build?: import('../../vehicle/CarBuild').CarBuild; defId?: string; color?: string; scale?: number; finish?: string; mounts?: string | null }): void;
  command(line: string): string;
  /** S04-b · T6 hook in S05 TownSystem.build: lot indices of this town layout the showroom takes (not built). */
  claimTown?(layout: import('../towns/gen').TownLayout): number[];
}

declare module '../../game/contracts' {
  interface GameContext {
    /** S04 showrooms (src/features/showrooms). */
    showrooms?: IShowrooms;
    /** S04 hook: a feature claims F / INTERACT in car mode (true = handled). Game asks it before boarding / flipping. */
    carInteract?: () => boolean;
  }
  // T6's own garage (src/ui/garage): the Showroom tab
  interface IGarage {
    /** Open the garage on its Showroom tab (from a site's door; `site` 0 = none: drive out at the world spawn). */
    openShowroom?(o: { name: string; site: number }): void;
    /** Pick a fleet def / hero model in the open showroom (agent). Returns a report. */
    showroomPick?(id: string, color?: string, scale?: number, mounts?: string, finish?: string): string;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    showrooms: IShowrooms;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** Glass wall burst (count panes) / sign dropped / paint booth pass. position LOCAL. */
    'showrooms.smash': { site: number; position: THREE.Vector3; panes: number; speed: number };
    'showrooms.sign': { site: number; position: THREE.Vector3 };
    'showrooms.paint': { site: number; color: string; roof: string };
    'showrooms.open': { site: number };
    /** A shell part came down (roof / back wall / side wall / door wall / mezzanine / paint booth). */
    'showrooms.wall': { site: number; part: string; position: THREE.Vector3 };
  }
}
