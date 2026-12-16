import type * as THREE from 'three';

/** SH04 · mega-ship events (module augmentation of GameEvents): F11 can voice the catapult and the cook-offs. */
declare module '../../../core/events' {
  interface GameEvents {
    /** A jet left a carrier's catapult (LOCAL point at the bow, jet type). */
    carrierLaunch: { position: THREE.Vector3; type: string };
    /** A parked jet on a carrier deck cooked off (LOCAL point). */
    cookOff: { position: THREE.Vector3 };
    /** SH05: your jet caught an arresting wire (LOCAL point, wire 1..4, relative speed m/s). */
    carrierTrap: { position: THREE.Vector3; wire: number; speed: number };
    /** SH04-b: a Driftcity tower toppled (LOCAL base point, height m, tower index). */
    driftTower: { position: THREE.Vector3; height: number; tower: number };
  }
}

export {};
