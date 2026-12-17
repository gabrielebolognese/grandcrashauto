import { defineFeatureConfig } from '../../game/features';

/** B07 · Savanna live module (CONFIG.features.savanna, live in ?debug). Read at use time. */
export const CFG = defineFeatureConfig('savanna', {
  /** The module wakes while the savanna is within this many m (terrain.biomeWeightNear). */
  reach: 3000,
  devil: {
    /** Hot afternoons (clock hours) in clear / few-clouds weather spawn devils around you. */
    auto: true,
    hours: [12, 17] as [number, number],
    /** Live devils on medium / high (low: 2). */
    autoMax: 4,
    /** Height range (m), drift speed (m/s), life (s). */
    height: [100, 300] as [number, number],
    speed: [4, 8] as [number, number],
    life: [60, 120] as [number, number],
    opacity: 0.75,
    /** Lift field: radius (m), swirl speed (m/s), updraft (m/s), hold height (m), velocity grip, mass cap (kg), bodies. */
    force: true,
    liftR: 25,
    swirl: 16,
    updraft: 9,
    liftH: 6,
    grip: 2.6,
    maxMass: 6000,
    maxLifted: 12,
    /** The synthesized roar (B07 sound.ts) + the gust / camera shake when a devil grabs your car. */
    sound: true,
    shake: 0.45,
  },
  /** Herds stampede away from a burning grass fire (D05 'wildfire.cluster') near the savanna. */
  fireFlee: true,
  waterhole: {
    /** Herds gather at the waterholes of the herd zones (def herdZonesInRect) within `within` m of you (C05 herds). */
    on: true,
    within: 2600,
    /** Dropped beyond this distance (m); live gatherings at once; animals per gathering by quality (low / medium / high). */
    drop: 4200,
    max: 2,
    animals: [50, 130, 220] as [number, number, number],
  },
  crossing: {
    /** Auto crossing every N game minutes while you are within `near` m of the ford. */
    everyMin: 10,
    near: 4000,
    /** Herds of the column (species, count) and the column spacing (m). */
    herds: [
      ['strider', 160],
      ['leaper', 150],
      ['ox', 110],
    ] as [string, number][],
    spacing: 260,
    /** Approach / exit lengths (m) and the herds' life after reaching the end (s). */
    approach: 1400,
    exit: 1600,
    keepS: 240,
    /** The column sweeps cars standing in the ford: acceleration (m/s²) within `sweepR` m. */
    sweep: 7,
    sweepR: 28,
  },
  lion: {
    /** Boulder radius (Y03 clamps it 20–80) and the spawn distance (m). */
    radius: 20,
    spawnWithin: 1800,
  },
});
