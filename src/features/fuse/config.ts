import { defineFeatureConfig } from '../../game/features';

/** T6-N12 · Fuse: live-tunable numbers (CONFIG.features.fuse, ?debug sliders). Read at use time. */
export const FUSE = defineFeatureConfig('fuse', {
  /** One sample every `spacing` m of travel; lifted `lift` m off the surface. */
  spacing: 0.8,
  lift: 0.08,
  /** Air hosts (hero, jets, helis) lay onto the first static surface below, up to this far down (m). */
  dropReach: 600,
  /** Samples interpolated per frame at most (fast jets: wider spacing instead). A jump bigger than this (m) = a new line. */
  catchUpMax: 48,
  teleportGap: 120,
  /** Spool per cord kind (m), refilled at refillRate m/s while not laying. */
  spool: 3000,
  refillRate: 50,
  /** Live hand-laid lines desktop / phone (written words and rings have their own room), samples desktop / phone. */
  maxLines: 8,
  maxLinesPhone: 4,
  maxSamples: 6000,
  maxSamplesPhone: 2000,
  /** Lines touching within joinDist m join (junction); a loop closes when the end comes back within closeDist. */
  joinDist: 1.5,
  closeDist: 8,
  /** A closed loop needs this much enclosed area (m²) to be a ring charge. */
  ringArea: 200,
  /** FIRE tap (s) = knot; ALT double-tap window (s); ALT hold (s) = cut. */
  tapS: 0.2,
  doubleS: 0.5,
  cutHoldS: 1,
  /** Flame speeds (m/s, game time). */
  speedDet: 400,
  speedSlow: 14,
  speedThermite: 5,
  /** Detcord: a blast every detSpacing m (radius, Δv), a crater every detCrater m, a dirt curtain every detDirt m,
   * glass shatter sphere every detGlass m (radius detGlassR). */
  detSpacing: 6,
  detRadius: 7,
  detImpulse: 14,
  detCrater: 12,
  detCraterR: 2.5,
  detDirt: 18,
  detDirtH: 20,
  detGlass: 30,
  detGlassR: 35,
  /** Fleet cars on a detcord line get thrown up (m/s) and rolled. */
  detLiftMin: 6,
  detLiftMax: 10,
  /** Slow fuse: a fire tick every slowTick m (radius), the wildfire lit every slowIgnite m, char marks every slowMark m. */
  slowTick: 2,
  slowRadius: 1.5,
  slowIgnite: 6,
  slowMark: 4,
  markLife: 300,
  /** Thermite: a fire tick every thermTick m (radius), a molten mark every thermMark m, cars split within thermCar m. */
  thermTick: 1,
  thermRadius: 2,
  thermMark: 3,
  thermCar: 2.2,
  /** Thermite cuts a building's column at most once per lot every thermLotS s. */
  thermLotS: 2,
  /** Knots: blast radius, Δv, crater; ≥ knotBurst knots within knotBurstS s = a director cue. */
  knotRadius: 22,
  knotImpulse: 24,
  knotCrater: 6,
  knotBurst: 3,
  knotBurstS: 2,
  /** Gas mains within this many m of a burning sample ignite. */
  gasReach: 3,
  /** Ring charge: lift Δv range (m/s, light → heavy), equivalent-radius cap for the lift (m), crater cap (m),
   * slow-mo scale / seconds, D02 lots collapsed at most. */
  ringLiftLight: 22,
  ringLiftHeavy: 14,
  ringMaxR: 250,
  ringCraterMax: 120,
  ringSlowmo: 0.35,
  ringSlowmoS: 1.5,
  ringLots: 14,
  ringBodies: 160,
  /** Overhead cut: a line at least this long (m) or any ring gets the top-down shot first (the flame waits holdS). */
  cinematic: true,
  cineMinLen: 300,
  cineHoldS: 0.6,
  /** Cord look: radius (m); burnt ribbon widths (m) per kind; scorch ribbons kept at most. */
  cordR: 0.09,
  charDet: 3.2,
  charSlow: 0.9,
  charThermite: 1.5,
  maxChar: 8000,
  /** Thermite trench cools from orange to black over this many s. */
  meltCoolS: 40,
});

export type FuseCfg = typeof FUSE;
