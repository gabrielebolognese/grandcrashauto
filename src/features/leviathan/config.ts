import { defineFeatureConfig } from '../../game/features';

/**
 * T7-N07 · CONFIG.features.leviathan (live in ?debug). SI units: m, s, kg, N; speeds m/s, angles deg unless noted.
 * The ground-effect numbers (by reading, never flown in a browser): in the cushion at cruise the lift balances at
 * ~4 m, at low speed with the PAR blow at ~2 m; out of the cushion it needs nose-up and ~400 km/h, and turns slowly.
 */
export const LCFG = defineFeatureConfig('leviathan', {
  massT: 500,
  /** wing span b (m), wing area S (m²) */
  span: 44,
  area: 700,
  /** lift curve: CL = CL0 + CLa·α (rad), clamped */
  CL0: 0.3,
  CLa: 4.5,
  CLmax: 1.35,
  CLmin: -0.4,
  /** ground-effect gain: L × (1 + kGE·g(h/b)), g(x) = (1 − x)² below one span */
  kGE: 1.6,
  /** parasite drag area (m²) and induced factor 1 / (π·AR·e) */
  cd0S: 140,
  kInd: 0.144,
  /** total thrust of the eight turbofans (N) */
  thrust: 1_900_000,
  topKmh: 480,
  cruiseKmh: 450,
  /** PAR blow: nacelles down this far, cushion augmentation at rest, fades out by this speed (m/s) */
  blowDeg: 35,
  blowAug: 2.0,
  blowFadeV: 90,
  /** seconds to swing the nacelles fully down / up */
  blowS: 1.6,
  /** engine spool time constant (s) */
  spoolS: 1.8,
  /** floating: rest draft (m), water drag (N per m of immersion per m/s and per (m/s)²), lateral bite (1/s) */
  draft: 2.4,
  waterLin: 22_000,
  waterQuad: 600,
  waterLat: 3,
  /** cushion height autopilot: trim heights (m) at low speed / cruise, gains (deg per m, deg per m/s) */
  hLow: 2,
  hCruise: 4,
  kH: 1.6,
  kV: 0.9,
  /** attitude rates (deg/s) in the cushion / out of it, bank limits (deg), yaw rates (deg/s) */
  pitchRateC: 8,
  pitchRateA: 3.5,
  rollRateC: 14,
  rollRateA: 6,
  bankC: 6,
  bankA: 28,
  yawC: 7,
  yawWater: 9,
  /** Space / Ctrl pitch commands (deg) */
  climbDeg: 9,
  diveDeg: 11,
  /** lift fades between these heights (m above the surface): the practical ceiling */
  ceilA: 420,
  ceilB: 650,
  // ── skipping stone ──
  skipV: 69.4,
  skipPitch: -2,
  cartPitch: -9,
  cartRoll: 25,
  skipReflect: 0.55,
  skipKeep: 0.88,
  skipMinVy: 16,
  skipSlowmo: 0.4,
  skipSlowmoS: 0.7,
  // ── beach slide ──
  slideMinV: 16.7,
  muSand: 0.25,
  muHard: 0.45,
  slideThrustCap: 0.3,
  slideCapAfter: 4,
  slideYawK: 0.5,
  slideStopV: 1.4,
  /** D01 sweep: every this many s, wing capsule radius / damage per (m/s)², hull plough radius */
  sweepS: 0.1,
  wingR: 2.5,
  wingDpK: 0.35,
  hullR: 6,
  trenchStep: 8,
  /** a wingtip catching a building above this speed snaps the wing (m/s) */
  catchV: 33.3,
  // ── wake & wingtip walls ──
  wakeHz: 10,
  wakeR: 40,
  wakeMaxH: 12,
  /** Δv (m/s) outward + up at full speed for a light floating body / angular kick for ships (rad/s) */
  wakeDv: 9,
  wakeRoll: 0.9,
  // ── engine blast (behind the nacelles while near the ground) ──
  blastLen: 90,
  blastAccel: 26,
  // ── weapons ──
  missileKmh: 900,
  missileAlt: 6,
  missileR: 18,
  missileImpulse: 22_000,
  missileDp: 900,
  missileHole: 40,
  missileRange: 14_000,
  cannonRate: 50,
  // ── AI ──
  /** patrols at traffic density normal / dense (phones: 0 unless dense) */
  aiNormal: 1,
  aiDense: 2,
  aiHp: 2600,
  playerHp: 9000,
  aiPatrolKm: 9,
  // ── fx ──
  sprayHz: 30,
  foamCap: 420,
  foamLife: 26,
});
