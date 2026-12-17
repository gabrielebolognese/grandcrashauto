import { defineFeatureConfig } from '../../game/features';

/** T5-N06 · Viaduct Works (CONFIG.features.works, live in ?debug; read at use time). Placement numbers (chance,
 *  offset, spans, heights, grades) live in `WORKS` (src/highway/net/works.ts): chunkBuild reads them too. */
export const WORKSCFG = defineFeatureConfig('works', {
  /** full site (meshes, D03, colliders, the Launcher) within nearRadius (m), dropped beyond dropRadius */
  nearRadius: 1600,
  dropRadius: 2200,
  /** far LOD (one merged low mesh for all far sites) within farRadius */
  farRadius: 6000,
  /** Launcher cycle (s game time); 0 = paused */
  cycleS: 120,
  /** the unzip front speed (m/s) */
  unzipSpeed: 30,
  /** D01 hit points */
  pierHp: 2600,
  capHp: 1200,
  launcherLegHp: 1400,
  slingHp: 300,
  trolleyHp: 500,
  /** span mass (kg): a 40 m precast box girder */
  spanMass: 900000,
  /** girder drop: F01 blast radius / power fraction, shockwave + dust ring reach */
  girderBlast: 30,
  girderPower: 0.7,
  girderRing: 70,
  /** gap jump assist: minimum speed (m/s) and cone half-angle (deg) */
  assistV: 25,
  assistCone: 16,
  /** N06-b run-up: lateral alignment over the last approachM before the lip (rate 1/s) */
  approachM: 160,
  alignRate: 2.2,
  /** N06-b flight (R05 aim assist): target metres onto the far deck, lip kick cap (m/s), max horizontal homing and
   *  upward help (m/s²), slow-mo over the middle of the gap (scale, real s) */
  gapLand: 18,
  gapKick: 12,
  gapHoming: 8,
  gapLift: 7,
  gapSlow: 0.4,
  gapSlowS: 0.9,
  /** N06-b: outran the unzip off a mid-air end: slow-mo scale, real s */
  outranSlow: 0.35,
  outranSlowS: 1.3,
  /** slow-mo when the unzip front comes within one span of the car: scale, seconds (real) */
  slowmo: 0.5,
  slowmoS: 1,
  /** build slice (ms per frame) */
  budgetMs: 1.5,
  /** spare girders in the yard wake as dynamic bodies within this distance */
  yardWakeR: 300,
});
