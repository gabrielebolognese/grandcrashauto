import { defineFeatureConfig } from '../../game/features';

/**
 * T2-N12 shrapnel cam tunables: CONFIG.features.shrapnelcam (live in the ?debug panel; read at use time).
 * Durations are REAL seconds unless they say "game".
 */
export const SHRAPNEL = defineFeatureConfig('shrapnelcam', {
  /** Blasts at least this big (≈ 1 = a car explosion) flash the 🎥 RIDE prompt, within promptRange m of the camera. */
  promptMin: 0.8,
  promptRange: 1500,
  /** The prompt stays up this long; never two prompts closer than promptGap. */
  promptSeconds: 2.5,
  promptGap: 2,
  /** `0` rides the most recent blast within this many real seconds, else the fastest thing in view. */
  recentBlast: 4,
  /** Candidates are looked for this long (game s) after the blast (the pieces need their kick first). */
  settleDelay: 0.1,
  /** Sphere query radius = base + perMag × magnitude, capped. */
  queryBase: 25,
  queryPerMag: 4,
  queryMax: 120,
  /** Slower than this (m/s) is not "flying". */
  minSpeed: 4,
  /** Time holds: entry (ramped in rampIn), long falls (eta > longEta game s), the bullet-time approach. */
  rideScale: 0.3,
  longScale: 0.6,
  longEta: 3,
  approachScale: 0.08,
  approachEta: 0.3,
  rampIn: 0.2,
  /** Freeze-frame (F08 hitStop) + lens crack when the impact is faster than impactFreezeSpeed m/s. */
  impactFreeze: 0.12,
  impactFreezeSpeed: 25,
  /** Real seconds the ride lingers after the impact (a chain blast in this window hops on). */
  impactHold: 1.0,
  /** Chain: an explosion within chainRadius m of the ridden piece (in flight or just after the impact). */
  chainRadius: 18,
  chainMax: 8,
  hopMax: 12,
  /** Hop whip length (real s). */
  whip: 0.28,
  /** Chase: spring ω, distance = distSize × size + distBase, height = upSize × size + upBase, lead (game s), roll share. */
  chaseOmega: 14,
  distSize: 2.2,
  distBase: 3,
  upSize: 0.6,
  upBase: 0.8,
  lead: 0.25,
  rollShare: 0.15,
  /** Side mode: distance = sideSize × size + sideBase. */
  sideSize: 8,
  sideBase: 4,
  /** Rest: slower than restSpeed m/s for restTime game s ends the ride. */
  restSpeed: 1,
  restTime: 0.6,
  /** End when the piece is this far (horizontal m) from you: its ground colliders are not streamed out there. */
  leaveRange: 450,
  /** Longest ride (real s). */
  maxSeconds: 60,
  /** Brackets on at most this many other pieces (phones: bracketsPhone). */
  brackets: 6,
  bracketsPhone: 4,
  /** Predictor steps (phones: stepsPhone). */
  steps: 60,
  stepsPhone: 40,
  /** Mouse look (rad per px) and its spring back (1/s) after lookHold s without input. */
  lookSens: 0.004,
  lookReturn: 3,
  lookHold: 0.4,
  /** The postcard stays this long. */
  postcardSeconds: 3,
  /** Wind roar level (0 = silent). */
  windLevel: 0.5,
});

export type ShrapnelTuning = typeof SHRAPNEL;
