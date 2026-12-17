import { defineFeatureConfig } from '../../game/features';

/** T7-N04 · CONFIG.features.abyss (live in ?debug; read at use time). */
export const AB = defineFeatureConfig('abyss', {
  // ── the boats ──
  /** submerged top speed (km/h), surfaced top speed (km/h), test depth (m) */
  marlinSub: 60,
  marlinSurf: 30,
  marlinTest: 400,
  krakenSub: 46,
  krakenSurf: 32,
  krakenTest: 300,
  /** throttle bands (share of top speed): back, stop, ⅓, ⅔, flank */
  bandBack: -0.3,
  /** speed response time constant (s) per 100 m of hull */
  speedTau: 6,
  /** Shift: flank boost × top speed */
  boostK: 1.25,
  /** rudder: max turn rate (deg/s) at full submerged speed, and at rest */
  turnDeg: 5,
  turnRestDeg: 0.6,
  /** dive planes: pitch rate (deg/s) at top speed (∝ speed²), max pitch (deg) */
  planeDegS: 9,
  maxPitch: 30,
  /** ballast-only vertical speed (m/s) at rest */
  ballastV: 1.5,
  /** periscope depth (m below the surface), surfaced keel depth fraction of the hull diameter */
  periscope: 15,
  /** emergency blow: up acceleration (m/s²) for this long (s); a breach needs this vertical speed (m/s) */
  blowAcc: 8,
  blowS: 6,
  breachV: 12,
  blowHold: 0.6,
  /** seabed scrape: D01 impact on the hull above this sink rate (m/s) */
  scrapeV: 1.2,
  /** hull HP (flooding 0..1 per hit fraction) */
  floodPerCharge: 0.22,
  floodPerTorpedo: 0.55,
  /** the crush: seconds beyond test depth before it goes (creaks first) */
  crushS: 4,
  // ── underwater view ──
  fogDensity: 0.018,
  /** fog far (m) near the surface / at 200 m depth */
  fogFarTop: 140,
  fogFarDeep: 45,
  /** sun / exposure multiplier at 100 m depth */
  deepLight: 0.25,
  particlesDesktop: 256,
  particlesPhone: 96,
  /** F11: world low-pass (Hz) under water */
  muffleHz: 420,
  // ── torpedoes ──
  torpSpeed: 70,
  torpRange: 12000,
  /** homing starts after this run (m), inside this half-cone (deg) */
  torpArm: 600,
  torpCone: 40,
  torpTurnDeg: 8,
  /** pool size (torpedoes + depth charges + decoys + mines) */
  pool: 48,
  /** keel break: energy (J) at the keel, upward Δv share, lift (m), lift time (s), slow-mo scale */
  keelEnergy: 2e7,
  liftM: 2.2,
  liftS: 0.55,
  slowMo: 0.3,
  /** hulls at least this long can snap; hits within the middle share split (≥ 150 m: always, else 60 %) */
  splitMinL: 60,
  splitMid: 0.6,
  /** heavy flooding hole for small / off-centre hits (m²) */
  holeArea: 40,
  /** the camera's slow-mo only within this distance (m) */
  slowNear: 3000,
  // ── silos ──
  siloMaxDepth: 30,
  siloMaxSpeed: 6,
  hatchS: 0.4,
  missileSpeed: 240,
  missileApex: 1500,
  missileRadius: 40,
  /** ripple: missiles spread in a grid this wide (m) */
  rippleGrid: 300,
  salvoS: 8,
  // ── sonar ──
  passiveRange: 6000,
  pingRange: 8000,
  pingShowS: 6,
  // ── hunters ──
  chargeSink: 4,
  chargeReach: 25,
  chargeDepth: 40,
  hunterMax: 3,
  hunterMaxPhone: 2,
  decoyS: 40,
  decoyReach: 6000,
  // ── wreck garden ──
  wreckMin: 20,
  wreckMax: 40,
  /** m: wrecks beyond this (camera to the field's bounding sphere) aren't drawn (T1 HEALTH-1065-b) */
  wreckViewDist: 1500,
  volume: 0.8,
});
