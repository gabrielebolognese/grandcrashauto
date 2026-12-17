import type * as THREE from 'three';
import type { CutPlane } from './clip';

/**
 * T6-N07 · Sever: the public API (`ctx.features.sever`, `ctx.sever`). Planes are LOCAL; n points to the side that
 * falls (n.y ≥ 0, a vertical cut falls away from the player).
 */

/** Where a cut applies: the plane, restricted to things near the segment a → b (LOCAL) within `reach` m. */
export interface CutRegion {
  ax: number; ay: number; az: number;
  bx: number; by: number; bz: number;
  reach: number;
}

export interface CutOpts {
  /** Restrict to this region (default: a 30 m line through the plane point, across the view). */
  region?: CutRegion;
  /** 'weapon' | 'saw' | 'skyline' | 'command' … (events, stats). */
  source?: string;
  /** Skyline: each building gets its own seeded tilt (deg range) round the plane height. */
  jitterTilt?: [number, number];
  /** Skip the player car (default: cut it too when the plane crosses it, only with `me`). */
  me?: boolean;
  /** Override the hold beat (s). */
  holdS?: number;
  /** Only these adapter kinds ('buildings', 'structures', 'fleet', 'player', 'trees', 'd01', or a registered kind). */
  only?: string[];
}

/** A thing that can be cut (adapters): return how many pieces it made (0 = not crossed). */
export interface SeverAdapter {
  kind: string;
  cut(plane: Readonly<CutPlane>, region: Readonly<CutRegion>, opts: Readonly<CutOpts>): number;
}

export interface SeverStats {
  pieces: number;
  sliding: number;
  cuts: number;
  severed: number;
  lastMass: number;
  saw: { wire: number; speed: number } | null;
}

export interface ISever {
  /** Cut along the plane (LOCAL). Returns the number of pieces made. */
  cut(plane: CutPlane, opts?: CutOpts): number;
  /** Add an adapter (other lanes: ships, wonders…). Returns unregister. */
  register(a: SeverAdapter): () => void;
  /** Skyline sweep: a wire between a and b (LOCAL x/z) at `height` m above the ground crosses everything in `seconds`. */
  sweep(a: THREE.Vector3, b: THREE.Vector3, height: number, seconds?: number): void;
  /** Every severed piece and stump gone, the buildings back (D01 restore near / all). */
  heal(): void;
  readonly stats: SeverStats;
  command(args: string[]): string;
}

declare module '../../game/contracts' {
  interface PlayerModes {
    /** T6-N07: driving the Wire Saw (generic block: moveY drive, moveX steer, up / down wire, boost overdrive). */
    saw: true;
  }
  interface GameContext {
    /** T6-N07 Sever (src/features/sever). */
    sever?: ISever;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    sever: ISever;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A cut was made (LOCAL plane point + normal, pieces made, total mass t of the severed tops). */
    'sever.cut': { position: THREE.Vector3; normal: THREE.Vector3; pieces: number; mass: number };
    /** A severed top started to slide (LOCAL). */
    'sever.slide': { position: THREE.Vector3; mass: number; height: number };
    /** A severed top hit the ground (LOCAL impact point, fall height m, mass t). */
    'sever.fall': { position: THREE.Vector3; height: number; mass: number };
  }
}
