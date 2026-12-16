import type * as THREE from 'three';

/** F09 impact classes (docs/part4/F09.md table). */
export type WaterClass = 'splash' | 'big' | 'huge' | 'cataclysm';
export const WATER_CLASSES: readonly WaterClass[] = ['splash', 'big', 'huge', 'cataclysm'];

export interface WaterImpactOpts {
  /** LOCAL position (x / z used; y is replaced by the water height there). */
  position: THREE.Vector3;
  /** Impactor velocity (m/s): plume height ~ speed², the curtain is thrown along its horizontal part. */
  velocity: THREE.Vector3;
  /** Splash size (m, ~ the impactor's size; fx.splash's `size`). */
  size: number;
  /** Force a class (default: from size + speed). */
  cls?: WaterClass;
  /** Hot impactor (meteor, burning wreck, fireball): adds steam. */
  hot?: boolean;
  /** Impact energy (J) for the event (default: estimated from size + speed). */
  energy?: number;
  /** Water height to use (default: terrain.waterAt, else sea level). */
  waterY?: number;
  /** Who made it (event payload). */
  source?: string;
  /** false = no waterImpact / bigMoment event (effects only: the `splash` command, repeated calls). */
  events?: boolean;
  /** false = no bigMoment (the caller already announced it, e.g. meteors). */
  moment?: boolean;
}

/** One ring wave on the water. LOCAL centre. */
export interface WaterRingOpts {
  x: number;
  z: number;
  waterY: number;
  /** Crest height (m) at the start. */
  amp: number;
  /** Gaussian half width (m). */
  width: number;
  /** Front speed (m/s). */
  speed: number;
  /** Seconds until it has faded. */
  life: number;
  /** Starting radius (m). */
  r0?: number;
  /** Seconds before it starts (fx clock). */
  delay?: number;
}

declare module '../../core/events' {
  interface GameEvents {
    /**
     * F09: something hit water hard enough (class ≥ big). LOCAL position on the surface, energy (J), class, source.
     * E04 starts a tsunami from cataclysm impacts.
     */
    waterImpact: { position: THREE.Vector3; energy: number; cls: WaterClass; source: string };
  }
}

declare module '../../game/contracts' {
  interface IFx {
    /** F09 · a classified water impact (plume + curtain / dome / fish / steam / ring waves). Returns the class. */
    waterImpact?(o: WaterImpactOpts): WaterClass | null;
    /** F09 · one ring wave (returns false when every ring slot is busy with a bigger one). */
    waterRing?(o: WaterRingOpts): boolean;
    /** F09 · ring-wave height (m) and its rate (m/s) at a LOCAL point: what floating things ride. */
    waveAt?(x: number, z: number, out: { h: number; dhdt: number }): { h: number; dhdt: number };
  }
}
