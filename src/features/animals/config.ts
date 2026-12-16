import { defineFeatureConfig } from '../../game/features';

/** C05 animals (birds slice): CONFIG.features.animals, live in ?debug. Read at use time. */
export const ANIMALS = defineFeatureConfig('animals', {
  /** Bird flocks on at all (commands still work when ambient life is off). */
  birds: true,
  /** Ambient bird life: pigeons on city plazas, gulls over coasts and beaches, dusk murmurations, passing geese. */
  ambient: true,
  /** Bird budget per quality (phones × mobileBirds). */
  birdsLow: 600,
  birdsMedium: 1200,
  birdsHigh: 2000,
  mobileBirds: 0.6,
  /** Seconds a fallen bird lies on the ground before it fades. */
  lieSeconds: 40,
  /** A plane / hero / anything fast passing within this many metres of a flock scatters it. */
  scatterReach: 40,
  /** Bird strike: chance per engine that swallowed birds in one pass to catch fire. */
  strikeChance: 0.35,
  /** Seconds of the bird-strike slow-mo (0 = off). */
  strikeSlowmo: 0.7,
  /** Explosions: birds within radius × knockK + 5 m are knocked out of the sky; flocks within × startleK + 150 scatter. */
  knockK: 3,
  startleK: 25,
  /** Ground flocks (pigeons, beach gulls) take off when something moves within 6 + speed × flushK metres. */
  flushK: 0.9,
  /** Ambient: dusk window (clock hours) for murmurations, geese every ~N s by day. */
  duskFrom: 16.75,
  duskTo: 20.25,
  geeseEvery: 150,
  sound: true,
  volume: 0.55,
});

export const birdBudget = (level: string, mobile: boolean): number => {
  const b = level === 'low' ? ANIMALS.birdsLow : level === 'high' ? ANIMALS.birdsHigh : ANIMALS.birdsMedium;
  return Math.max(50, Math.round(b * (mobile ? ANIMALS.mobileBirds : 1)));
};
