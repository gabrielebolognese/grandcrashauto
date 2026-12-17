import type * as THREE from 'three';
import type { CrowdManager } from '../../npc/crowds';

/** `people count` / gca.json().features.people. */
export interface PeopleStats {
  /** Static (instanced) crowd members drawn now. */
  static: number;
  /** Dynamic NPCs (walkers, converted crowd members, gatherers). */
  dynamic: number;
  fleeing: number;
  filming: number;
  cheering: number;
  gathering: number;
  /** Materialized crowd sites. */
  sites: number;
  /** Static-crowd budget in use (per quality; phones × CONFIG.quality.mobileScale.crowd, ≤ mobileBudget). */
  budget?: number;
}

/** A dense area for other lanes' builders (S06 stands, S05 towns, B01 beaches): LOCAL coordinates. */
export interface CrowdAreaDef {
  /** Axis-aligned rect (cx, cz, hw, hd, rotation yaw) or a polygon (LOCAL x, z pairs). */
  shape: { kind: 'rect'; x: number; z: number; hw: number; hd: number; yaw?: number } | { kind: 'polygon'; points: readonly number[] };
  /** Ground height (m); default: the ground under each member. */
  y?: number;
  /** People per m² (0.05 beach … 1.2 packed stand). */
  density: number;
  kind: 'stadium' | 'beach' | 'plaza' | 'street';
  /** The yaw everyone faces (stands: the pitch; beach: the sea), or a point to face (LOCAL). */
  facing?: number | { x: number; z: number };
  /** Stadium stands: rows rising away from `facing`: row depth (m) and rise per row (m). */
  tiers?: { rows: number; depth: number; rise: number };
  /** T8-N05-b: a party crowd (the colour festival): blasts up to `C2.panic.festiveCalmR` m make it cheer, not run. */
  festive?: boolean;
}

/** Public API: ctx.features.crowds2. */
export interface PeopleApi {
  readonly density: number;
  setDensity(v: number): number;
  stats(): PeopleStats;
  /** A panic wave from a LOCAL point (no knocks). */
  panic(at: THREE.Vector3, radius?: number): void;
}

declare module '../../game/contracts' {
  interface INpcSystem {
    /** C04: people density 0.5–3 (walker targets × it; static crowds refill). Returns the clamped value. */
    setDensity?(v: number): number;
    readonly userDensity?: number;
    /** C04: a panic wave alone (no knocks, no soot) from a LOCAL point. */
    scare?(pos: THREE.Vector3, radius: number): void;
    peopleStats?(out: PeopleStats): void;
    /** C04: phones up: a share of the calm people near..far m from a LOCAL point film it (force = no rate limit). */
    film?(pos: { x: number; y: number; z: number }, force?: boolean, near?: number, far?: number, share?: number): number;
    /** C04: the concert (big crowds) farther than minDist m from a LOCAL point cheers / claps for a few seconds. */
    cheerAway?(pos: { x: number; y: number; z: number }, minDist?: number, seconds?: number, maxDist?: number): number;
    /** C04: a wreck at a LOCAL point: onlookers gather in a ring round it after `delay` s (default C2.gather.delay). */
    noteWreck?(x: number, y: number, z: number, r: number, delay?: number): void;
    /** C04: an onlooker ring round a LOCAL point now (`people gather here`). */
    gatherAt?(x: number, y: number, z: number, r?: number): void;
    /**
     * C04 · a dense crowd area (S06 stands, S05 towns, B01 beaches): LOCAL shape (rect or polygon), people per m², kind
     * stadium (seat rows rising away from `facing`: `tiers` rows / depth / rise; own budget; does the wave on flyovers)
     * | beach (sunbathers + a volleyball game) | plaza (clusters, circles) | street (shop-front groups). Tiles
     * materialize nearest first like every crowd. Returns an id; removeCrowdArea(id) when your chunk unloads.
     */
    addCrowdArea?(def: CrowdAreaDef): number;
    removeCrowdArea?(id: number): void;
    /** C04: the static crowd manager (film / cheer / wave). */
    readonly crowds?: CrowdManager;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** C04: a running crowd of a big panic (> stampedeMin people): its run line (LOCAL), delay s, width m (shared temp). */
    'crowds2.stampede': { x: number; z: number; dx: number; dz: number; len: number; delay: number; width: number; people: number };
    /** C04: a crowd cheers / does the wave (LOCAL point, people, seconds): the cheer bed (Audio). */
    'crowds2.cheer': { position: THREE.Vector3; count: number; seconds: number };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    crowds2: PeopleApi;
  }
}
