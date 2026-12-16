import { defineFeatureConfig } from '../../game/features';

/** H03 · Rush combos tunables: CONFIG.features.heroCombos (live in ?debug; read at use time, never copy out). */
export const HC = defineFeatureConfig('heroCombos', {
  // ── acquisition + lunge ──
  /** Auto-lunge reach (m) and cone half-angle (deg; phones: "in view"). */
  reach: 30,
  coneDeg: 35,
  touchConeDeg: 58,
  /** Lunge speed (m/s, × √ form speed) and the stop distance from the target's surface (m). */
  lungeSpeed: 70,
  stopDist: 1.6,
  // ── chain ──
  /** Rhythm: a tap within this many seconds after a hit's recovery chains (else the chain starts over). */
  window: 0.35,
  /** Seconds a hit needs before the next one can land (taps sooner are buffered). */
  minGap: 0.13,
  /** Δv (m/s) of a 1× hit on a dynamic body (mass × baseDv × multiplier) and the D01 impulse of a 1× hit. */
  baseDv: 9,
  hitImpulse: 10,
  hitRadius: 2.5,
  /** Multipliers: jab, jab, hook (sideways), uppercut (launch). */
  jab: 1,
  hook: 1.6,
  upper: 2.5,
  /** Uppercut launch speeds (m/s up, × √ form speed). */
  launchPerson: 30,
  launchCar: 24,
  launchTruck: 14,
  launchShip: 12,
  /** Hit-stop (real seconds) per hit / the 4th / the hammer-fist, at this time scale. */
  hitStop: 0.06,
  hitStop4: 0.09,
  hitStopHammer: 0.16,
  hitStopScale: 0.08,
  /** Camera kick per hit: trauma + FOV punch (deg). */
  shake: 0.2,
  fov: 2,
  // ── blink behind + hammer-fist ──
  /** Seconds after a launch V puts him above-behind the target (else V is the normal blink). */
  blinkWindow: 1.2,
  blinkUp: 3,
  blinkBack: 3,
  blinkSlow: 0.35,
  blinkSlowS: 0.5,
  /** He rides above a launched target this long (s) waiting for the hammer-fist. */
  followS: 1.8,
  /** A launched target stays hammerable this long (s) after the launch (FIRE = ki dash above it + hammer). */
  launchS: 3.2,
  hammerSpeed: 80,
  craterR: 6,
  craterDepth: 1.6,
  hammerDmgR: 8,
  /** Cars within this radius of the hammer crater hop (Δv m/s at the centre). */
  hopR: 18,
  hopDv: 8,
  // ── Storm Rush ──
  rushHold: 0.6,
  rushHits: 30,
  rushS: 1.5,
  rushDmg: 0.3,
  rushFinal: 4,
  rushCar: 90,
  rushPerson: 60,
  /** Final punch climb (deg above the camera direction, min) so a car flies far before it lands. */
  rushLift: 9,
  // ── collateral juggle (uppercut shock) ──
  juggleR: 6,
  juggleUp: 9,
  juggleSlow: 0.45,
  juggleSlowS: 0.55,
  // ── planes / ships / buildings ──
  planeR: 4,
  /** Ships shorter than this (m) snap under a hammer-fist and lift on an uppercut. */
  shipSnapLen: 60,
  /** D01 damage of the 4th hit on a building (punches through a facade). */
  facadeDmg: 2600,
  /** Combo counter: ranks by hits. */
  rankClean: 4,
  rankBrutal: 8,
  rankStorm: 30,
});

export type HeroCombosConfig = typeof HC;
