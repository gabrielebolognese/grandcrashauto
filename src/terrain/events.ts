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
  }
}

export {};
