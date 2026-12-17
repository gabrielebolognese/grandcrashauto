import type * as THREE from 'three';
import type { PlaneTypeId, TrackedPlane } from './types';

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
    /** ASK-T2 (T2-N05 rewind): the flown plane broke up after the rewind's cursor and was rebuilt whole there. */
    'planes.rewound': { type: PlaneTypeId };
    /** P07 · the player's float plane (seaplane / flying boat) landed on water: where, ground speed, sink rate (m/s). */
    'planes.splashdown': { type: PlaneTypeId; position: THREE.Vector3; speed: number; verticalSpeed: number };
    /**
     * P03 · a part of a tracked plane took damage (breakup.damagePart). REUSED payload (copy what you keep).
     * what = 'hit' for plain damage, else the threshold crossed. frac = the part's damage fraction now. skyId = the
     * sky-traffic id (sky planes), first = the plane's first structural break ('break' / 'total').
     */
    'planes.partDamage': {
      plane: TrackedPlane; part: string; amount: number; frac: number; kind: string; source: string;
      what: 'hit' | 'fire' | 'torn' | 'break' | 'total'; position: THREE.Vector3; skyId: number | null; first: boolean;
      /** P08: who fired (the D01 sourceRef = the X01 WeaponHost) when the hit came through D01, else null. */
      ref?: unknown;
    };
  }
}

export {};
