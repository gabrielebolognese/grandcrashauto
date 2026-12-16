/**
 * S02 · Dependency-free hand-off between the terrain height function and the airport pads (no import cycles:
 * terrain/gen/height.ts and highway/net/terrainSample.ts import only this file). gen.ts installs `PAD_HOOK.fn` when it
 * loads (the terrain workers and the main thread always load it through the highway corridors).
 */

/** Pads are ignored while > 0: the highway planner and the site placement read NATURAL terrain. */
export const PAD_STATE = { off: 0 };

/** (ax, az, naturalHeight) → height with the airport pads blended in. */
export const PAD_HOOK: { fn: ((ax: number, az: number, h: number) => number) | null } = { fn: null };
