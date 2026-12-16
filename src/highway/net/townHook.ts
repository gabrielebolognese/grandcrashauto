import type { EdgeRoute } from './route';

/**
 * S05-b: the towns' hook into the PURE road features (features.ts). No runtime imports: towns/gen.ts imports the route
 * code, so features.ts must not import towns/gen.ts (cycle → TDZ in production bundles). towns/gen.ts installs `window`
 * when it loads; every thread that routes loads it first (main thread through chunkBuild, terrain workers through
 * corridors.ts), so lay-bys come out the same everywhere.
 */
export const TOWN_HOOK: {
  /** Main-street window [s0, s1] (route stations) of a routed country edge that carries a town, or null. */
  window: ((r: EdgeRoute) => [number, number] | null) | null;
} = { window: null };
