import { defineFeatureConfig } from '../../game/features';

/** B04 · Alpine live module (CONFIG.features.alpine, live in ?debug). Read at use time. */
export const CFG = defineFeatureConfig('alpine', {
  on: true,
  /** The alps are near (biome weight within `reach` m) → resorts within `view` m are built, dropped past view × drop. */
  reach: 9000,
  view: 7000,
  dropMul: 1.3,
  /** Low quality: the resort without lamps / balconies, one gondola. */
  chalet: { hp: 150, hotelHp: 240, storey: 2.7 },
  /** Ski jump: speed assist on the in-run toward `assistSpeed` m/s (≤ `assistAccel` m/s² on top of gravity / the
   *  engine), the take-off slow-mo (scale, seconds, only within `slowMoRange` m of the camera), deck HP. */
  jump: { assistSpeed: 58, assistAccel: 7, slowMo: 0.45, slowMoS: 1.1, slowMoRange: 900, hp: 320, trestleHp: 180 },
  /** Cable car: cabin speed (m/s), dwell at the stations (s), cabin mass (kg), freeze after the fall (s), cable HP per
   *  25 m segment, plane snag distance (m) / speed (m/s), the fall's slow-mo. */
  cable: { speed: 6, dwell: 12, cabinMass: 3800, freezeS: 20, hp: 45, snagR: 5, snagSpeed: 22, slowMo: 0.4, slowMoS: 1.6, ropeS: 14 },
  /** Avalanche zones: scan radius around you (m), crash trigger (impact strength), cooldown per zone (s). */
  avalanche: { scanR: 3000, crashStrength: 0.55, cooldown: 90, roadR: 260 },
  /** Mountain-hut chimney smoke (scatter 'alpine.hut' within `radius` m). */
  chimneys: { radius: 500, max: 3, every: 1.6 },
});
