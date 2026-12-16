import { defineFeatureConfig } from '../../game/features';

/** B03 · Temperate forest live module (CONFIG.features.forest, live in ?debug). Read at use time. */
export const CFG = defineFeatureConfig('forest', {
  /** Lookout towers: drawn within `drawR`, colliders + D01 within `bodyR` (m), HP (a rocket / a car at ~100 km/h / a
   *  plane fells one), the collapse's slow-mo dip within `slowMoRange` of the camera. */
  lookout: { drawR: 4500, bodyR: 500, hp: 260, slowMo: 0.35, slowMoS: 1.6, slowMoRange: 600, burnS: 9 },
  /** Logging camps: built within `buildR`, colliders + D01 within `bodyR` (m); pile HP (a hit that releases the logs). */
  camp: { buildR: 1800, bodyR: 600, pileHp: 60, delayS: 1.4 },
  /** Timber slide: the log pool (bodies; low quality caps at `lowMax`), log mass (kg), friction, restitution, kick
   *  down the chute (m/s), every log frozen by `freezeS` s (or asleep), frozen logs kept (oldest go first). */
  logs: { max: 60, lowMax: 24, mass: 2600, friction: 0.55, restitution: 0.12, kick: 7, spread: 0.65, freezeS: 22, frozenMax: 240, crushEvery: 0.25 },
  /** Cabin chimney smoke: the nearest cabins within `radius` m puff every `every` s. */
  chimneys: { radius: 420, max: 3, every: 1.4 },
  /** The forest's side of a D05 wildfire (fire.ts). `forest fire`: ignition points every `frontStep` m (radius
   *  `frontR` m, head start `frontI` 0..1). Burning trees come down at D05's nearest fires within `fellRange` m of the
   *  camera: per 1 Hz cluster report a `fellChance` × size × heat chance, ≥ `fellEvery` s apart, in cells hotter than
   *  `fellHeat`, the tallest tree within `fellPick` m (≥ `fellMinH` m, else whatever stands there), bent downwind by
   *  wind × `fellWind`, a `fellR` m charred topple. Where a crown lands: a crush + a spot fire (`spotR` m, `spotI`).
   *  Lookouts check D05 at their legs every `lookoutCheckS` s. */
  fire: {
    frontStep: 12,
    frontR: 9,
    frontI: 1,
    fellRange: 1400,
    fellMinCells: 3,
    fellChance: 0.6,
    fellEvery: 1.4,
    fellHeat: 0.3,
    fellPick: 10,
    fellMinH: 7,
    fellWind: 0.06,
    fellR: 2.6,
    spotR: 6,
    spotI: 0.9,
    lookoutCheckS: 0.5,
  },
});
