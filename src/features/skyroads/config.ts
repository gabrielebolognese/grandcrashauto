import { defineFeatureConfig } from '../../game/features';

/** T2-N15 · Sky roads: CONFIG.features.skyroads (live in ?debug; read at use time). Metres, seconds, m/s. */
export const SR = defineFeatureConfig('skyroads', {
  /** Deck width, deck thickness, rail height (m). */
  width: 12,
  deck: 1,
  rail: 1.1,
  /** Centreline sample spacing (m) and samples per collider / break segment (10 × 4 = 40 m), per mesh chunk (1 km = 1
   * draw incl. the rail glow; a multiple of segSamples). */
  step: 4,
  segSamples: 10,
  chunkSamples: 250,
  /** Max road length (m) desktop / phone, max roads desktop / phone. */
  maxLen: 4000,
  maxLenPhone: 2000,
  maxRoads: 8,
  maxRoadsPhone: 4,
  /** Auto banking from curvature: design speed (m/s), cap (deg). */
  bankSpeed: 32,
  bankMaxDeg: 35,
  /** Build animation: segment flip time (s), seconds per km (3 s for 1 km). */
  flipS: 0.12,
  buildSPerKm: 3,
  /** Pylons every N m where the deck is below `pylonMaxAgl` over the ground; radius (m). */
  pylonEvery: 60,
  pylonMaxAgl: 300,
  pylonRadius: 1.1,
  /** Grip: within `gripBand` m of a deck and faster than `gripMinSpeed` → pressed with `assist` × g (+ what gravity pulls off). */
  gripBand: 2.6,
  gripMinSpeed: 14,
  assist: 1.3,
  /** Loops top the speed up to √(g r) × this. */
  loopTopUp: 1.1,
  /** Boost strips: turbo × `boost` (cap speed m/s), push (m/s²). */
  boost: 1.4,
  boostCap: 85,
  boostAccel: 26,
  /** Traffic: speed (m/s, 110 km/h), spawn interval (s), per road cap desktop / phone. */
  trafficSpeed: 30.5,
  trafficEvery: 2,
  trafficMax: 24,
  trafficMaxPhone: 10,
  /** Destruction: D01 hp per segment, hp per pylon, impulse (N·s) of an explosion event that breaks a segment in reach. */
  segHp: 320,
  pylonHp: 260,
  breakImpulse: 1500,
  /** Hinge: max angle (deg), time (s), seconds with load before the hinged span breaks too. */
  hingeDeg: 35,
  hingeS: 1.2,
  hingeLoadS: 4,
  /** Live deck pieces (oldest removed). */
  maxPieces: 48,
  /** Pave: car head lead (m), pitch rate (deg/s), max pitch (deg), plane path: deck below the plane centre (m), lag (m). */
  headLead: 30,
  headPitchRate: 25,
  headMaxPitch: 60,
  headYawRate: 40,
  paveDrop: 2.6,
  paveLag: 40,
  /** Kicker ending: length (m), angle (deg). */
  kickerLen: 28,
  kickerDeg: 22,
});
