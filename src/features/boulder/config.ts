import { defineFeatureConfig } from '../../game/features';

/** Y03 · Giant boulder run: live tunables (CONFIG.features.boulder, ?debug). Read at use time. */
export const BOULDER = defineFeatureConfig('boulder', {
  /** Radius (m) of the next boulder (the god-menu slider / `boulder radius R`), clamped to [minR, maxR]. */
  radius: 50,
  minR: 20,
  maxR: 80,
  /** Rock density (kg/m³): momentum maths only (never a Rapier mass). */
  density: 2600,
  /** Max boulders at once (phones: maxMobile). The oldest crumbles into rubble. */
  max: 3,
  maxMobile: 1,
  gravity: 9.81,
  /** Rolling resistance × g, air drag Cd (½ρ Cd A v²), speed cap (m/s). */
  rollRes: 0.04,
  cd: 0.5,
  airRho: 1.2,
  maxSpeed: 70,
  /** Bounce restitution (normal speed kept) and the normal speed (m/s) under which a landing becomes rolling. */
  restitution: 0.25,
  rollOnBelow: 4,
  /** Rest: speed < restSpeed on a slope < restSlope (deg) for restS seconds. */
  restSpeed: 0.5,
  restSlope: 3,
  restS: 3,
  /** Ground sampling ring: × R (4 samples) + the centre. */
  sampleK: 0.45,
  /** Damage while moving faster than damageMinSpeed: every damageEvery s, radius × R ahead of the centre. */
  damageMinSpeed: 3,
  damageEvery: 0.1,
  damageRadius: 0.6,
  /** Impulse = speed × √(mass in tonnes), capped (D01 caps pushes itself). */
  impulseCap: 40000,
  /** terrain.blastTrees radius × R, every treeStep × R of travel. */
  treeRadius: 0.7,
  treeStep: 0.3,
  /** Traffic (R04) blast near the contact: radius × R, strength. */
  trafficRadius: 0.9,
  trafficStrength: 2.5,
  /** Big bounces: a drop > shockDrop m lands with an F02 ring (reach × R/50, push Δv) + a D04 crater (× R). */
  shockDrop: 20,
  shockReach: 85,
  shockDv: 15,
  craterK: 0.45,
  /** Rolling trail: a D04 dirt mark (× R) every markStep × R of travel, kept markLife s. */
  markK: 0.42,
  markStep: 0.9,
  markLife: 420,
  /** Dust: big puffs every dustEvery s scaled by speed (low quality × dustLow); shed rocks every shedEvery s. */
  dustEvery: 0.15,
  dustLow: 0.4,
  shedEvery: 0.6,
  /** Water: drag × waterDrag (per second), sink speed (m/s). */
  waterDrag: 1.6,
  sinkSpeed: 3,
  /** Peak search: radius (m), coarse grid (m), candidates refined, preferred drop (m), path run (m). */
  searchR: 5000,
  searchStep: 220,
  candidates: 8,
  minDrop: 300,
  minRun: 2000,
  /** Downhill preview: samples, step (m), seconds shown in the world. */
  previewSamples: 400,
  previewStep: 15,
  previewS: 10,
  /** RELEASE chip (phones) visible for chipS after a spawn. */
  chipS: 20,
  /** Watch camera: distance behind × R/50, side, height (m). */
  camBack: 120,
  camSide: 70,
  camUp: 38,
  /** Slow-mo dip on drops > slowmoDrop m within slowmoRange m of the camera. */
  slowmoDrop: 40,
  slowmoRange: 900,
});
