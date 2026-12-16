import { defineFeatureConfig } from '../../game/features';

/** R04 dense traffic: every tunable number (CONFIG.features.traffic, live-tunable in ?debug: read at use time). */
export type TrafficDensity = 'off' | 'light' | 'normal' | 'rush' | 'jam';
export const DENSITIES: readonly TrafficDensity[] = ['off', 'light', 'normal', 'rush', 'jam'];

export const TRAFFIC = defineFeatureConfig('traffic', {
  /** Current density preset (god menu World → Traffic, `cars <preset>`). */
  density: 'normal' as TrafficDensity,
  /** Cars per km per lane. */
  perKm: { off: 0, light: 4, normal: 9, rush: 18, jam: 60 } as Record<TrafficDensity, number>,
  /** Rush hour (env clock): Normal × mult between these hours. */
  rushHour: { mult: 1.8, windows: [[7, 9], [17, 19]] as [number, number][] },
  /** Jam preset: everybody crawls (km/h). */
  jamCrawlKmh: 15,
  /** Simulated radius around the focus (m) by quality. */
  radius: { low: 800, medium: 800, high: 1600 },
  /** Despawn past radius + this. */
  despawnExtra: 200,
  /** New cars appear out of view: behind the camera or farther than this (m). */
  spawnHidden: 300,
  /** Cars / kinematic bodies / physical (dynamic) cars by quality. */
  caps: {
    low: { cars: 120, kinematic: 10, physical: 8, near: 40 },
    medium: { cars: 300, kinematic: 24, physical: 40, near: 90 },
    high: { cars: 700, kinematic: 48, physical: 120, near: 180 },
  },
  /** Detailed (near) render radius and kinematic-body radius by quality (m). */
  nearRender: { low: 60, medium: 75, high: 120 },
  kinematicR: { low: 60, medium: 65, high: 120 },
  /** Far silhouettes are drawn up to this distance (m, also limited by fog). */
  farVisible: 1600,
  /** IDM car following (s, m/s², m). Trucks/buses use the *Heavy values. */
  idm: {
    T: 1.2, THeavy: 1.6, a: 2.0, aHeavy: 1.0, b: 3.0, s0: 2.5, delta: 4,
    driverMin: 0.85, driverMax: 1.15, heavyFactor: 0.8,
    reactMin: 0.4, reactMax: 1.2,
    /** Emergency braking (m/s²) × weather grip (rain 0.75, snow 0.45). */
    maxBrake: 7.5,
  },
  /** Lane changes (MOBIL-lite). */
  mobil: { gain: 0.3, politeness: 0.25, safeDecel: 4, duration: 3, cooldown: 5, lookBack: 60 },
  /** Panic: brake within 2 s, swerve to the shoulder, some reverse and U-turn away. */
  panic: { radius: 150, stopTime: 2, swerve: 2, reverseChance: 0.2, duration: 9 },
  /** Contact force (N) that wakes a kinematic traffic car into a physical one. */
  wakeForce: 1500,
  /** Physical cars at rest this long freeze into static wrecks (s). */
  wreckRest: 20,
  /** Wrecks are towed away (removed) after this long once out of sight (s), so streets never gridlock. */
  towAfter: 150,
  /** Explosions: cars within radius × this become physical and fly. */
  blastWake: 2.6,
  /** Rubbernecking: the other carriageway slows to this fraction within `rubberR` m of a wreck. */
  rubberFactor: 0.4,
  rubberR: 200,
  /** Convoys: trucks per convoy and spacing (m). */
  convoy: { min: 3, max: 8, spacing: 25 },
  /** Fog: drivers only see obstacles within visibility × this. */
  fogSight: 1.0,
  /**
   * Bullets (X03 guns → TrafficApi.shoot): damage += dp / dpPerDmg / armour. Stages: windows burst → engine smoking
   * (slower) → engine fire (the driver stops, hazards, horn stuck; it cooks off) → boom at 1. Tankers leak at `leakAt`.
   */
  shoot: {
    dpPerDmg: 200,
    /** buses, trucks, semis, car carriers take dp / heavyArmor; tankers dp / tankerArmor (the soft target) */
    heavyArmor: 2.5,
    tankerArmor: 1.4,
    glassAt: 0.12,
    smokeAt: 0.35,
    /** the smoking engine: desired speed × this */
    smokeSlow: 0.6,
    fireAt: 0.7,
    leakAt: 0.6,
    /** a burning car goes up this long after it caught fire (s, min / max) even if nobody shoots it again */
    cookOff: [4, 7] as [number, number],
    /** a hit this low (m over the road) on a car faster than spinMinSpeed blows a tyre: it spins out (≤ 420 m) */
    tyreY: 0.6,
    spinMinSpeed: 9,
    spinChance: 0.25,
    /** cars that burn with a real fire emitter at once (fx has 8 for everything); the others just smoke */
    maxBurning: 2,
    /** cars smoking at once (oldest drop out) and how far from the camera their smoke is drawn (m) */
    maxSmokers: 14,
    smokeR: 420,
    /** gun rays (weaponFired) give solid kinematic bodies to the cars they pass within pad + t × cone (m), held
     *  `hold` s, up to `hotCap` cars beyond the usual kinematic ones (rooftop sniping at the far highway) */
    hotCone: 0.035,
    hotPad: 1.5,
    hotHold: 1.6,
    hotRange: 1600,
    hotCap: { low: 8, medium: 16, high: 24 } as Record<'low' | 'medium' | 'high', number>,
  },
  /** Debug: draw nothing / freeze sim. */
  paused: false,
});
