/**
 * W02 · Terrain events (module augmentation: src/core/events.ts stays untouched). Emitted by Terrain (main thread)
 * from the smoothed camera biome: a new biome must hold > 70 % weight for 3 s (no flapping on borders); teleports
 * (a camera jump > 1.5 km) announce the arrival biome at once. Reset (R) changes nothing.
 */
declare module '../core/events' {
  interface GameEvents {
    /** The camera entered a new biome: key 'violet', name 'Violet forest', ring 0–4, previous key (null at start). */
    biomeChanged: { key: string; name: string; ring: number; prev: string | null };
    /** The camera crossed into another distance ring (0 realistic … 4 absurd). */
    ringChanged: { ring: number; prev: number };
    /** W03: the world was forced into one biome (key '' = back to normal), with or without the reality wave. */
    biomeForced: { key: string; name: string; wave: boolean };
    /**
     * W04: a giant starts to fall (felled by damage, `giant fell`, or struck by another falling giant: dominoes).
     * id = display id, kind = model key ('titanTree'…), position = its base (LOCAL, shared temp: copy it), height m,
     * horizontal fall direction. F03's director / F11's rumble pick it up.
     */
    giantFall: { id: string; kind: string; position: import('three').Vector3; height: number; dirX: number; dirZ: number };
    /** W04: a felled giant hit the ground (or shattered): LOCAL position of the impact (mid-trunk), length m, energy (J-ish). */
    giantImpact: { position: import('three').Vector3; length: number; energy: number };
    /**
     * B13: a giant (or a W05 landmark: extra) shattered: id, model kind, biome key, base (LOCAL, shared temp: copy it),
     * height m, footprint radius m, yaw rad + scale of its pose, horizontal blow direction.
     */
    giantShatter: { id: string; kind: string; biome: string; position: import('three').Vector3; height: number; radius: number; yaw: number; scale: number; dirX: number; dirZ: number; extra: boolean };
  }
}

export {};
