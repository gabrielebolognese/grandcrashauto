import { defineFeatureConfig } from '../../game/features';

/** B08 · Arctic live module (CONFIG.features.arctic, live in ?debug). Read at use time. */
export const CFG = defineFeatureConfig('arctic', {
  /** The module wakes while the arctic is within this many m (terrain.biomeWeightNear). */
  reach: 4000,
  ice: {
    /** Ice tiles exist while the ocean shows at least this much ice (the camera biome's water.ice weight). */
    minVisible: 0.5,
    /** Physics window radius (m; low quality ×0.7), recentred every `step` m of focus travel. */
    radius: 200,
    step: 32,
    /** Row depth (m, along Z) and column step (m, along X: runs are cut at the crack mask's resolution). */
    row: 8,
    col: 2,
    /** Max static ice colliders (rows × runs, the farthest rows are skipped). */
    maxColliders: 160,
    rowsPerStep: 8,
    /** Ice slab thickness (m) below the top (the top = water level + SEA_ICE.top). */
    thick: 1,
    friction: 0.08,
    /** Tyre grip on sea ice (cars / heavy trucks over 6 t). */
    grip: 0.25,
    gripHeavy: 0.4,
    /** Minimum water under a column (m) for ice there. */
    minDepth: 0.4,
    /** No ice physics while the focus is higher than this above the ice (a jet at altitude). */
    maxAgl: 260,
  },
  mask: {
    /** Crack mask texels per side (low: 128) × 2 m. */
    res: 256,
    lowRes: 128,
    texel: 2,
    /** Recentre when the focus is this far (m) from the window centre. */
    recentre: 48,
    /** Fill budget (ms per frame) for newly entered strips. */
    budgetMs: 1,
    /** Crack segments kept (ring) / open holes kept. */
    maxSegs: 6000,
    maxHoles: 48,
  },
  quake: {
    /** Blasts smaller than this radius (m) only crack the ice, no hole. */
    minR: 6,
    /** Radial cracks per blast, length × R, branch chance per step, speed (m/s). */
    arms: [6, 12] as [number, number],
    length: [3, 8] as [number, number],
    branch: 0.16,
    speed: 300,
    /** Hole radius = holeK × R (ice removed), open-crack width near the centre (m). */
    holeK: 0.6,
    openWidth: 4.5,
    /** Pressure ridge ring at ridgeK × R (slabs heave up; not on low quality). */
    ridgeK: 1.25,
    ridgeSlabs: 44,
    /** Crack glow (cold blue) after a quake (s). */
    glowS: 2.5,
    /** Slow-mo for big quakes (R ≥ this) near the camera. */
    slowmoR: 30,
  },
  floes: {
    max: 16,
    maxLow: 8,
    size: [7, 15] as [number, number],
    /** Floes sink / fade after this many seconds. */
    life: 90,
  },
  load: {
    /** Bodies heavier than this (kg) standing or slower than `speed` m/s crack the ice within `seconds`. */
    mass: 40000,
    speed: 20,
    seconds: 2.6,
    every: 0.2,
  },
});
