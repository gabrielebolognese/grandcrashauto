import type * as THREE from 'three';

/**
 * SH03 · ship destruction events (module augmentation of GameEvents). F11 maps them to sounds (groan, hull tearing,
 * sinking roar); until then SH03 also emits `planeBreak` / `planeExplosion` so the current audio / fx / camera react.
 */
declare module '../../../core/events' {
  interface GameEvents {
    /** The hull girder is past 80 % of its strength somewhere: a deep metal groan (LOCAL point, 0..1). */
    shipGroan: { shipId: string; position: THREE.Vector3; intensity: number };
    /** A hull snapped (LOCAL point of the break): `pieces` = [stern id, bow id]; `trim` deg at the break. */
    shipBreak: { shipId: string; position: THREE.Vector3; pieces: string[]; trim: number };
    /** A ship or piece slid under (LOCAL surface point, size = its length m, mass t). */
    shipSink: { shipId: string; position: THREE.Vector3; size: number; massT: number };
    /** A section caught fire (template part name). */
    shipFire: { shipId: string; part: string; position: THREE.Vector3 };
    /** People went over the side / lifeboats were lowered (counts so far). */
    shipAbandon: { shipId: string; jumpers: number; boats: number };
  }
}

export {};
