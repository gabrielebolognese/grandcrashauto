import type * as THREE from 'three';

/** SH05 · planes vs ships (module augmentation of GameEvents). */
declare module '../../../core/events' {
  interface GameEvents {
    /**
     * A plane / wreck piece hit a ship (LOCAL point): template part name, impact energy (J), whether it punched through a
     * superstructure block, whether that block was torn off, the heel kick (deg) and whether it was a deck hit.
     */
    shipHit: { shipId: string; part: string; energy: number; passThrough: boolean; torn: boolean; heelDeg: number; deck: boolean; position: THREE.Vector3 };
    /** An arresting wire snapped (LOCAL point where it parted): the whipping cable sweeps the deck for a second. */
    cableSnap: { position: THREE.Vector3; speed: number };
    /** A landing missed every wire: hook skipped over the deck → full throttle, go around. */
    carrierBolter: { position: THREE.Vector3 };
  }
}

export {};
