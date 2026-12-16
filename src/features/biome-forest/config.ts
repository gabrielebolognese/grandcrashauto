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
  /** The crown fire (TODO(D05) stand-in): seeds by quality, merge distance (m), seed life (s), spread interval (s),
   *  spreads per seed, spread distance (m), chance a burnt tree comes down per check, ground fires by quality
   *  (fx.fuelFire emitters + their pooled lights), within `visualR` m of the camera. */
  fire: {
    max: { low: 20, medium: 36, high: 48 },
    merge: 14,
    lifeS: [38, 70],
    spreadS: [2.6, 4.2],
    spreads: 3,
    spreadDist: [11, 19],
    fellChance: 0.4,
    ground: { low: 5, medium: 10, high: 16 },
    visualR: 1500,
  },
});
