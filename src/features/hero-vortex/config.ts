import { defineFeatureConfig } from '../../game/features';

/** T8-N08 · Maelstrom tunables: CONFIG.features.heroVortex (live in ?debug; read at use time). */
export const VX = defineFeatureConfig('heroVortex', {
  // ── size (m) ──
  r0: 30,
  h0: 160,
  /** × size by form: gold / blue / violet / Atlas. */
  kGold: 1.25,
  kBlue: 1.5,
  kViolet: 1.8,
  kAtlas: 3.5,
  /** The hero sits in the eye at this fraction of H. */
  eyeY: 0.35,
  // ── phases (game s) ──
  spinUpS: 2.6,
  windDownS: 1.5,
  /** Tap with nothing around = a cosmetic dust devil (s). */
  devilS: 2,
  /** Key held shorter than this = a tap (s). */
  tapS: 0.3,
  // ── movement ──
  walk: 8,
  boost: 16,
  accel: 10,
  /** Space / Ctrl raise / lower the hero in the eye (m/s), clamp 0.15..0.8 H. */
  climb: 14,
  // ── capture ──
  scanS: 0.1,
  /** Capture reach (× r) and the ball query cap. */
  reach: 1.3,
  maxHits: 40,
  capHigh: 80,
  capMedium: 40,
  capPhone: 24,
  /** Tangential speed range (m/s): faster near the bottom. */
  vtMin: 25,
  vtMax: 45,
  /** Rise rate range (m/s). */
  riseMin: 3,
  riseMax: 8,
  /** People made into ragdolls per 0.5 s. */
  peoplePerHalfS: 10,
  /** Max body mass (kg) the wall can lift (trucks / buses yes, ships via their hold). */
  maxMass: 60000,
  /** Fountain: speed out of the top (m/s, tangential) + up. */
  fountainV: 32,
  fountainUp: 8,
  // ── the wall ──
  wallS: 0.25,
  wallDp: 55,
  wallR: 6,
  collapseS: 3,
  scourEvery: 10,
  // ── water ──
  poolRK: 2.5,
  poolDip: 0.12,
  ringEveryS: 2,
  shipReachK: 2,
  /** A ship spirals to the centre in about this many seconds, then goes under. */
  shipSinkS: 9,
  // ── releases ──
  burstOutMin: 55,
  burstOutMax: 90,
  burstUpMin: 10,
  burstUpMax: 25,
  burstSlow: 0.3,
  burstSlowS: 0.7,
  spearTipS: 0.4,
  spearSpeed: 120,
  spearLen: 600,
  spearLenAtlas: 1800,
  spearHitEvery: 8,
  spearRecoil: 20,
  dropK: 0.4,
  // ── the eye ──
  eyeIdleS: 2,
  eyeSlow: 0.35,
  eyeCutoff: 400,
  eyePitchDeg: 70,
  // ── camera ──
  camDistK: 2.4,
  camDistAdd: 35,
  camUpK: 0.18,
  camFov: 64,
});
