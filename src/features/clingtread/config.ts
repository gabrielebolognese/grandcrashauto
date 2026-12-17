import { defineFeatureConfig } from '../../game/features';

/** T6-N11 · Clingtread tunables: CONFIG.features.clingtread (live in ?debug; read at use time). */
export const CLING = defineFeatureConfig('clingtread', {
  /** Stick acceleration on steep surfaces, × 9.81 along −n (on level ground it blends back to 1 g). */
  stick: 1.8,
  /** Seconds with no wheel touching before the grip lets go (coyote time). */
  coyote: 0.35,
  /** Contact-normal smoothing (s). */
  normalEase: 0.08,
  /** A face this far (deg) from the current surface = a new face (climb / wrap). */
  climbAngle: 35,
  /** Climb assist only above this forward speed (m/s): you have to commit. */
  climbMinSpeed: 6,
  /** Forward probe = probeWheelbase × wheelbase + speed × probeLead (s). */
  probeWheelbase: 1.4,
  probeLead: 0.12,
  /** Seconds the climb arc (concave edge) wants at speed (its radius = v × t / angle). */
  climbTime: 0.25,
  /** A climbable face still stands this far (m) above the probe (no climbing kerbs or car flanks; trucks yes). */
  faceMin: 1.2,
  /** Convex edge: the next face must reach this far (m) below the surface (no wrapping round a kerb drop). */
  wrapDepth: 0.3,
  /** Smallest climb arc radius (m). */
  climbMinRadius: 1.1,
  /** Convex edge: probe length (m, + ride height), arc time (s), arc radius floor (m above the ride height). */
  wrapProbe: 3.5,
  wrapTime: 0.2,
  wrapMinRadius: 0.9,
  /** Above this speed (m/s) an edge throws you off instead of wrapping around it. */
  flyOffSpeed: 45,
  /** Wall top speed km/h (turbo). */
  wallTopKmh: 160,
  wallTurboKmh: 220,
  /** Seconds after a let go before the tyres can grab a wall again. */
  regrip: 1.2,
  /** Hold handbrake this long (s) on a wall / ceiling = let go. Hold horn this long = Follow me / (pad) toggle. */
  letGoHold: 0.6,
  hornHold: 1,
  /** Barrel roll on a wall = hop this high (m) off it and back (wall flip). */
  flipHop: 3,
  /** Tyre prints: spacing (m), size, life (s), caps, steeper than (deg). */
  printEvery: 0.9,
  printW: 0.32,
  printL: 0.6,
  printLife: 240,
  printCap: 2400,
  printCapPhone: 600,
  printMinDeg: 20,
  /** Destruction on walls: glass pops every m per wheel, facade chips above km/h (≤ per second). */
  glassEvery: 1.4,
  glassRadius: 1.2,
  chipKmh: 60,
  chipsPerS: 6,
  /** Landing after a fall: thresholds (m of height). */
  fallImpact: 30,
  fallShock: 80,
  fallCrater: 150,
  fallCinematic: 100,
  /** Split the car above this landing speed (m/s). */
  splitSpeed: 60,
  /** Camera up follows the surface on walls (false = world-up camera). */
  cameraRoll: true,
  cameraEase: 0.35,
  /** Follow me: convoy size (phones: sizePhone), search radius (m), gap (m), look-ahead (m), life (s), max distance (m). */
  convoySize: 12,
  convoySizePhone: 6,
  convoyRange: 120,
  convoyGap: 9,
  convoyLook: 12,
  convoyLife: 120,
  convoyMaxDist: 3000,
  /** Breadcrumb spacing (m). */
  crumbEvery: 2,
});
