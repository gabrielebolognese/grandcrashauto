import { defineFeatureConfig } from '../../game/features';

/** T7-N05 · Mayday tunables: CONFIG.features.mayday (live in ?debug). Read at use time. */
export const MCFG = defineFeatureConfig('mayday', {
  /** Default start height above the ground (m) and speed (m/s). */
  alt: 1800,
  speed: 86,
  /** Distance from the chosen site at the start (× start height, clamped km below). */
  startDistK: 6.5,
  startDistMin: 5000,
  startDistMax: 16000,
  /** Glide ratio used by the site feasibility (the airliner clean, engines out). */
  ld: 15,
  // failures
  hydCtl: 0.35,
  hydLag: 0.6,
  gearFreeS: 8,
  fuelSpoolS: 20,
  tailSlipDeg: 3,
  // sites
  sitesEvery: 2,
  maxSites: 4,
  siteRange: 32000,
  minHighway: 1200,
  minBoulevard: 650,
  minWater: 2000,
  // glide autopilot
  finalM: 3500,
  pathDeg: 5,
  handAgl: 150,
  flareAgl: 28,
  spoilerCd: 0.05,
  braceAgl: 100,
  // slide
  muAsphalt: 0.35,
  muGrass: 0.5,
  muSand: 0.8,
  steerK: 0.55,
  sweepStep: 4,
  sweepR: 6,
  sweepImpulse: 26,
  scarStep: 2.5,
  scarMax: 600,
  scarMaxPhone: 300,
  meterWing: 60,
  /** Structure meter: per second per g of side load above 0.12 g, per rad/s of yaw above 0.07. */
  meterLatG: 60,
  meterYaw: 40,
  stopSpeed: 1.6,
  fireClockS: 25,
  fuelFireEvery: 28,
  fuelFires: 12,
  // ditching
  floodRate: 0.01,
  floodRateOpen: 0.03,
  waterDrag: 0.28,
  // evacuation
  crowdDesktop: 120,
  crowdPhone: 40,
  musterM: 150,
  blastSafeM: 55,
  // AI maydays
  aiRange: 12000,
  aiChaosWeight: 0.45,
});

/** Real people on board by type (the crowd shows a share of them). */
export const PAX: Record<string, number> = {
  prop: 3, bizjet: 9, airliner: 186, jumbo: 410, cargo: 4, seaplane: 6, flyingboat: 64, glider: 1, bomber: 6, gyre: 12, viper: 1, hammerhead: 1, wraith: 1,
};
