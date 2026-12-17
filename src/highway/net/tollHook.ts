import type { EdgeRoute } from './route';

/**
 * T5-N08: Gridlock Gate's hook into knot.ts (`knotCutsOf`). No runtime imports here: tollgate.ts imports the knot /
 * route code, so knot.ts must not import tollgate.ts (cycle → TDZ in production bundles). tollgate.ts installs `cuts`
 * when it loads; every thread that builds the net loads it first (net.ts imports it), so the toll plaza splits a route
 * at the same two stations everywhere (nav graph pieces, R04 lane pieces, chunkBuild rail gaps).
 */
export interface TollCut {
  s: number;
  key: string;
  node: string;
  arm: number;
  k: number;
}

export const TOLL_HOOK: {
  /** The two cut stations of a routed highway edge's toll plaza (window start / end), [] when it has none. */
  cuts: ((r: EdgeRoute) => TollCut[]) | null;
  /** The plaza window [s0, s1] of a highway route (computed BEFORE its roadside features: rest stops, jumps and
   *  kickers keep off it), or null. */
  window: ((r: EdgeRoute) => [number, number] | null) | null;
} = { cuts: null, window: null };
