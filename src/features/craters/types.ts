import type * as THREE from 'three';

/**
 * D04 · Craters & scorch marks: explosions leave the world changed (OPTIONAL `ctx.craters`, consumers call
 * `ctx.craters?.add(...)`). Coordinates are LOCAL (scene) unless stated otherwise.
 *
 *  - `add` = a crater (or a scorch when it is small, on a deck, or a mark kind): rc ≥ 2.5 m gets a bowl + a drivable
 *    rim (a rim mesh + convex-hull colliders on streets / highways / small ones; a REAL heightfield bowl (W06
 *    `terrain.addModifier`) on open terrain for rc ≥ CONFIG.features.craters.cutMin).
 *  - `mark` = a flat decal only (D05 burn scars, D06 glitter, H01 landings, lightning).
 * Every D01 `damage.hit` (explosion / crush / lava on the ground, r ≥ 3 m) calls `add` by itself; meteors, lava
 * bombs, falling planes and lightning call it directly (a direct call within 0.6 s of the D01 one at the same spot
 * upgrades that crater instead of stacking a second one).
 */
export type MarkKind = 'scorch' | 'crater' | 'molten' | 'glass' | 'burnscar' | 'glitter' | 'lightning' | 'dirt';

export interface CraterAdd {
  /** LOCAL point on (or just above) the ground. */
  position: THREE.Vector3;
  /** Crater radius rc (m): the bowl's edge = the rim crest. Scorch kinds: the mark's radius. */
  radius: number;
  /** MarkKind, or 'lava' (= molten). Unknown kinds make a crater. */
  kind?: MarkKind | 'lava' | (string & {});
  /** Rim height (m); default clamp(0.12 rc, 0.2, 12). */
  rim?: number;
  /** Bowl depth (m) for real terrain cuts; default 0.25 rc. */
  depth?: number;
  /** Burning debris in the bowl (big ones). */
  fire?: boolean;
  /** Who made it ('chaos.meteor', 'eruption'…): meteors / lava come out molten. */
  source?: string;
  /** false = never cut the terrain (rim mesh instead); true = cut it whatever its size (open terrain only). */
  cut?: boolean;
  /** Initial molten heat 0..1 (default by kind / source). */
  heat?: number;
}

export interface CratersStats {
  marks: number;
  craters: number;
  colliders: number;
  ponds: number;
  cuts: number;
  pending: number;
  merged: number;
  sunk: number;
}

export interface ICraters {
  /** A crater (or scorch, see the header). Returns its id (−1 = nothing made: water, disabled). */
  add(o: CraterAdd): number;
  /** A flat decal only; `life` s (default: scorch 180, glitter 60, others permanent until the cap). */
  mark(position: THREE.Vector3, radius: number, kind: MarkKind, life?: number): void;
  /** Everything goes (D01 restore does it). Terrain cuts heal with the terrain (it listens to damage.restored). */
  clear(): void;
  /**
   * One crater / mark goes at once (T2-N05 rewind: dug after the cursor; ids from 'craters.added' / add()). Its rim,
   * colliders, pond and decal go; a real terrain bowl stays (W06 has no per-modifier removal). false = no such id.
   */
  remove(id: number): boolean;
  /** T5 hook (FR-0006): live craters (not scorch marks) within r m of an ABSOLUTE point (`damage X Z`). */
  cratersNear?(ax: number, az: number, r: number): number;
  readonly stats: Readonly<CratersStats>;
  /** FR-0017: the biggest live crater (ABSOLUTE centre), the one the cap never drops; null = none. */
  biggest?(): { id: number; r: number; ax: number; az: number } | null;
  /** Rain fill of every crater pond, 0..1 of the maximum (`crater fill`): returns the craters filled. */
  fill(f: number): number;
  /** The video-maker verb (`crater …`): args = the words after it. */
  command(args: string[]): string;
}

declare module '../../core/events' {
  interface GameEvents {
    /** A crater / mark appeared (its ground was sampled). position LOCAL (REUSED: copy it), radius = rc (mark: its radius). */
    'craters.added': { id: number; kind: MarkKind; position: THREE.Vector3; radius: number; rim: number; cut: boolean };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    craters: ICraters;
  }
}

declare module '../../game/contracts' {
  interface GameContext {
    /** D04 craters & scorch marks (src/features/craters). */
    craters?: ICraters;
  }
}
