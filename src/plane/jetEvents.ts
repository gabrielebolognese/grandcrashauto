import type * as THREE from 'three';
import type { PlaneTypeId } from './types';

/**
 * P01 · fighter-jet events (module augmentation of GameEvents; T7). Vectors are fresh copies (safe to keep).
 *  - afterburner: the player's jet lit / cut its afterburner.
 *  - sonicBoom: the player's jet crossed Mach 1 (once per crossing). F15 draws the vapour cone and breaks windows
 *    below 300 m AGL; F11 plays the boom.
 *  - cookOff: a loaded store (missile / bomb) went off in a burning wreck — the same name SH04 uses for carrier decks.
 */
declare module '../core/events' {
  interface GameEvents {
    afterburner: { on: boolean; type: PlaneTypeId };
    sonicBoom: { position: THREE.Vector3; velocity: THREE.Vector3 };
    cookOff: { position: THREE.Vector3 };
  }
}

export {};
