import { defineFeatureConfig } from '../../game/features';

/** T8-N07 · Human Tide tunables: CONFIG.features.tide (live in ?debug). Read at use time. */
export const TIDE = defineFeatureConfig('tide', {
  /** People caps: desktop / phones / low quality. */
  cap: 20000,
  capPhone: 5000,
  capLow: 2500,
  /** Pour: people per second out of the burst ring, ring radius (m), outward speed (m/s). */
  pourRate: 5000,
  pourRing: 7,
  pourSpeed: 7,
  /** God item sizes. */
  small: 5000,
  medium: 10000,
  big: 20000,
  /** U / tide more: people added to a live tide. */
  more: 2000,
  /** Grid: cell (m) and side (cells), desktop / phones. */
  cell: 2,
  side: 384,
  cellPhone: 3,
  sidePhone: 224,
  /** Fixed sim rate (Hz) and max sub-steps per frame. */
  hz: 30,
  maxSteps: 3,
  /** Run speed range (m/s) and goal relaxation time (s). */
  runMin: 4,
  runMax: 7,
  relax: 0.7,
  /** Pressure: accel (m/s²) per (people/m²)/m of density gradient; density where one layer is full (people/m²). */
  pressure: 6.5,
  layer: 2.5,
  /** Each extra layer adds this much pile height (m). */
  layerH: 0.55,
  /** Max speed (m/s), wander (m/s). */
  maxSpeed: 10,
  wander: 0.9,
  /** In water: speed factor. */
  swimK: 0.3,
  /** Steepest step a crowd walks up between cells (m per m of cell). */
  slope: 0.7,
  /** Pour-along-the-view goal distance (m). */
  lineDist: 650,
  /** Lead: the field follows you when you moved this far (m). */
  leadMove: 6,
  /** Climbing: min layers at the base, front rate (m/s per layer of pressure above the min), climber speed (m/s). */
  climbLayers: 3,
  climbRate: 0.6,
  climbSpeed: 2.2,
  /** Chance per sim step a pushing body at a wall starts climbing (× layers). */
  climbChance: 0.012,
  /** Topple: people on a building per metre of its height; glass bursts every N floors. */
  toppleK: 30,
  glassFloors: 3,
  /** Hits: min speed (m/s), ragdolls per hit, per blast; drag (N per (people/m²)·(m/s)²·m²), max drag (g). */
  hitSpeed: 6,
  hitRagdolls: 12,
  blastRagdolls: 30,
  drag: 55,
  dragMaxG: 0.6,
  /** Surfing: min layers under you; carried bodies cap. */
  surfLayers: 2,
  carried: 24,
  /** Pyramid: rise speed (m/s), height (m) desktop / phones / with 20 k people. */
  pyramidRise: 1.5,
  pyramidH: 40,
  pyramidHPhone: 25,
  pyramidHBig: 80,
  /** Drain: edge decay (fraction / s) and walk-off time (s). */
  drainS: 20,
  /** Near band: detailed people cap desktop / phones and max distance (m). */
  nearCap: 320,
  nearCapPhone: 96,
  nearDist: 60,
  /** Far people drawn up to (m). */
  farDist: 1200,
  /** GPU re-anchor period (s): every person is re-read from the sim this often. */
  refreshS: 0.25,
  /** T8-N07-b: real C01 bodies for the nearest piled people (shoulder-climbs, hands up): count desktop / phones, max distance (m, 0 = off). */
  hands: 40,
  handsPhone: 12,
  handsDist: 34,
  /** T8-N07-b: people farther than this from the camera step at 15 Hz (every other 30 Hz step, alternating halves); 0 = off. */
  farBand: 160,
  /** T8-N07-b wave-riding: carried (on foot or the hero) with Lead on, the tide runs toward a point this far ahead of you (m), and carries you × waveK. */
  waveAhead: 36,
  waveK: 1.6,
  /** T8-N07-b: soot of a person at a blast's edge… core (0..1), fade per second. */
  sootBlast: 1,
  sootFade: 0.015,
});
