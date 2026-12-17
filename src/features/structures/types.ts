/**
 * S01 · Structure contract (minimum; W05 adopts this shape in src/terrain/sites/types.ts and adds 'landmark',
 * `water`, `far`, `name`). PURE: no three.js values, no DOM, no main-thread state, so terrain workers can import the
 * type tables (pads) and the lattice. ABSOLUTE coordinates everywhere (absolute = local + ctx.origin.offset).
 */

export type StructureFamily = 'wonder' | 'place' | 'roadside' | 'island' | 'airport' | 'landmark';

/** Pure terrain queries a type's `accept` may use (ABSOLUTE coordinates; NATURAL ground, no road carving). */
export interface StructureProbe {
  /** Natural ground height (m). */
  height(ax: number, az: number): number;
  /** Signed inland distance to the nearest sea (m, < 0 offshore). */
  coast(ax: number, az: number): number;
  /** Lake water level when the point is inside a lake, else NaN. */
  lake(ax: number, az: number): number;
  /** W02 weirdness ring 0..4. */
  ring(ax: number, az: number): number;
  /** True when the point is on dry land (coast ≥ margin and no lake). */
  dry(ax: number, az: number, margin?: number): boolean;
}

export interface StructureType {
  /** 'wonder.arch', 'wonder.tether'… */
  id: string;
  family: StructureFamily;
  /** W02 rings the lattice places it in (inclusive). */
  rings: [number, number];
  /** Biome keys (W03) it prefers; absent = any. */
  biomes?: string[];
  /** Chance (0..1) that a lattice cell holds one. */
  weight: number;
  /** Lattice cell size (m): about one per spacing² of matching land. */
  spacing: number;
  /** Footprint radius (m): overlapping sites of lower priority are dropped. */
  radius: number;
  /** Terrain pad (W05 flattens it once the terrain workers read pads). */
  pad?: { radius: number; blend: number; level: 'mean' | 'min' | 'max' | number };
  /** Viewpoint / road gate this far from the centre (m). */
  gate?: { dist: number };
  /** Higher wins overlaps (airport > wonder > town > farm > landmark; inside a family by this number). */
  priority?: number;
  /** Exactly one extra site in this annulus around the world centre (m), e.g. the tether seen from the city. */
  guarantee?: { minR: number; maxR: number };
  /** T5 hook (S12): pick the guaranteed site's centre + facing yourself (pure, deterministic; `taken` = the guaranteed
   *  sites placed so far). null / a rejected spot falls back to the 24 seeded tries. */
  guaranteePlace?(seed: number, taken: readonly StructureSite[]): { ax: number; az: number; yaw: number } | null;
  /**
   * Settle a candidate: return its base height `ay` (m), or NaN to reject. `yaw` is the seeded facing (rad, THREE
   * convention: about +Y, 0 = +Z). May tweak nothing else (pure).
   */
  accept?(ax: number, az: number, yaw: number, probe: StructureProbe): number;
  /** Display name from the site seed (pure). */
  name?(seed: number): string;
}

/** One placed structure (pure data; same seed → same list). */
export interface StructureSite {
  /** Stable key: '<type short>-<i>_<j>' (lattice) or '<type short>-g' (guaranteed). */
  key: string;
  type: string;
  ax: number;
  ay: number;
  az: number;
  /** Facing (rad, about +Y, 0 = +Z). */
  yaw: number;
  seed: number;
  ring: number;
  biome: string;
  name: string;
  /** Viewpoint facing the structure (ABSOLUTE) + the heading to look at it (deg, 0 = north = −Z). */
  gate?: { ax: number; az: number; heading: number };
  /** Lattice cell or -1/-1 for guaranteed sites. */
  i: number;
  j: number;
}
