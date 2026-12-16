import type * as THREE from 'three';

/** SH04 · mega-ship events (module augmentation of GameEvents): F11 can voice the catapult and the cook-offs. */
declare module '../../../core/events' {
  interface GameEvents {
    /** A jet left a carrier's catapult (LOCAL point at the bow, jet type). */
    carrierLaunch: { position: THREE.Vector3; type: string };
    /** A parked jet on a carrier deck cooked off (LOCAL point). */
    cookOff: { position: THREE.Vector3 };
  }
}

export {};
