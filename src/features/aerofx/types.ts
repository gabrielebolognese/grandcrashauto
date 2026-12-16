import type * as THREE from 'three';

/**
 * F15 · Contrails & sonic booms: public API (`ctx.features.aerofx`) + events. LOCAL coordinates.
 * `sonicBoom { position, velocity }` itself is declared by P01 (src/plane/jetEvents.ts): F15 emits it for every subject
 * that is not the player's P01 jet (those emit it themselves), deduped per subject (≤ 1 per 0.5 s).
 */
export interface AeroPose {
  /** LOCAL position / velocity (m/s), written by the getter. */
  position: THREE.Vector3;
  velocity: THREE.Vector3;
}

export interface AeroApi {
  /** A one-off boom here (shimmer ring + `sonicBoom` event + one carpet row on the ground below). */
  boom(o: { position: THREE.Vector3; velocity: THREE.Vector3; mach?: number }): void;
  /**
   * Any other fast thing: `getPose(out)` fills position / velocity and returns false when it is gone (the track ends).
   * While it is supersonic it gets the vapour cone, the boom at the crossing and the ground carpet. Returns an untrack fn.
   */
  trackSupersonic(id: string, getPose: (out: AeroPose) => boolean): () => void;
}

declare module '../../game/features' {
  interface FeatureMap {
    aerofx: AeroApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** F15: the boom carpet swept this ground point (LOCAL centre of the row, REUSED) with overpressure p (~0.1–1.5). */
    boomCarpet: { position: THREE.Vector3; overpressure: number };
    /** F15: the carpet passed over the listener (camera near the ground): the N-wave crack right here, now. */
    'aerofx.crack': { position: THREE.Vector3; mach: number; overpressure: number };
  }
}

export {};
