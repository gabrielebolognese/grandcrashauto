import type * as THREE from 'three';

/** H08 · Blink & speed: `ctx.features.heroBlink` (H09 rivals aim at the dodge decoy; director / stats read the rest). */
export interface HeroBlinkApi {
  /** A barrage is running (the world at 0.05). */
  readonly barrage: boolean;
  /** The super-speed dash is on. */
  readonly dashing: boolean;
  /** Afterimages alive now. */
  readonly ghostCount: number;
  /** The dodge decoy: for 0.3 s after a dodge its LOCAL point → out (rival / H09 attacks aim there); false = none. */
  decoy(out: THREE.Vector3): boolean;
  readonly blinks: number;
  readonly dodges: number;
  /** The last resolved barrage: hits landed in ONE frame, target kind / label, engine frame. */
  readonly last: { readonly hits: number; readonly kind: string; readonly label: string; readonly frame: number };
}

declare module '../../game/features' {
  interface FeatureMap {
    heroBlink: HeroBlinkApi;
  }
}
