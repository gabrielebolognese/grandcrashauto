import type * as THREE from 'three';

/**
 * P03 jet-weapon events (module augmentation, T7). Payload vectors are REUSED: copy what you keep.
 *  - flares: you fired a flare burst (count flares; wings = the angel-wings display). F11 plays the pops.
 *  - bombRelease: a bomb left a pylon (weapon = its id).
 */
declare module '../../core/events' {
  interface GameEvents {
    flares: { position: THREE.Vector3; count: number; wings: boolean };
    bombRelease: { position: THREE.Vector3; velocity: THREE.Vector3; weapon: string };
  }
}

export {};
