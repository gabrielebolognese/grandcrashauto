import { defineFeatureConfig } from '../../game/features';

/** T8-N03 · Big Top: every tunable number (CONFIG.features.circus, live in ?debug). Read at use time. */
export const CIRCUS = defineFeatureConfig('circus', {
  enabled: true,
  /** Sites stream in within `streamIn` m of the focus, out beyond `streamOut`. */
  streamIn: 2500,
  streamOut: 3200,
  /**
   * Far LOD (ASK-T1, draw calls): beyond `far` m from the camera (back within far − hyst) a resting site draws as 3
   * meshes (merged lot + poles + cannon, the canvas, the ferris wheel): no rigging, bikes, gondolas; the Globe hides
   * inside the closed canvas; no shadows from the lot / cannon / wheel.
   */
  lod: { far: 300, hyst: 30 },
  /** Performers (C01 pool) and the band only within this distance (m). */
  actsNear: 420,
  /** Show loop length (s): band intro → stilts → juggler → trapeze → pyramid → wire → Globe → cannonball → bow. */
  showLength: 120,
  /** City meadow scan: first flat lot east of the city bounds (64 m grid, max slope deg, lot half size m). */
  scan: { step: 64, maxSlope: 3, half: 70, fromX: 120, toX: 1400, zMin: -360, zMax: 360 },
  tent: {
    /** Support springs: period (s) and damping ratio (< 1 overshoots: the canvas swings and wobbles). */
    period: 1.2,
    damping: 0.32,
    /** Part HP (D01): king poles, side poles, stake ropes. */
    kingHp: 400,
    sideHp: 150,
    stakeHp: 60,
    /** Kings down for the full collapse (s to fold). */
    kingsForCollapse: 3,
    collapseS: 5,
    /** Burn: spread cells/s up, sideways, down; red stripe dye multiplier; seconds a cell burns before it is a hole. */
    spreadUp: 0.8,
    spreadSide: 0.3,
    spreadDown: 0.08,
    redK: 1.5,
    burnS: 7,
    /** Burnt share that brings the whole tent down. */
    burnCollapse: 0.42,
    /** F10 smoke column above this burnt share. */
    plumeAt: 0.3,
    /** Lift: plane wake (below m, within m, min speed m/s), lift per wake second, decay /s, snap threshold. */
    wakeBelow: 60,
    wakeWithin: 50,
    wakeSpeed: 35,
    wakeK: 0.9,
    liftDecay: 0.45,
    liftSnap: 0.8,
    /** Blast lift per D01 explosion point (amount × falloff / this). */
    blastLiftDiv: 900,
    /** Kite: mass kg, drag /s, lift (× g) at start and its decay /s, ferris catch reach m. */
    kiteMass: 2000,
    kiteDrag: 0.55,
    kiteLift: 1.25,
    kiteLiftDecay: 0.18,
    kiteCatch: 22,
    /** Phones / low: canvas grid (segments × rings). */
    segHigh: 72,
    ringsHigh: 15,
    segLow: 36,
    ringsLow: 9,
  },
  cannon: {
    elevMin: 15,
    elevMax: 70,
    /** Muzzle speed (m/s) at power 0 and 1 (power 40–100 % on the HUD). 75 m/s ≈ 400 m on the arcade gravity. */
    speedMin: 28,
    speedMax: 75,
    /** Aim rates (deg/s per unit of stick / mouse units). */
    yawRate: 55,
    elevRate: 35,
    mouseK: 0.12,
    /** Power build (/s) while FIRE / Shift is held. */
    powerRate: 0.55,
    /** NPC cannonball every N s in the show (besides the finale). */
    npcEvery: 45,
    /** NPC shots: speed fudge for the ragdoll's air drag. */
    npcSpeedK: 1.06,
    /** Net restitution and max bounces per body. */
    netBounce: 0.85,
    netMaxBounces: 4,
    /** Loading reach (m) from the breech / ramp top, max car speed to load (m/s). */
    reach: 7,
    loadSpeed: 4,
    hp: 900,
  },
  globe: {
    radius: 4.5,
    mass: 3000,
    friction: 0.6,
    restitution: 0.3,
    /** Bike speed on the inner wall (m/s). */
    bikeSpeed: 18,
    standHp: 600,
    /** Loose: driven roll speed (m/s, 70 km/h ≈ 19.4) the looping bikes push it to, torque rate. */
    driveSpeed: 19,
    driveK: 0.9,
    /** Steering toward the city (rad/s) for the city site. */
    homeTurn: 0.06,
    /** D01 sweep every s: radius m, HP per (speed / 20). */
    hitEvery: 0.25,
    hitRadius: 5,
    hitHp: 300,
    stopSpeed: 1,
    stopS: 3,
    sparksPerS: 20,
  },
  ferris: {
    radius: 14,
    hub: 16.5,
    gondolas: 16,
    hp: 2500,
    mass: 30000,
    spin: 0.07,
  },
  /** Crowd area density (people / m²) of the bleachers. */
  crowd: { density: 1.1, rows: 10, depth: 0.9, rise: 0.5 },
  sound: { band: true, bandLevel: 0.55, bandRef: 26, bandMax: 650, bpm: 140 },
});

export type CircusConfig = typeof CIRCUS;
