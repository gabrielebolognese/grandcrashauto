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

  // ── G03 rules (become.ts / rules.ts) ──
  /** Lowest start height above the ground (m) of flying playables (spec: planes 300, jets 200, helicopters 30). */
  minAglPlane: 300,
  minAglJet: 200,
  minAglHeli: 30,
  /** Into something on the ground from higher than this (m): same position and velocity (it falls). */
  fallAgl: 30,
  /** The hero hovers where you were: your speed × this. */
  heroKeep: 0.3,
  /** Air → air: your speed, at least the cruise of what you become, at most airSpeedMax × that cruise. */
  airSpeedMax: 1.8,
  /** Car → car swaps at speed: the twin you leave sits this far (m) behind the new car's bumper, along its path. */
  carGap: 1.6,
  /** Become a car out of an EXPLODED car ("wreck stays"): its burnt-out shell (V01 silent wreck) stays where it lies
   * and the fresh car is put beside it, wreckGap m apart. Off = the wreck turns into the new car (old behaviour). */
  wreckStays: true,
  wreckGap: 1.2,
  /** The shell's embers + thinning smoke column (game s, V01 smoulder; 0 = cold). */
  wreckSmoulder: 40,
  /** The flames carry over first: the shell burns on for this long (game s), dying down into the smoulder. */
  wreckBurnS: 12,

  // ── swap feel ──
  /** FOV punch (deg) over punchS real seconds, the camera eases from the old view over easeS real seconds. */
  punchFov: 10,
  punchS: 0.25,
  easeS: 0.6,
  /** Light burst at the swap point (fx.flash peak, decay s, range m) + the shimmer shell (real s, radius m). */
  flashPeak: 9,
  flashDecay: 0.35,
  flashRange: 40,
  shellS: 0.5,
  shellRadius: 7,
  /** Whoomp + chime when you swap (game AudioContext, sfx bus). */
  sound: true,

  // ── quick list (Y / pad View + Y / long-press ☰) ──
  /** Game time while the quick list is open (bullet-time pick); ramped over quickRampS real seconds. */
  quickTimeScale: 0.2,
  quickRampS: 0.14,
  /** Tiles (8 max: keys 1–8). */
  quickMax: 8,
});
