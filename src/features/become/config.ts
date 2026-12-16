import { defineFeatureConfig } from '../../game/features';

/**
 * G03 · Become anything: live tunables (CONFIG.features.become, ?debug panel; read at use time).
 * Leave-behind: the plane you leave in the air keeps flying, empty (a "ghost"), noses over into a spiral dive and
 * crashes on its own. Angles in radians, times in game seconds unless named real.
 */
export const BECOME = defineFeatureConfig('become', {
  /** The plane you leave in the air stays in the sky, empty (else it goes back to its stand as before). */
  leaveBehind: true,
  /** Leave it behind when it moves faster than this (m/s) or flies higher than minAgl (m) (G03 spec: 20 m/s / 50 m).
   * The plane system (T7) reads minSpeed / minAgl / swapGap / swapDrop when it hands the airframe over. */
  minSpeed: 20,
  minAgl: 50,
  /** Ghost planes alive at once; a new one sends the oldest straight down. */
  maxGhosts: 3,
  /** A ghost still flying after this long (game s) gives up and falls. */
  ghostLife: 150,
  /** The dive: flight-path angle from diveMin to diveMax (rad, down) over diveRamp s; the nose moves ≤ pitchRate rad/s. */
  diveMin: 0.2,
  diveMax: 0.85,
  diveRamp: 16,
  pitchRate: 0.1,
  /** The spiral: bank (rad) from bank0 growing bankRate rad/s up to bankMax; rolls ≤ rollRate rad/s; turn × turnK. */
  bank0: 0.12,
  bankRate: 0.035,
  bankMax: 0.95,
  rollRate: 0.22,
  turnK: 0.75,
  /** Speed (× the type's cruise): gravity along the path minus drag, kept in [speedMin, speedMax]. */
  speedMin: 0.5,
  speedMax: 1.7,
  /** Plane → plane swaps: the old one is moved aside (wingspans + gap, m) and down so the two never touch (read by
   * PlaneSystem.leaveInSky). */
  swapGap: 22,
  swapDrop: 14,
  /** WATCH IT offer (bottom-centre button; O / pad DIRECTOR): real seconds after you leave it; again when the
   * impact is this close (game s). */
  offerSeconds: 9,
  offerImpact: 14,
});
