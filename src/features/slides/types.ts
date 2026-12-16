import type * as THREE from 'three';
import type { SlideKind } from './config';

/** E05 · Landslides & avalanches: public types (events + ctx.features.slides). */

export type SlidePhase = 'crack' | 'release' | 'stop';
export type SlideSize = 'small' | 'big' | 'face';

export interface SlideStart {
  /** ABSOLUTE point on (or near) the slope. */
  ax: number;
  az: number;
  /** Forced kind (default: snow above the snow line / on snow, else rock). */
  kind?: SlideKind;
  /** Release width (m); default from the blast radius / size. */
  width?: number;
  /** Blast radius that released it (m). */
  radius?: number;
  /** Snap to the steepest slope within this radius (m, 0 = exactly here). */
  snap?: number;
  source?: string;
  /** Part of a face release (chained). */
  face?: boolean;
}

export interface SlideInfo {
  id: number;
  kind: SlideKind;
  phase: string;
  speed: number;
  distM: number;
  width: number;
  /** ABSOLUTE front centre. */
  x: number;
  z: number;
}

export interface SlidesStatus {
  active: SlideInfo[];
  deposits: number;
  bodies: number;
  blocks: number;
  puffs: number;
  buried: boolean;
  pending: number;
}

export interface SlidesApi {
  /** Release a slide (ABSOLUTE). Returns its id, or a string reason when it can't. */
  start(o: SlideStart): number | string;
  /** Face release: 3–5 adjacent slides along the ridge around an ABSOLUTE point. */
  face(ax: number, az: number, kind?: SlideKind): string;
  status(): SlidesStatus;
  /** End every slide now (deposits stay until God → World → Restore). */
  stopAll(): number;
}

declare module '../../core/events' {
  interface GameEvents {
    /** E05: a slide cracks, lets go, stops. position LOCAL (crack / release: the crown centre; stop: the toe). */
    slide: { phase: SlidePhase; kind: SlideKind; position: THREE.Vector3; width: number };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    slides: SlidesApi;
  }
}
