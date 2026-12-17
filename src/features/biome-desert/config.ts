import { defineFeatureConfig } from '../../game/features';

/** B05 · Red desert live module (CONFIG.features.desert, live in ?debug). Read at use time. */
export const CFG = defineFeatureConfig('desert', {
  on: true,
  /** The desert is near (biome weight within `reach` m) → its sites within their view ranges are built. */
  reach: 9000,
  mine: {
    /** Built within `view` m of the focus, dropped past `drop`. */
    view: 4500,
    drop: 6000,
    /** A blast line every `every` GAME seconds while the mine is built (5 game minutes). */
    every: 300,
    /** Holes per line, spacing along the bench (m), seconds between holes (12 × 0.55 = 6.1 s ≤ 8 s). */
    holes: 12,
    spacing: 16,
    stagger: 0.55,
    /** The explosives store: HP; its blast takes the whole bench (holes, seconds between them) + an E05 rock slide. */
    storeHp: 160,
    benchHoles: 34,
    benchStagger: 0.09,
    /** Crusher tower HP, haul trucks (count, low quality, speed m/s, HP), bodies within `bodyR` m. */
    crusherHp: 900,
    trucks: 4,
    trucksLow: 2,
    truckSpeed: 7,
    truckHp: 260,
    bodyR: 1500,
    /** Slow-mo when the whole bench goes within 2 km of the camera. */
    slowMo: 0.45,
    slowMoS: 1.4,
  },
  tumbleweeds: {
    /** Live tumbleweeds near the camera (low quality: `low`), spawned within `radius` m upwind, gone past `despawn`. */
    max: 20,
    low: 6,
    radius: 150,
    despawn: 280,
    every: 0.5,
    /** Wind push (× the wind speed, m/s² per m/s of slip), the minimum wind (m/s) and a gusty hop. */
    push: 0.9,
    windMin: 4,
    hop: 2.6,
    mass: 2.5,
    /** A car faster than this bursts one into twigs (m/s). */
    burstSpeed: 9,
  },
  haboob: {
    /** Wall: speed (m/s), height (m), width (m), curvature radius (m), spawn distance upwind (m), lifetime (m travelled). */
    speed: 20,
    height: 1200,
    width: 12000,
    curve: 9000,
    start: 6000,
    travel: 14000,
    /** Depth behind the front over which the fog takes over (m). */
    fade: 350,
    /** Spontaneous haboobs: every `every` game s near the desert at daytime with `chance`. */
    every: 600,
    chance: 0.12,
    color: 0xb87a46,
  },
  salt: {
    /** The road lines drawn within `view` m, the stop (gas station / diner / motel) built within `stop` m. */
    view: 12000,
    stop: 2600,
    stopDrop: 3400,
    buildingHp: 380,
    /** B05-c · nav: salt highways within `navRadius` m of you are nav-graph edges between their spur gates (A* runs
     * across the basin at `navKmh`); the gate spurs within `navKeep` m stay routed (Highways streams them within 3 km). */
    navRadius: 24000,
    navKmh: 120,
    navKeep: 4500,
  },
  gauntlet: {
    /** The run: a pass counts below the crown within this share of the span. Slow-mo on the last arch. */
    slowMo: 0.35,
    slowMoS: 1.1,
  },
  hawks: { count: 3, low: 1 },
  ghost: {
    /** B05-b ghost towns: share of salt basins with one, built within `view` m, dropped past `drop`. */
    chance: 0.75,
    view: 2600,
    drop: 3400,
    /** HP of a one-storey false front (saloon / hotel ×1.6, barn ×1.8, chapel ×2, water tower ×0.8). */
    hp: 300,
    /** `ghosttown wreck`: seconds between two buildings going down. */
    wreckStep: 0.32,
  },
});
