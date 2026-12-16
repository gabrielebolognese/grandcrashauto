import { defineFeatureConfig } from '../../game/features';

/**
 * E03 · Lightning vs planes: every tunable number (CONFIG.features.stormstrike, live-tunable in ?debug).
 * Read at use time.
 */
export const SS = defineFeatureConfig('stormstrike', {
  /** Master switch for the storm scheduler (strike() calls from commands / other features always work). */
  enabled: true,
  /** Strike-rate multiplier (agent: `lightning rate 0.2..5`). */
  rate: 1,
  /** Strikes land within this radius (m) of the player. */
  radius: 3000,
  /** Seconds between storm strikes at stormEffective 1 (÷ stormEffective, ÷ rate). */
  intervalMin: 3,
  intervalMax: 9,
  /** env.stormEffective needed for the scheduler to run. */
  stormMin: 0.3,
  /** Bolts alive at once per quality tier (low, medium, high). */
  maxBolts: [2, 4, 6],
  // ── player plane as a target (storm scheduler) ──
  planeStormMin: 0.5,
  planeChance: 0.35,
  planeHighAgl: 800,
  planeHighMul: 1.3,
  cumulonimbusMul: 2,
  // ── lightning magnet (god menu / `lightning magnet on`): the player is the target ──
  magnetMin: 3,
  magnetMax: 6,
  // ── bolt look ──
  /** Cloud base for bolts outside the storm realm: CONFIG.env.clouds.altitudeMin + this. */
  cloudBaseAdd: 80,
  /** Above the cloud base a plane is struck from a point this many metres above it (cloud tops). */
  aboveCloudFrom: [350, 700],
  widthMin: 4,
  widthMax: 14,
  /** Core width per metre of camera distance (4 m at 1 km). Close strikes go down to widthNear. */
  widthPerM: 0.004,
  widthNear: 1.4,
  roughness: 0.42,
  branchesMin: 6,
  branchesMax: 14,
  subBranchesMax: 2,
  strokesMin: 3,
  strokesMax: 5,
  lifeMin: 0.4,
  lifeMax: 0.9,
  /** Stepped-leader growth time before the first return stroke (s). */
  leaderS: [0.06, 0.13],
  superChance: 1 / 30,
  superWidth: 2.5,
  crawlerChance: 0.25,
  /** Red sprites flicker above the storm when the camera is higher than this (m). */
  spriteCamAlt: 3000,
  spriteChance: 0.35,
  // ── flash, shake, light ──
  flashRange: 4000,
  flashDecay: 0.45,
  shakeRange: 800,
  shake: 0.6,
  fxFlashRange: 600,
  // ── St. Elmo's warning ──
  warnMin: 1.2,
  warnMax: 1.8,
  /** The warned strike misses (hits the ground) if the plane is this far off its predicted path. */
  dodge: 150,
  // ── plane parts ──
  charge: 0.4,
  chargeJitter: 0.1,
  superCharge: 1.0,
  /** Engines take more from a bolt (electric × engines, like P03's damage table). */
  engineMul: 1.6,
  /** A struck part re-attracts the next bolt (swept-stroke attachment) by this weight multiplier. */
  reattach: 2,
  fail: 0.75,
  totalExplode: 3.5,
  charring: 0.35,
  noseBlackoutS: 4,
  // ── ground outcomes ──
  carStallS: 3,
  carSecondHitS: 20,
  peopleRadius: 6,
  structureRadius: 8,
  topBreakChance: 0.3,
  waterRing: 80,
  /** Candidate search radius around the random strike point (m). */
  searchRadius: 260,
});

export type StormStrikeConfig = typeof SS;
