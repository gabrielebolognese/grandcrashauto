import { defineFeatureConfig } from '../../game/features';

/**
 * H06 · Hero inside planes: live tunables (CONFIG.features.heroCabin, ?debug panel; read at use time). Metres, m/s,
 * seconds (game time unless named real).
 */
export const HC = defineFeatureConfig('heroCabin', {
  /** F boards an intact flying plane whose fuselage is this close (m). */
  boardRange: 40,
  /** The swoop to the window: closing speed over the plane's own (m/s), give up and board anyway after (s). */
  swoopSpeed: 70,
  swoopTimeout: 1.4,
  /** Tumbling in through the window: speed across the cabin / up (m/s, relative to the cabin). */
  entryIn: 4.4,
  entryUp: 1.6,
  /** Real seconds at time scale `boardSlow` while he tumbles in (the passengers scream). */
  boardSlow: 0.45,
  boardSlowS: 0.5,
  /** The punch: reach from the eye along the look (a wall within it = smash out), cooldown (s), passengers within
   *  passengerReach of the fist are thrown at punchThrow m/s. */
  punchReach: 2.6,
  punchCooldown: 0.22,
  passengerReach: 1.5,
  punchThrow: 7,
  /** Smash out: decompression pull toward the hole (m/s²) until he is within 0.9 m or breachTime s, then out at
   *  holeOut m/s; joints of his section within smashJointR m of the hole break (the plane, now a sky plane, splits). */
  breachPull: 42,
  breachTime: 0.45,
  breachSlow: 0.4,
  holeOut: 11,
  smashJointR: 4,
  smashEnergy: 500,
  /** Passengers sucked out with him (C03 ragdolls; halved on low). */
  suckedOut: 4,
  /** Burst up: launch speed (m/s) and blast energy on the section's joints. */
  burstSpeed: 60,
  burstEnergy: 700,
  /** Rip the wing: hold E this long facing the window over the wing, then the whole wing goes after ripDelay s. */
  ripHold: 1.2,
  ripDelay: 0.6,
  /** Blink out: metres beside / above the plane. */
  blinkSide: 25,
  blinkUp: 8,
  /** Nosedive: the flight path the assists hold (rad, clamped by the plane's own −25° limit), he gets up after (s). */
  diveGamma: -0.55,
  diveGetUp: 0.4,
  /** A crash with him inside: he bursts out of the wreck this long after the impact (s), up at crashUp m/s. */
  crashDelay: 0.3,
  crashUp: 28,
  /** The look-back shot after leaving (s): the plane over his shoulder. */
  camLook: 1.8,
  /** Seat-row bowling: dash speed that tears rows loose (m/s), rows kept in the pile (per plane). */
  bowlSpeed: 9,
  pileMax: 48,
  /** Rescue: hold E on a passenger this long while the plane breaks (s). */
  rescueHold: 0.5,
  /** Desktop key hint (s). */
  hintS: 10,
});
