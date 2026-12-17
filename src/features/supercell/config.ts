import { defineFeatureConfig } from '../../game/features';

/** T4-N01 · Supercell: every tunable number (CONFIG.features.supercell, live in ?debug). Read at use time. */

export const INTENSITIES = ['strong', 'severe', 'monster'] as const;
export type Intensity = (typeof INTENSITIES)[number];
export const STEER_MODES = ['target', 'wander', 'hunt', 'road'] as const;
export type SteerMode = (typeof STEER_MODES)[number];
/** Hail stages: 0 pea · 1 golf ball · 2 baseball · 3 boulder. */
export const HAIL_NAMES = ['pea', 'golf', 'baseball', 'boulder'] as const;
export type HailName = (typeof HAIL_NAMES)[number];

export interface IntensityCfg {
  /** Drift speed (m/s). */
  speed: number;
  /** Core (rain / hail shaft) radius (m). */
  core: number;
  /** Anvil radius (m). */
  anvil: number;
  /** Cloud tops (m above the ground). */
  top: number;
  /** Seconds before it rains out (hunt = forever). */
  life: number;
  /** Biggest hail stage it makes (0..3) and its boulder size (m). */
  hail: number;
  boulder: number;
  /** Tornado size it drops (null = none) and how many per cycle. */
  tornado: 'big' | 'monster' | null;
  tornadoes: number;
}

export const SC = defineFeatureConfig('supercell', {
  sizes: {
    strong: { speed: 12, core: 1200, anvil: 6000, top: 12000, life: 360, hail: 2, boulder: 0, tornado: null, tornadoes: 0 },
    severe: { speed: 18, core: 2000, anvil: 10000, top: 14000, life: 540, hail: 3, boulder: 0.8, tornado: 'big', tornadoes: 1 },
    monster: { speed: 25, core: 3000, anvil: 15000, top: 16000, life: 720, hail: 3, boulder: 1.5, tornado: 'monster', tornadoes: 2 },
  } as Record<Intensity, IntensityCfg>,
  /** Cloud base above the ground (m). */
  base: 1250,
  /** Spawn: it forms this far upwind of the target (m) and moves toward it. */
  formDist: 3000,
  /** Seconds it takes to build (tower grows) / to rain out. */
  formS: 24,
  rainOutS: 20,
  /** Steering turn rates (deg/s): wander noise cap, steering toward a goal. */
  wanderTurn: 4,
  steerTurn: 8,
  /** Hunt: lead (s) on the player's velocity; it parks its centre this × core radius from you. */
  huntLead: 60,
  huntPark: 0.4,
  /** Follow the road: look-ahead (m) and search radius (m), resampled 1 Hz. */
  roadAhead: 2500,
  roadSearch: 3500,
  /** Sky override (W07 preset 'supercell') weight: full inside `skyIn` × core, gone at `skyOut` × core. */
  skyIn: 0.9,
  skyOut: 1.9,
  skyWeight: 0.95,
  // ── hail ──
  /** Visual stones: desktop / phone caps (× particleScale), the box around the camera (m). */
  hailCap: 3000,
  hailCapPhone: 800,
  hailBox: 150,
  /** Terminal speed (m/s) and visual stone size (m) per stage. */
  hailSpeed: [10, 24, 34, 48],
  hailSize: [0.05, 0.09, 0.15, 0.3],
  /** Logical impacts per second per 100 m² per stage, the radius (m) around the player they are resolved in, ray budget. */
  hailRate: [6, 14, 24, 40],
  hailRadius: 22,
  raysPerFrame: 24,
  /** Hits on the player's car per second per stage (dents) and the dent strength per stage. */
  carHits: [2, 6, 10, 14],
  dent: [0.05, 0.22, 0.45, 0.7],
  /** Windscreen: chance per car hit to crack (golf+) / to shatter (baseball+). */
  crackChance: 0.04,
  shatterChance: 0.03,
  /** Boulders (real balls): caps phone / low / medium / high, seconds between drops near you, life (s). */
  boulderCaps: { phone: 8, low: 8, medium: 12, high: 24 },
  boulderEvery: 1.4,
  boulderLife: 30,
  boulderHeight: 260,
  boulderSlowmo: 6,
  /** Hail carpet: grid side (m), cells per tier, alpha build (s), melt (s), grip on it. */
  carpetSize: 420,
  carpetCells: { low: 32, medium: 48, high: 64 },
  carpetBuild: 30,
  carpetMelt: 60,
  carpetGrip: 0.55,
  // ── downbursts ──
  downburstEvery: [40, 90] as [number, number],
  /** Rain-bomb drop (s), outflow front speed (m/s), max radius (m). */
  bombS: 1.5,
  outflowSpeed: 25,
  outflowMax: 2000,
  /** Radial felling lines per tier, step (m) between tree blasts along a line, blast radius (m). */
  fellLines: { low: 8, medium: 16, high: 24 },
  fellStep: 34,
  fellRadius: 22,
  /** Effects (felling, pushes) only within this distance (m) of the player. */
  downburstNear: 3500,
  /** Car push Δv (m/s) at the centre, decaying to 0 at outflowMax. */
  pushDv: 16,
  /** Planes: shear zone radius (m), AGL ceiling (m), sink (m/s²) and outflow (m/s²) accelerations. */
  shearR: 3000,
  shearAgl: 1500,
  shearSink: 14,
  shearOut: 22,
  // ── lightning ──
  coreBoltEvery: [1.5, 4] as [number, number],
  blueBoltEvery: 20,
  crawlerEvery: 6,
  // ── tornado ──
  tornadoAfter: [60, 120] as [number, number],
  wallLowerS: 8,
  /** Cyclic storms: the old wall cloud occludes over `occludeS`, the new one (next updraft point) builds over `reformS`. */
  occludeS: 10,
  reformS: 14,
  // ── hailstone ride ──
  /** On by default: driving into the inflow band starts the ride. */
  autoRide: true,
  /** Inflow band: from this × core radius out, `inflowWidth` m wide, ahead of the storm. Min speed toward the core. */
  inflowWidth: 1000,
  inflowMinSpeed: 6,
  buffetS: 2,
  rideCooldown: 60,
  /** Ride: climb (s), top hold (s), pop (s), fall (s), top altitude (m), ball diameter (m). */
  climbS: 11,
  iceS: 3.2,
  popS: 1.6,
  fallS: 9.5,
  rideTop: 11000,
  ball: 9,
  crater: 12,
  // ── polish (T4-N01-b) ──
  /** People under golf+ hail run for cover: seconds between panic waves round you, wave radius (m) at pea / boulder. */
  panicEvery: 1.4,
  panicR: [25, 70] as [number, number],
  /** Roof hits: tile chips per hit (× stage + 1). Headlight pop chance per front hit on your car (golf / baseball+). */
  roofChips: 2,
  headlightPop: [0, 0.18, 0.35, 0.6],
  /** Downburst over a fire: fanned clusters spot new fires this far (m) ahead of the front, radius, max clusters / tick. */
  fanReach: [25, 90] as [number, number],
  fanRadius: 14,
  fanClusters: 3,
  /** The hailstone pops out of the anvil: hole radius (m) in the anvil and the F17 cloud layers, heal (s). */
  popHole: 650,
  popHeal: 75,
  /** Plane ride: engines flame out in the ice; it lets go of a plane this high (m AGL) and they relight over `relightS`. */
  planeDropAgl: 2200,
  relightS: 3.5,
  /** Sound master volume (0 = off). */
  volume: 0.8,
  sound: true,
});
