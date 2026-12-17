import { defineFeatureConfig } from '../../game/features';

/** T6-N02 · Crash Lab: live-tunable numbers (CONFIG.features.crashlab). Read at use time. */
export const CRASHLAB = defineFeatureConfig('crashlab', {
  /** Site search: ABSOLUTE ring NE of the city (m), strip length (rail + hall + run-off), max slope. */
  site: { minR: 2000, maxR: 5000, rail: 1400, portableRail: 800, maxSlope: 0.02, buildR: 2000, dropR: 2600 },
  /** Speeds: default km/h, min, max, the snap ladder. */
  speed: { kmh: 120, min: 50, max: 1235, snaps: [50, 64, 100, 120, 200, 400, 800, 1235] },
  /** Sled: ramp time = clamp(v / rampK, rampMin, rampMax) s, coast distance m, water brakes m before the target.
   *  Slower tests ride at `transitKmh` first, the water brakes (`decel` m/s²) take them to the test speed for the
   *  last max(30 m, `finalS` s of the test speed): a 120 km/h test takes ~11 s from FIRE, not 40. */
  sled: { rampK: 90, rampMin: 1.2, rampMax: 4.5, coast: 60, brakeGap: 2, deck: 1.05, transitKmh: 800, decel: 100, finalS: 1.6 },
  /** Timing gate: trigger lead (game s before contact), hold scale, hold real s, ease in / out real s, then a
   *  lingering slow scale for `lingerS` real s (the dummies flying). The lead covers the ease-in (~0.04 game s pass
   *  while the scale falls), so the contact itself lands in the deep hold. */
  gate: { lead: 0.05, minDist: 0.25, maxDist: 18, scale: 0.03, holdS: 2.0, easeIn: 0.08, easeOut: 0.5, linger: 0.3, lingerS: 1.6 },
  /** Hit: crush length m (contact time), D01 impulse = m (t) · v · impulseK, radius = 2 + v / radiusDiv. */
  hit: { crush: 0.75, impulseK: 0.6, radiusDiv: 120, splitFrom: 200, splitSpan: 400, beltKmh: 70, machKmh: 1200, machKeep: 0.35 },
  /** Block: breaks above this energy (MJ, = a 1.5 t car at 250 km/h), mass t. */
  block: { breakMJ: 3.62, massT: 90 },
  /** Tower falls on the hall above this speed (km/h, 1.5 t; scaled by energy). */
  tower: { fallKmh: 300, height: 40 },
  /** Dummies: count when on, eject up m/s, velocity keep, measure timeout s. */
  dummies: { count: 2, up: 2, keep: 0.9, measureS: 9 },
  /** Results card delay after the hold (real s). */
  card: { delay: 2 },
  /** Camera: booth distance m, fov, overhead gantry height, aftermath lens distance right of the rail (behind the stand). */
  cam: { booth: 16, fov: 30, overheadH: 22, after: 36.5 },
});
