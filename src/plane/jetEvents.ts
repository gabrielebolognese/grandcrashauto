import type * as THREE from 'three';
import type { PlaneTypeId } from './types';

/**
 * P01 · fighter-jet events (module augmentation of GameEvents; T7). Vectors are fresh copies (safe to keep).
 *  - afterburner: the player's jet lit / cut its afterburner.
 *  - sonicBoom: the player's jet crossed Mach 1 (once per crossing). F15 draws the vapour cone and breaks windows
 *    below 300 m AGL; F11 plays the boom.
 *  - cookOff: a loaded store (missile / bomb) went off in a burning wreck — the same name SH04 uses for carrier decks.
 *  - planes.leftBehind (G03, T2 ask): you switched away (Become, a mid-air plane swap, boarding a sky plane) while your
 *    plane flew intact: the REAL airframe (torn parts, charring, burning engines) is sky plane `skyId` now, pilotless.
 *    Emitted synchronously inside the swap, before `controlChanged` / `skytraffic.boarded`.
 */
declare module '../core/events' {
  interface GameEvents {
    afterburner: { on: boolean; type: PlaneTypeId };
    sonicBoom: { position: THREE.Vector3; velocity: THREE.Vector3 };
    cookOff: { position: THREE.Vector3 };
    'planes.leftBehind': { skyId: number; type: PlaneTypeId };
  }
}

export {};
