import { defineFeatureConfig } from '../../game/features';

/** O03 · Easter-egg islands tunables: CONFIG.features.eggs (live in ?debug). Read at use time. */
export const EGGS_CFG = defineFeatureConfig('eggs', {
  on: true,
  /** Far silhouettes within this range (m), near models (colliders, bodies) within nearRange (dropped at × 1.3). */
  farRange: 13000,
  nearRange: 3500,
  /** First-sighting toast range (m). */
  sightRange: 2000,
  /** Dominoes: bodies within this range of the focus (m); farther, a scripted topple wave (dominoes / s). */
  dominoBodies: 1500,
  dominoRate: 7,
  /** Bowling: car speed (m/s) that knocks the ball loose, the ball's launch speed (m/s). */
  ballKnock: 6,
  ballLaunch: 42,
  /** UFO: damage points before the power-up, power-up seconds, blast radius (m). */
  ufoHp: 2000,
  ufoPowerS: 3,
  ufoRadius: 300,
  /** Duck: buoyancy (× its weight at full submersion), righting torque, tether stiffness. */
  duckFloat: 2.2,
  duckRight: 4,
  duckTether: 0.02,
});
