/**
 * Optional ITerrain members added by T3 features (module augmentation: contracts.ts stays add-only/untouched).
 * All coordinates LOCAL (absolute = local + ctx.origin.offset), like the rest of ITerrain, unless named ABSOLUTE.
 */
import type * as THREE from 'three';
import type { BiomeMix } from './gen/field';

/** W02: a biome mix with names (REUSED object: copy what you keep). */
export interface BiomeRegion extends BiomeMix {
  /** Dominant biome: id 'B14', key 'violet', name 'Violet forest'. */
  id: string;
  key: string;
  name: string;
  /** Second biome's key (= key when none). */
  keyB: string;
}

/** W02: the smoothed camera biome (τ 2.5 s). */
export interface BiomeHere {
  id: string;
  key: string;
  name: string;
  ring: number;
  /** Smoothed weight of the current biome (0..1). */
  weight: number;
  /** Second strongest biome and its smoothed weight. */
  keyB: string;
  weightB: number;
  /** Instant mix at the camera (unsmoothed): biome indices a/b/c with weights 1 − t − u / t / u. */
  mix: { a: number; b: number; t: number; c: number; u: number };
  /** Warped distance from the world centre (m) and the plain distance (m). */
  rw: number;
  dist: number;
}

declare module '../game/contracts' {
  interface ITerrain {
    /**
     * W01 / G07 flat worlds: `true` pauses terrain streaming, hides tiles, distant ring, scatter and coast features
     * and removes the heightfield colliders; `false` resumes and rebuilds around the focus.
     */
    setSuspended?(on: boolean): void;
    /** W01: signed distance to the nearest sea (m, > 0 on land, < 0 offshore), its cliffiness, noise-sea flag. */
    seaDistance?(x: number, z: number): { c: number; cliff: number; noise: boolean };
    /** W02: the biome mix at a LOCAL point (exact field, ~2 µs; REUSED result). */
    regionAt?(x: number, z: number): BiomeRegion;
    /** W02: the camera's smoothed biome (null before the first terrain frame). */
    biomeHere?(): BiomeHere | null;
    /**
     * W02: the nearest site of a biome (id 'B14' or key 'violet') to an ABSOLUTE point, within maxKm (default 150).
     * ABSOLUTE result (dry land, the biome dominant there); cached per biome until the query point moves 5 km.
     */
    findBiome?(idOrKey: string, fromAx: number, fromAz: number, maxKm?: number): { ax: number; az: number; ring: number } | null;
    /** W02: every biome (G02 / U02 lists), sorted by id. */
    biomes?(): { id: string; key: string; name: string; ring: number; farColor: number }[];
    /**
     * F05 lightning (T4 ask): the tallest STANDING scatter tree (pine / round, drawn at the current quality and
     * distance band) whose base lies within `radius` m (horizontal) of a LOCAL point. Writes its base (LOCAL, on the
     * ground; its top = out.y + height) to `out` and returns its height (m); 0 when there is none (`out` untouched).
     * Read-only: nothing falls (`blastTrees` fells, charred). `distWeight` > 0 ranks by height − distWeight · distance
     * instead (StormStrike's targeting score: 0.5). Cost: a few ns per tree in the 128 m chunks the circle touches
     * (≈ 30 µs for 250 m in a dense forest): fine per strike, don't call it per frame over hundreds of metres.
     */
    treesNear?(center: THREE.Vector3, radius: number, out: THREE.Vector3, distWeight?: number): number;
  }
}

export {};
