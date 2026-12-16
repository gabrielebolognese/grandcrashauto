import type * as THREE from 'three';

/**
 * D06 · Glass everywhere: public API (`ctx.glass`, OPTIONAL). Every window of the facade-shader buildings (start city,
 * S05 towns, B27 neon…: whatever D02 `cityDamage.registerSet` knows) can break; other lanes register their own panes
 * (greenhouses, bus shelters, glass bridges, showroom fronts, crystals). Coordinates are LOCAL (scene).
 */

/** One flat pane (LOCAL): centre, outward normal, up axis, width × height (m). */
export interface PaneDef { center: THREE.Vector3; normal: THREE.Vector3; up: THREE.Vector3; w: number; h: number }

export interface ShatterOpts {
  /** Front speed (m/s, default 340 = speed of sound; Infinity = all at once). */
  speed?: number;
  /** Probability scale (default 1). */
  chance?: number;
  /** 'quad' (default): p = chance × (1 − (d / r)²) · 'none': p = chance everywhere. */
  falloff?: 'quad' | 'none';
  /** Only sections whose top is above this height (m, quakes break tall buildings). */
  minHeight?: number;
  source?: string;
}

export interface GlassPaneGroup { restore(): void; unregister(): void; readonly broken: number }

export interface GlassStats { broken: number; overlays: number; panes: number; waterfalls: number; pending: number; faces: number }

export interface IGlass {
  /** Overpressure sphere: windows within `radius` break as the front reaches them. Returns windows in range (estimate). */
  shatterSphere(center: THREE.Vector3, radius: number, o?: ShatterOpts): number;
  /** Bullets / impacts / fists: every window within `radius` of `point` breaks now. */
  shatterAt(point: THREE.Vector3, radius: number): number;
  registerPanes(o: { panes: PaneDef[]; tint: number; render?: boolean; onBreak?(i: number): void; owner?: string }): GlassPaneGroup;
  /** Crystals: big refractive-looking wedges + glints in `tint`. */
  shardBurst(position: THREE.Vector3, size: number, tint: number, velocity?: THREE.Vector3): void;
  /** Clears every overlay / broken window / pending wave (D01 restore does it). */
  restore(): void;
  readonly stats: GlassStats;
  command(args: string[]): string;
}

declare module '../../core/events' {
  interface GameEvents {
    /** A glass-tower face started pouring (position LOCAL = the base of the sheet, REUSED). */
    'glass.waterfall': { position: THREE.Vector3; width: number; height: number };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    glass: IGlass;
  }
}

declare module '../../game/contracts' {
  interface GameContext {
    /** D06 glass everywhere (src/features/glass). */
    glass?: IGlass;
  }
}
