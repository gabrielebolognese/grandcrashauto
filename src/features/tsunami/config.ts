import { defineFeatureConfig } from '../../game/features';

/** E04 · Tsunami (docs/part4/E04.md). CONFIG.features.tsunami, read at use time (live in ?debug). */
export const TC = defineFeatureConfig('tsunami', {
  /** Front speed = clamp(√(g · depth) · speedK, cMin, cMax) m/s (the real √(gh) is slow for a short-form toy). */
  speedK: 2.4,
  cMin: 12,
  cMax: 140,
  /** Spreading reference (m): A = A0 · √(max(R0, spreadR0) / r) · shoaling (the spec's R0 = crater radius ≥ 40 m). */
  spreadR0: 400,
  /** Green's-law shoaling (d0 / d)^¼ clamped to this range. */
  shoalMin: 0.7,
  shoalMax: 2.6,
  /** Amplitude cap 0.8 · max(depth, capDepthFloor) + 4: near the shore the wave STANDS UP to a ~40 m wall. */
  capDepthFloor: 45,
  /** Samples dead beyond this radius (m) from the source. */
  maxR: 30000,
  /** A shadowed sample (blocked by an island) comes back by diffraction this far past where it died (m). */
  diffraction: 300,
  /** Run-up: Ru = runupK · A_shore above the still water; inland ≤ runupMax m. */
  runupK: 2.8,
  runupMax: 2500,
  /** Surge speed inland at the shore: clamp(surgeBase + surgeA · A, 10, surgeMax) m/s × (1 − climb / Ru). */
  surgeBase: 6,
  surgeA: 1.1,
  surgeMax: 48,
  /** Backwash: holdS after the peak run-up the flow reverses at backwashK strength for backwashS seconds. */
  hold: [12, 20] as [number, number],
  backwashK: 0.4,
  backwashS: 15,
  /** Drawdown: a front ≥ drawdownMinA reaching a shore within drawdownReach of the camera pulls the sea back. */
  drawdown: true,
  drawdownMinA: 8,
  drawdownReach: 3000,
  /** Bodies pushed: per 10 Hz tick at most, and how far from the camera fronts push at all (m). */
  maxRiders: 40,
  pushRange: 1600,
  /** D01 'flood' along the surge fronts near the camera: every floodEvery s, per sample round-robin, ≤ floodPerTick. */
  floodEvery: 0.2,
  floodPerTick: 4,
  floodRange: 3000,
  /** Whole-wave life (s); limits: 2 at once, mega waves (A0 ≥ megaA0) only 1. */
  life: 420,
  maxWaves: 2,
  megaA0: 150,
  /**
   * Event sources (`tsunami auto on|off`): D01 water hits with radius ≥ minBlastR; plane impacts on water ≥ minPlaneJ;
   * meteors giant+. FR-0013: minBlastR sits above every conventional warhead (missiles, bombs, the 60 m sky lance, a
   * 110 m ship magazine): those make F09's splash + ring waves only. Nukes (Sunbreaker 280 m, full 700 m) still count.
   */
  sources: true,
  minBlastR: 250,
  minPlaneJ: 5e9,
  /** Named sizes for commands / menu (A0 m). */
  sizes: { small: 15, big: 45, mega: 160 } as Record<string, number>,
  /** Director shot at landfall / drawdown. */
  director: true,
});
