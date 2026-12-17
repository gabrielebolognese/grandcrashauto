import type * as THREE from 'three';

/** E09 · Moonfall phases (status + the `moonfall` event). */
export type MoonPhase = 'idle' | 'crack' | 'approach' | 'entry' | 'impact' | 'aftermath' | 'cancel';

declare module '../../core/events' {
  interface GameEvents {
    /** E09: a phase began. position = the LOCAL impact point (shared temp: copy it), eta = game s to impact (≤ 0 after). */
    moonfall: { phase: MoonPhase; eta: number; position: THREE.Vector3 };
    /** E09: a moonfall was called (E06 exodus: people flee). position LOCAL (shared temp). */
    'moonfall.start': { position: THREE.Vector3; eta: number; sizeKm: number };
  }
}

export {};
