import { defineFeatureConfig } from '../../game/features';

/**
 * D08 · Gas mains & pipelines: CONFIG.features.gasmains (live in ?debug: read at use time, never copy values out).
 * docs/part4/D08.md. Distances in m, speeds in m/s, times in GAME seconds.
 */
export const GAS = defineFeatureConfig('gasmains', {
  // ── network ──
  /** Gas main offset from the street centreline (m, each side on wide streets, one side on two-lane ones). */
  mainOffset: 2.5,
  /** Manhole spacing range along a main (m, deterministic per edge). */
  spacing: [40, 70] as [number, number],
  /** Share of intersections with a shutoff valve box (an intact one stops the front). */
  valveChance: 0.3,
  /** Building gas meters: a lot gets one when a main node is within this (m). */
  meterReach: 45,
  /** Pipelines: offset from the highway centreline (m), frame spacing (m), pipe centre height above ground (m), pipe Ø. */
  pipeOffset: 25,
  frameSpacing: 18,
  pipeHeight: 3.2,
  pipeDiameter: 1.2,
  /** One pumping station per this many m of pipeline on average (spheres Ø 20–30 m). */
  stationEvery: 5000,
  /** Pipeline instances are drawn (and registered with D01) within this distance (m). */
  pipeDrawRadius: 1600,
  /**
   * Z08-e window: highway / town edges are laid as gas nodes only within `windowBuild` m of the camera and freed
   * beyond `windowDrop` m (re-laid deterministically on the way back), so the net never grows with distance travelled.
   */
  windowBuild: 7000,
  windowDrop: 9000,

  // ── ignition ──
  /** A D01 explosion of radius ≥ this within `igniteReach` (+ ¼ of its radius) of a node lights it. */
  igniteMinRadius: 3,
  igniteReach: 4,
  /** Car impact speed (m/s) that lights a valve / meter it hits (within 3 m). */
  crashSpeed: 25,
  /** Bullet on a pipeline span: jet-fire leak for this long (s), then the rupture. */
  jetLeakS: 8,

  // ── front ──
  speedCity: 80,
  speedPipe: 150,
  /** Branch continuation chance at a junction (the straightest branch always continues). */
  branchP: 0.75,
  /** Max main length burnt per ignition (m). */
  maxCity: 1200,
  maxPipe: 6000,
  /** Pipeline fireball spacing (m). */
  pipeBlastEvery: 30,
  /** Meter nodes reached: chance of a building gas blast (one floor's facade + fire). */
  meterBlastP: 0.15,
  /** Manhole blast: D01 radius / impulse, car flip Δv up range (m/s) + spin (rad/s) within flipR. */
  blastRadius: 6,
  blastImpulse: 14,
  flipR: 5.5,
  flipUp: [7, 12] as [number, number],
  flipSpin: [2.5, 5] as [number, number],
  /** Windows within this of a popping manhole (D06). */
  glassR: 25,
  /** Fire geyser height (m) and duration (s) ranges. */
  geyserH: [8, 15] as [number, number],
  geyserS: [2, 4] as [number, number],

  // ── covers ──
  /** Physical cover discs by quality (extra covers fly visual-only). */
  coversPhysical: { low: 8, medium: 16, high: 24 },
  coverUp: [18, 30] as [number, number],
  /** Landed covers lie there this long (s) before they fade (restore re-seats them at once). */
  coverRestS: 90,

  // ── storage spheres ──
  bleveFireball: 80,
  bleveReach: 600,
  bleveKnock: 300,
  shellsPhysical: { low: 0, medium: 2, high: 4 },
  pipeDebrisPhysical: { low: 2, medium: 5, high: 8 },

  // ── leaks ──
  /** Grid side (cells) by quality and cell size (m). */
  leakGrid: { low: 8, medium: 12, high: 16 },
  leakCell: 8,
  /** Gas released per second at the source cell (concentration units). */
  leakRate: { small: 0.35, big: 0.9 },
  diffusion: 0.18,
  /** Concentration a cell needs to burn (connected cells ≥ this detonate together). */
  leakIgnite: 0.3,
  /** Max fireballs of one fuel-air explosion. */
  leakBlasts: 40,
  /** Live leaks at once (oldest goes). */
  maxLeaks: 4,
});
