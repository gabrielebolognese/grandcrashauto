import type { RoadGraph } from '../world/types';

/**
 * B05-c · extra road graphs for the nav A* (src/nav/Nav.ts merges them with the city + highway graphs; T3 hook there).
 * A source hands out a RoadGraph in ABSOLUTE coordinates (origin-shift free) whose end nodes sit exactly on network
 * nodes (spur gates…: merged within CONFIG.nav.mergeDistance at the same level). `version()` must grow whenever the
 * graph changes (Nav rebuilds on a change of the SUM of every source's version). Leaf module: types only.
 * First source: the desert's salt highways between their two spur gates (src/features/biome-desert/saltnav.ts).
 */
export interface NavGraphSource {
  id: string;
  version(): number;
  /** ABSOLUTE coordinates; null / empty = nothing right now */
  graph(): RoadGraph | null;
}

const SOURCES: NavGraphSource[] = [];

/** Register a nav graph source; returns the unregister function (call it on dispose). */
export function registerNavGraph(src: NavGraphSource): () => void {
  SOURCES.push(src);
  return () => {
    const i = SOURCES.indexOf(src);
    if (i >= 0) SOURCES.splice(i, 1);
  };
}

export function navGraphSources(): readonly NavGraphSource[] {
  return SOURCES;
}

/** Sum of the sources' versions + their count (cheap, no allocation: Nav's graph signature). */
export function navGraphsVersion(): number {
  let v = SOURCES.length * 1e6;
  for (const s of SOURCES) v += s.version();
  return v;
}
