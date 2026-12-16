import { defineFeatureConfig } from '../../game/features';

/** P03 jet weapons tunables: CONFIG.features.jetweapons (live in ?debug). Read at use time. */
export const JCFG = defineFeatureConfig('jetweapons', {
  /** Gunsight: the target box turns green inside gunRange (m) with the lead pip within pipDeg of the gun cross. */
  gunRange: 1200,
  pipDeg: 1.5,
  /** Aim assist (deg): the cannon fires at the pip while it is this close to the gun cross. */
  assistDeg: 2.5,
  /** Gunsight targets: planes / helis within sightRange (m) and sightCone (deg) of the nose. */
  sightRange: 2600,
  sightCone: 14,
  /** LCOS range bar: a full circle = this many metres. */
  rangeBar: 2000,
  /** The cannon kill beat: the first structural break by your cannon within `range` m of the camera → slow-mo + shake. */
  killBeat: { range: 2600, scale: 0.4, seconds: 0.9 },
  /**
   * Flares (H / pad D-pad → / phone FLARES): `perBurst` per press (3 per side, `kick` m/s sideways + down on top of your
   * velocity), a press every `cooldownS`, burn `burnS`, a heat-seeker decoy (heat 1.4) for `heatS`; every hostile homing
   * missile within `divertR` m diverts with probability `divertP` per burst. Holding `wingsHoldS` = ANGEL WINGS: `wings`
   * flares in two curling arcs, one pair every `wingsGapS`. Smoke puffs ≤ smokePerS in total.
   */
  flares: {
    cooldownS: 1.5, perBurst: 6, kick: 25, pairGapS: 0.06, burnS: 4, heatS: 3, heat: 1.4, drag: 0.9, gravity: 0.55, size: 2.6,
    smokePerS: 48, divertR: 2000, divertP: 0.75, wingsHoldS: 1, wings: 24, wingsGapS: 0.06,
  },
});
