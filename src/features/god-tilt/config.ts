import { defineFeatureConfig } from '../../game/features';

/** T2-N11 · Tilt: every tunable (live in ?debug → CONFIG.features.tilt). Angles in degrees, times in seconds. */
export const TL = defineFeatureConfig('tilt', {
  /** Critically damped spring of the gravity direction (rad/s): a flip takes ~1.2 s and never jerks the solver. */
  omega: 3.5,
  /** Max tilt rate (deg/s). */
  maxRate: 120,
  /** Mouse while 6 is held: degrees per pixel. Keys (WASD / arrows while 6 is held): deg/s. */
  mouseDegPx: 0.25,
  keyRate: 70,
  /** Hold 6 shorter than this without moving = LEVEL. */
  tapS: 0.25,
  /** LEVEL eases over this (s): the spring's ω is lowered so the return reads as one smooth beat. */
  levelS: 1.4,
  /** Mouse-wheel presets while 6 is held (deg, in the push direction). */
  presets: [0, 15, 35, 60, 90, 180],
  /** Snow globe: amplitude (deg), frequency (Hz), length (s). */
  globeDeg: 55,
  globeHz: 0.7,
  globeS: 4,
  // ── waking the world ──
  /** A wake pass on every this much change of the gravity direction (deg) + every wakeEvery s while tilted. */
  wakeStepDeg: 3,
  wakeEvery: 0.6,
  /** Wake radius (m) desktop / phones. Bodies woken per frame (nearest ring first). */
  wakeR: 600,
  wakeRPhone: 350,
  wakePerFrame: 200,
  /** Parked cars snap loose from this tilt (deg); heavy props (lamps, signs, hydrants) from propsDeg. */
  parkedDeg: 12,
  propsDeg: 45,
  /** Traffic cars turn physical from this tilt (deg), within trafficR m, at most trafficMax per pass. */
  trafficDeg: 22,
  trafficR: 260,
  trafficMax: 24,
  /** Heavy-prop / parked-car topples per pass (nearest first) and the query radius (m). */
  toppleR: 220,
  toppleMax: 40,
  // ── people ──
  /** Pedestrians ragdoll from this tilt (deg) within peopleR m, at most peopleRate per second, caps by quality. */
  peopleDeg: 25,
  peopleR: 250,
  peopleRate: 40,
  peopleCap: 64,
  peopleCapHigh: 256,
  peopleCapPhone: 24,
  // ── buildings ──
  /** Held ≥ towerDeg for towerHoldS → towers on the low side within towerR are pushed over, 1 per towerEvery s. */
  towerDeg: 40,
  towerHoldS: 3,
  towerR: 500,
  towerEvery: 0.6,
  towerMax: 12,
  // ── the sky ceiling ──
  /** Above ceilingDeg of tilt, bodies higher than skyCeiling m above the ground hang (linear damping ceilingDamp). */
  ceilingDeg: 120,
  skyCeiling: 800,
  skyCeilingPhone: 400,
  ceilingDamp: 4,
  /** Bodies farther than farFallM from you (horizontally) while the world is steep get damping farDamp. */
  farFallM: 1500,
  farDamp: 0.8,
  /** Bodies checked per ceiling pass (4 Hz). */
  ceilingPerPass: 240,
  /** After an upside-down LEVEL: slow-mo scale and its real seconds. */
  rainSlowMo: 0.4,
  rainSlowS: 3.2,
  // ── zones ──
  zoneMax: 2,
  zoneR: 120,
  zoneH: 400,
  zoneAngle: 90,
  zoneBodies: 150,
  // ── camera ──
  /** Horizon follows gravity (god chip). Roll ease time (s). */
  horizon: true,
  rollEase: 0.8,
  // ── phone ──
  /** Phone tilt: degrees of world per degree of phone, dead zone (deg). */
  phoneGain: 1.6,
  phoneDead: 3,
});
