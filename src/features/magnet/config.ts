import { defineFeatureConfig } from '../../game/features';

/** Y08 · helicopter magnet: CONFIG.features.magnet (live in ?debug; read at use time). */
export const MAGNET = defineFeatureConfig('magnet', {
  /** disc radius / height (m), mass (kg) */
  radius: 1.2,
  height: 0.45,
  mass: 1200,
  /** slings: shackle height above the disc's top (m) */
  slings: 1.1,
  /** cable (hook → shackle), m */
  cableMin: 6,
  cableMax: 40,
  cableStart: 10,
  winchSpeed: 4,
  /** pull: F = force × (1 − d / reach)² toward the magnet's centre */
  reach: 6,
  force: 80000,
  /** contact distance that locks a fixed joint (m from the disc surface) */
  lockDist: 0.4,
  /** total load the magnet can lift (kg); heavier things are pulled but never lifted */
  capacity: 40000,
  /** queries per second while ON, candidates kept per query */
  queryHz: 10,
  maxCand: 30,
  maxJoints: 12,
  /** the heli feels min(feelShare × load, feelMax × its own mass) of the weight: the rest is "magnet lift" */
  feelShare: 0.15,
  feelMax: 0.35,
  /** strain: the reaction of the pulls on the disc is capped at this × the heli's weight */
  strainMax: 0.55,
  /** linear / angular damping added to held bodies (calmer swing) */
  loadDamp: 0.12,
  /** supermagnet: hold this long, lasts superS, reach / force ×, max objects in the clump */
  superHoldS: 1.5,
  superS: 3,
  superReach: 25,
  superMul: 4,
  superMax: 12,
  /** clump lock: centre distance < clumpBase + clumpStep × held */
  clumpBase: 3.2,
  clumpStep: 0.55,
  /** released objects: CCD for ccdS; contact above impactSpeed = a D01 impact */
  ccdS: 20,
  impactSpeed: 25,
  /** swinging loads: a step's velocity loss above this = a D01 impact (wrecking ball) */
  swingHit: 8,
  /** drop cam + slow-mo for drops from above this height (m above the ground) */
  filmFromH: 150,
  slowScale: 0.4,
  slowS: 0.8,
  /** D01 impact damage multiplier on drop impacts (impulse = speed × √(mass t)) */
  dropK: 1,
});
