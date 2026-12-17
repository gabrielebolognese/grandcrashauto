import type { EdgeDesc } from './lattice';
import type { EdgeRoute } from './route';

/**
 * T5-N09: the Switchback Pass's hook into route.ts (no runtime imports here: pass.ts imports the route code, so
 * route.ts must not import pass.ts: cycle → TDZ in production bundles). pass.ts installs `route` when it loads; every
 * thread that can see a pass edge loads it first (net.ts imports it), so pass routes come out the same everywhere.
 */
export const PASS_HOOK: {
  /** Forced route of a pass edge (`EdgeRef.pass`): the precomputed hairpin ladder, no plan / profile. */
  route: ((key: string, d: EdgeDesc) => Generator<void, EdgeRoute | null>) | null;
} = { route: null };
