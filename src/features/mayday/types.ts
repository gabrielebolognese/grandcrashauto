import type * as THREE from 'three';

/** T7-N05 · Mayday public types. */
export type FailureKind = 'engines' | 'hydraulics' | 'fuel' | 'tail';
export type FailurePreset = FailureKind | 'random';
export type SiteKind = 'freeway' | 'boulevard' | 'lake' | 'sea' | 'stadium' | 'park' | 'beach' | 'airport';
export type Feas = 'green' | 'amber' | 'red';
export type MaydayPhase = 'off' | 'flying' | 'slide' | 'ditched' | 'stopped' | 'blown' | 'done';
export type MaydayCam = 'auto' | 'low' | 'cabin' | 'follow';

/** A landing site (ABSOLUTE x/z): touchdown point, landing direction, usable length, surface height. */
export interface Site {
  kind: SiteKind;
  name: string;
  /** Touchdown point (ABSOLUTE) and surface height there. */
  ax: number;
  az: number;
  y: number;
  /** Landing direction (unit, x/z). */
  ux: number;
  uz: number;
  /** Usable length (m) after the touchdown point, width (m). */
  len: number;
  width: number;
  /** Glide distance needed (m) / available, the label colour, distance and bearing from the plane. */
  need: number;
  ratio: number;
  feas: Feas;
  dist: number;
  bearing: number;
  /** Cars seen around the touchdown point (freeways). */
  cars: number;
}

export interface MaydayStartOpts {
  preset?: FailurePreset;
  alt?: number;
  /** Words naming the wanted site kind / place ('freeway', 'lake', 'stadium', 'airport', 'park', 'beach'). */
  site?: string[];
  /** Start on the board of a sky plane (map "Take the yoke"). */
  skyId?: number;
}

export interface MaydayInfo {
  active: boolean;
  failures: string[];
  site: string | null;
  agl: number;
  meter: number;
  slideM: number;
  pax: number;
  safe: number;
  lost: number;
  phase: MaydayPhase;
  ai: { id: number; flight: string; phase: MaydayPhase; site: string | null } | null;
}

export interface MaydayApi {
  start(o?: MaydayStartOpts): Promise<string>;
  aiMayday(id?: number): string;
  sites(): readonly Site[];
  radio(i?: number): string;
  glide(): string;
  brace(): string;
  evacuate(): string;
  info(): MaydayInfo;
}

declare module '../../game/features' {
  interface FeatureMap {
    mayday: MaydayApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T7-N05: a Mayday touched down (slide / ditching), stopped, blew up, or ended. position LOCAL. */
    'mayday.touchdown': { kind: 'slide' | 'ditch'; position: THREE.Vector3; ai: boolean };
    'mayday.done': { safe: number; lost: number; pax: number; site: string; ai: boolean };
  }
}
