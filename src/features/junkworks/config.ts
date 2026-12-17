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
  /** Lift N per (m/s)² per m² of wing, stall above this angle of attack (rad). */
  wingLift: 0.55,
  wingStall: 0.35,
  /** Spoiler downforce N per (m/s)². */
  spoilerDown: 1.4,
  /** Balloon lift (N) each. */
  balloonLift: 2000,
  /** Parachute drag N per (m/s)². */
  chuteDrag: 40,
  /** Magnet pull (N) on bodies within radius (m). */
  magnetForce: 90000,
  magnetRadius: 9,
  /** Base torque per tonne when the build has no engine part (every build drives). */
  baseTorquePerT: 240,
  baseTopKmh: 150,
  /** Skid steer yaw acceleration (rad/s²) for builds without steerable wheels. */
  skidSteer: 2.6,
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
  /** Studio undo depth. */
  undo: 50,
});
