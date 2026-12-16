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
  // ── herds (cows, horses, sheep, pigs, chickens, deer, striders, leapers, oxen) ──
  herds: true,
  /** Animal budget per quality (phones × mobileHerds). */
  herdsLow: 150,
  herdsMedium: 320,
  herdsHigh: 500,
  mobileHerds: 0.6,
  /** Wild herds (biome fauna lists) may use this share of the budget; 640 m cells within wildRadius. */
  wild: true,
  wildShare: 0.6,
  wildCell: 640,
  wildRadius: 1100,
  wildDensity: 1,
  /** Verlet quad ragdolls (else rigid tumbles only). */
  ragdolls: true,
  /** Seconds a knocked-down animal lies before getting up; dazed wobble after. */
  lieMin: 6,
  lieMax: 12,
  dazeSeconds: 7,
  /** Car hits: relative speed (m/s) that launches an animal; share of the momentum the car loses. */
  hitSpeed: 3.2,
  carLoss: 1,
  /** Scares: a vehicle above scareSpeed (m/s) within scareReach m, a plane below planeScareAgl m. */
  scareSpeed: 5.6,
  scareReach: 25,
  planeScareAgl: 60,
  hornReach: 40,
  /** Blasts: animals within radius × launchK + 4 m fly, herds within radius × stampedeK + 60 m stampede. */
  launchK: 2.2,
  stampedeK: 10,
  /** Seconds (real time) of the slow-mo when the player ploughs through a herd (0 = off). */
  hitSlowmo: 0.9,
  /** Dust clouds behind stampedes (0 = off, 1 = normal, 2 = thick). */
  dust: 1,
  /** Coop burst: chickens let out. */
  coopChickens: 30,
  /** Box LOD beyond (m), nothing drawn beyond (m). A species near the camera draws its far animals with the full
   *  mesh too (one draw per species) unless more than lodSplit of them are far (then the LOD is a second draw). */
  lodDistance: 150,
  lodSplit: 40,
  viewDistance: 1100,
});

export const birdBudget = (level: string, mobile: boolean): number => {
  const b = level === 'low' ? ANIMALS.birdsLow : level === 'high' ? ANIMALS.birdsHigh : ANIMALS.birdsMedium;
  return Math.max(50, Math.round(b * (mobile ? ANIMALS.mobileBirds : 1)));
};

export const herdBudget = (level: string, mobile: boolean): number => {
  const b = level === 'low' ? ANIMALS.herdsLow : level === 'high' ? ANIMALS.herdsHigh : ANIMALS.herdsMedium;
  return Math.max(20, Math.round(b * (mobile ? ANIMALS.mobileHerds : 1)));
};
