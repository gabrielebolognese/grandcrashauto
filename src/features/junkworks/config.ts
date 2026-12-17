import { defineFeatureConfig } from '../../game/features';

/** T6-N15 · Junkworks tunables: CONFIG.features.junkworks (live in ?debug; read at use time). */
export const JUNK = defineFeatureConfig('junkworks', {
  /** Grid cell (m). Part sizes and positions are in cells. */
  cell: 0.5,
  /** Part caps after mirroring (desktop / phone + low quality). */
  maxParts: 120,
  maxPartsPhone: 60,
  /** Raycast wheels (PlayerVehicle MAX_WHEELS = 32). Tracks use 4 rays each. */
  maxWheels: 32,
  maxWheelsPhone: 16,
  /** Bolt strengths (N·s) × this. Lower = parts fall off sooner. */
  boltScale: 1,
  /** Accumulated contact impulse decays with this time constant (s). */
  boltDecay: 0.3,
  /** D01 explosion hits near the machine add stress to each part: impulse × falloff × this × 1000 (N·s). */
  blastToBolt: 1.5,
  /** Thrust forces × this (jets, rockets, propellers). */
  thrustScale: 0.6,
  /** Thrust fades with (v / this)² (m/s): boosted builds top out around 450 km/h instead of going orbital. */
  thrustFadeSpeed: 130,
  /** Rocket burn (s) per booster, refilled on reset. */
  rocketBurn: 12,
  /**
   * Lift N per (m/s)² per m² of wing, stall above this angle of attack (rad). N15-b: 0.55 → 0.7 (the wingcar's 8 m²
   * at 290 km/h with the nose level carried ~60 % of its 1.7 t: it never hopped off a crest; now ~80 %, any nose-up flies).
   */
  wingLift: 0.7,
  /** Built-in wing incidence (rad): a level wing still lifts a little. */
  wingIncidence: 0.07,
  wingStall: 0.35,
  /** Spoiler downforce N per (m/s)². */
  spoilerDown: 1.4,
  /** Balloon lift (N) each. */
  balloonLift: 2000,
  /** A balloon pops on any contact force above this (N): on the machine, parked, or floating away. */
  balloonPopForce: 400,
  /** Parachute drag N per (m/s)². */
  chuteDrag: 40,
  /** Magnet pull (N) on bodies within radius (m). */
  magnetForce: 90000,
  magnetRadius: 9,
  /** Base torque per tonne when the build has no engine part (every build drives). */
  baseTorquePerT: 240,
  baseTopKmh: 150,
  /**
   * Skid steer for builds without steerable wheels: yaw acceleration (rad/s²) on top of beating the tyres' own grip,
   * target yaw rate at full steer (rad/s, × 0.6 at top speed), and the share of the estimated scrub torque
   * (grip × weight × wheel span / 4) it overcomes. N15-b: the old pure 2.6 rad/s² never beat the tracks' scrub (a 2 t
   * sofa needs ~18 kN·m, it got 5.6): tracked builds barely turned.
   */
  skidSteer: 3.2,
  skidRate: 1.3,
  skidScrub: 0.9,
  /** Exploded view: slow-mo scale and REAL seconds, outward speed per m of offset, spin (rad/s). */
  explodeSlow: 0.15,
  explodeHold: 1.6,
  explodeSpeed: 3,
  explodeSpin: 1.6,
  /** Labels shown (desktop / phone). */
  explodeLabels: 24,
  explodeLabelsPhone: 10,
  /** Frame blast radius (m) on top of the fuel tanks' radius. */
  frameBlast: 6,
  tankBlast: 10,
  /** Wrecking ball: the V07 Wrecker rig (CONFIG.features.absurd.ball: mass, radius, link length); most links here. */
  ballLinks: 6,
  /** Detached parts alive at once (Z05 tracks + buries them). */
  maxDetached: 40,
  /** Saw: D01 impact damage per contact (and the relative speed that splits cars). */
  sawDamage: 900,
  sawSplitSpeed: 10,
  /** Ram: × this on its contact impulse into D01. */
  ramK: 2,
  /** Recoil impulse × this when a weapon fires from a gun / turret part (gun 45 N·s, launcher 420 per shot). */
  recoil: 1,
  /** Studio undo depth. */
  undo: 50,
});
