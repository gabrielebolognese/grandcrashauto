import type * as THREE from 'three';
import type { EruptionScale, RaiseSize } from './config';

/** E01 eruption stages (spec: unrest → blast → plinian → collapse → waning → cooldown; paroxysm adds silence). */
export type EruptionStage = 'unrest' | 'silence' | 'blast' | 'plinian' | 'collapse' | 'waning' | 'cooldown';

export type VolcanoState = 'dormant' | 'rumbling' | 'erupting' | 'blown';

/**
 * One volcano, in B09's record shape (docs/part4/E01.md "Volcanoes"). ABSOLUTE x/z, heights in metres. B09 provides
 * these through `ctx.features.volcanoes`; until B09 lands, E01 raises its own (`local: true`, a W06 cone).
 */
export interface VolcanoRec {
  id: string;
  name: string;
  ax: number;
  az: number;
  baseY: number;
  coneR: number;
  peakY: number;
  craterR: number;
  rimY: number;
  craterFloorY: number;
  lavaY: number;
  state: VolcanoState;
  /** B09 summit sectors exist (blowApart slides them); false for islands and raised cones. */
  sectors: boolean;
  /** A volcanic island (O02): the paroxysm also drops a flank into the sea. */
  island: boolean;
  /** Raised by E01 (W06 modifiers), not a B09 volcano. */
  local: boolean;
  /** E01-b: which source made it (absent = b09 / local by `local`). */
  source?: 'b09' | 'o02' | 'local';
}

/** Where volcanoes come from (B09, or E01's local raised cones). ABSOLUTE coordinates. */
export interface VolcanoSource {
  readonly kind: 'b09' | 'o02' | 'local';
  /** Volcanoes whose crater lies within r (m) of an ABSOLUTE point, nearest first. */
  near(ax: number, az: number, r: number): VolcanoRec[];
  get(id: string): VolcanoRec | null;
  setState(id: string, s: VolcanoState): void;
  /** Steam vents on the flanks (ABSOLUTE x, y, z triplets). */
  ventPoints(id: string): number[];
  /**
   * Rim-to-base fall lines (ABSOLUTE x, y, z triplets per line), then steepest descent beyond the base. May be
   * computed lazily: returns null until ready (call again later).
   */
  fallLines(id: string): number[][] | null;
  /** The summit detonates (B09: sectors slide + caldera; local: a W06 caldera). dir = blast direction (unit XZ). */
  blowApart(id: string, dirX: number, dirZ: number): boolean;
}

declare module '../../core/events' {
  interface GameEvents {
    /** E01: an eruption reached a stage (F03 director, F11 sound, F14 music, E04 / E07 hooks). position LOCAL. */
    eruptionStage: { id: string; stage: EruptionStage; position: THREE.Vector3; scale: EruptionScale };
    /** E01: a lava bomb landed (E07 steam on water, D04 craters). position LOCAL, size = diameter (m). */
    lavaBomb: { position: THREE.Vector3; size: number; onWater: boolean };
    /**
     * E01-b: an island / coastal flank collapse. phase crack (the head scarp splits) → slide (the slab lets go) →
     * splash (it hits the sea; position = the entry) → wave (the tsunami leaves; amplitude = A0 m) → islets (the
     * deposit pokes out of the sea). position LOCAL.
     */
    'eruption.flank': { id: string; phase: 'crack' | 'slide' | 'splash' | 'wave' | 'islets'; position: THREE.Vector3; amplitude: number };
    /** E01-b local tsunami ring (until E04): the wall reached a shore near you (position LOCAL, amplitude m). */
    'eruption.landfall': { position: THREE.Vector3; amplitude: number };
  }
}

/** `eruption status` / gca state. */
export interface EruptionStatus {
  id: string;
  volcano: string;
  stage: EruptionStage;
  scale: EruptionScale;
  /** Seconds since the eruption started (game time). */
  t: number;
  /** Column top above the vent (m). */
  columnTop: number;
  flows: number;
  /** Flow fronts: distance travelled (m) and speed (m/s). */
  flowRun: number[];
  bombs: number;
  bombsLanded: number;
  physical: number;
  blastTrees: number;
  /** Camera distance to the crater (km). */
  km: number;
}

/** Public API on ctx.features.eruption (E02 dives, E08 apocalypse, F06 chaos, B09 `volcano blow`). */
export interface EruptionApi {
  /**
   * Start (or escalate) an eruption. id = a volcano id or 'nearest'. Returns '' or 'error: …'. opts.unrestS = a
   * short unrest (E02: the mountain answers a crater dive 3–6 s after the splash).
   */
  erupt(id: string, scale?: EruptionScale, delayS?: number, opts?: { unrestS?: number }): string;
  stop(id?: string): number;
  restore(id?: string): number;
  status(): EruptionStatus[];
  /** Volcanoes near an ABSOLUTE point (B09's or E01's raised cones). */
  volcanoes(ax: number, az: number, r: number): VolcanoRec[];
  /** Raise a volcano (local cone) centred at an ABSOLUTE point. Returns its record or null (flat zone, too close). */
  raise(ax: number, az: number, size?: RaiseSize): VolcanoRec | null;
  /**
   * E01-b: erupt the nearest volcanic island (a new one rises in the nearest sea when none is within 30 km, or the
   * nearest is already blown and scale = paroxysm). A paroxysm drops a flank into the sea: slab, tsunami, pumice.
   */
  eruptIsland(scale?: EruptionScale, delayS?: number): string;
  /** E01-b: drop a volcano's sea-facing flank now (no eruption needed). Returns '' or 'error: …'. */
  flank(id: string, towardX?: number, towardZ?: number): string;
  /** E01-b: a tsunami from an ABSOLUTE sea point (E04's when it exists, else the local ring). */
  tsunami(ax: number, az: number, A0: number): string;
  /** E02 / E07 reuse: throw one lava bomb (LOCAL position / velocity, diameter m). */
  bomb(p: THREE.Vector3, v: THREE.Vector3, size: number): boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    eruption: EruptionApi;
  }
}
