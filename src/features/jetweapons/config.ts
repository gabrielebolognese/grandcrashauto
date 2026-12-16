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
});
