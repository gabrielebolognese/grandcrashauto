import type * as THREE from 'three';

/**
 * SH03 · ship destruction events (module augmentation of GameEvents). F11 voices shipGroan / shipBreak / shipSink
 * through the mixer (T7 hook in src/audio/Audio.ts; SinkSound stays quiet for those while F11 runs); the F03 director
 * films shipBreak / the stern standing up / shipSink (Sinking asks `ctx.director.request`). (The planeBreak stand-in
 * for splits is gone since F11 took the ship events over.)
 */
declare module '../../../core/events' {
  interface GameEvents {
    /** The hull girder is past 80 % of its strength somewhere: a deep metal groan (LOCAL point, 0..1, body length m). */
    shipGroan: { shipId: string; position: THREE.Vector3; intensity: number; length: number };
    /** A hull snapped (LOCAL point of the break): `pieces` = [stern id, bow id]; `trim` deg at the break; `length` = the
     * hull's length (m); `nth` = 1 for the first break of that hull, 2 for a broken half snapping again (SH03-b). */
    shipBreak: { shipId: string; position: THREE.Vector3; pieces: string[]; trim: number; length: number; nth: number };
    /** A ship or piece slid under (LOCAL surface point, size = its length m, mass t). */
    shipSink: { shipId: string; position: THREE.Vector3; size: number; massT: number };
    /** A section caught fire (template part name). */
    shipFire: { shipId: string; part: string; position: THREE.Vector3 };
    /** People went over the side / lifeboats were lowered (counts so far). */
    shipAbandon: { shipId: string; jumpers: number; boats: number };
    /** SH03-b / SH05: containers went over the side (LOCAL point, how many this time, loose ones floating now). */
    containerSpill: { shipId: string; position: THREE.Vector3; count: number; floating: number };
    /** T7-N08-b · a burning oil slick was lit on the sea (LOCAL point, REUSED vector; size m): the Wildcat sea grows. */
    shipSlick: { position: THREE.Vector3; size: number };
  }
}

export {};
