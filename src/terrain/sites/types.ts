import type { GiantRule } from '../biomes/types';
import type { StructureProbe } from '../../features/structures/types';

/**
 * W05 · Landmark contract (PURE: workers + main thread). S01's `StructureType` / `StructureSite` (T4,
 * src/features/structures/types.ts) stay the contract of the sparse tiers (wonders, farms); a landmark type adds what
 * the dense 3 km lattice needs: the W04 giant model that draws / collides / breaks it (src/terrain/sites/models.ts),
 * its noun for the names, `water` / fallback roles and the placement test. ABSOLUTE metres everywhere.
 * Type-only re-exports keep one vocabulary for callers (no runtime import of T4 code).
 */
export type { StructureFamily, StructureProbe, StructureSite, StructureType } from '../../features/structures/types';

export interface LandmarkType {
  /** Stable id ('radioMast'): the type index (sorted ids) is part of the seed (giant rule index, site ids). */
  id: string;
  /** W04 giant model key ('lm.radioMast', src/terrain/sites/models.ts). */
  model: string;
  /** Display label ('Radio mast') and the noun the names end with ('Mast'). */
  label: string;
  noun: string;
  icon: string;
  /** W02 rings it may be picked in (inclusive). */
  rings: [number, number];
  /** Placement footprint radius (m at scale 1): clearance from roads / giants, slope samples. Guy anchors count. */
  radius: number;
  /** Uniform scale range (seeded per site). */
  scale?: [number, number];
  /** Max footprint slope (rise / run over 0.8 × radius; default 0.3). */
  slope?: number;
  /** Stands in the sea / a lake (base at the water level): sea stacks, buoy towers, lighthouses. */
  water?: boolean;
  /** Water only (never on dry land). */
  waterOnly?: boolean;
  /** May straddle a river (viaducts). */
  spans?: boolean;
  /** Settle a candidate on land: base height (m) or NaN to reject (pure; natural ground). */
  accept?(ax: number, az: number, yaw: number, probe: StructureProbe): number;
  /** How the W04 runtime breaks it (D01 HP, fell = D03 hinged topple, shatter = debris + rubble), night glow colour. */
  rule: Partial<GiantRule>;
  /**
   * W05-b · the landmark of a cell holding a biome structure site (never picked by weight): violet Lavender Arch /
   * Pillar Garden (B14-b) and jungle rope bridges (B06). Their modules build the real thing near the player; the
   * lattice gives it a name, a beacon, a ruin log entry and its far silhouette (`rule.proxyHide`).
   */
  proxy?: 'arch' | 'garden' | 'bridge' | 'riverboat' | 'liftbridge';
  /**
   * W05-b · terrain pad: the ground within this radius (m at scale 1) is levelled to the site's base (cut and fill,
   * a smoothstep skirt around it) in every terrain LOD, so a wide landmark never floats or sinks on a slope.
   */
  pad?: number;
}

/**
 * One landmark site (pure data; same seed → same site on every thread). Record layout shared with W04 giants
 * (GREC doubles: [siteId, ruleIndex, ax, ay, az, yaw, scale, height]).
 */
export interface LandmarkSite {
  /** 'lm-<i>_<j>' (one landmark per cell). */
  key: string;
  /** W04 site id (rule · 2^36 + cell): Giants' display id = id.toString(36). */
  id: number;
  type: LandmarkType;
  /** Index into LANDMARK_TYPES. */
  typeIndex: number;
  i: number;
  j: number;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  scale: number;
  height: number;
  ring: number;
  /** Biome index of the type pick (dominant at the jittered cell point) and its key. */
  biome: number;
  biomeKey: string;
  name: string;
  /** All tries failed: the biome's fallback (rock spire, stele, statue / sea stack, buoy tower, lighthouse). */
  fallback: boolean;
  /** On water (sea or lake): base at the water level. */
  wet: boolean;
}
