import { defineFeatureConfig } from '../../game/features';

/** X07 gravity gun tunables (CONFIG.features.gravitygun, live in ?debug). Read at use time. */
export const GG = defineFeatureConfig('gravitygun', {
  /** Reach (m) per host kind. */
  reachFoot: 60,
  reachHero: 90,
  reachHeli: 120,
  reachOther: 70,
  /** Hold distance range (m, in front of the muzzle, + the object's radius) and the default after a grab. */
  holdMin: 4,
  holdMax: 40,
  holdDefault: 12,
  /** One wheel notch / [ ] press / pad tap (m). */
  holdStep: 2.5,
  /** Phone: thumb slide on ALT, m per screen pixel. */
  holdPerPx: 0.12,
  /** PD hold: ω (rad/s) for ≤ lightMass kg, down to omegaHeavy at heavyMass (log scale); ζ light → heavy. */
  omegaLight: 6,
  omegaHeavy: 1.5,
  zetaLight: 0.8,
  zetaHeavy: 0.4,
  lightMass: 2000,
  heavyMass: 300000,
  /** Acceleration clamp (m/s²). */
  accelMax: 220,
  /** Angular damping while held (restored on release); spinning: spinDamping. */
  holdAngDamping: 2.5,
  spinDamping: 0.2,
  /** Spin about the aim axis (rad/s) for light bodies; heavy ones get spinHeavyK of it. */
  spinRate: 6,
  spinHeavyK: 0.35,
  /** Beam extends at this speed (m/s): the grab happens when it touches the target. */
  beamSpeed: 260,
  /** Seek ray rate (Hz) and the assist ball radius (m) when the thin ray misses. */
  seekHz: 10,
  assistRadius: 1.4,
  /** Throw speed (m/s): 0 s charge → throwMin, maxChargeS → throwMax (83 → 167 m/s = 300 → 600 km/h). */
  throwMin: 83,
  throwMax: 167,
  maxChargeS: 2,
  /** Random tumble (rad/s) of a throw. */
  throwSpin: 4,
  /** Thrown bodies: impact detection + CCD for this long (s). */
  thrownS: 4,
  /** A speed drop larger than this in one step (m/s) = an impact. */
  impactDv: 9,
  /** Impact damage points = ½ m Δv² / impactJPerDp, ≤ impactDpMax. */
  impactJPerDp: 4000,
  impactDpMax: 6000,
  /** A fully charged (≥ punchCharge s) car punches through a building: velocity kept × punchKeep, blasts along the path. */
  punchCharge: 1.8,
  punchKeep: 0.82,
  /** Sky planes: grab only below this height above the ground (m). */
  skyMaxAgl: 400,
  /** FIRE with nothing held: a gravity punt (Δv m/s for a 1.5 t body, scaled by √(1500 / m)). */
  puntDv: 26,
  /** People: pelvis steering rate (1/s) and speed cap (m/s) while held. */
  personRate: 7,
  personMaxV: 40,
  /** X07-b animals (C05 ragdolls): centre steering rate (1/s), speed cap (m/s), spin (rad/s) while held. */
  animalRate: 5,
  animalMaxV: 32,
  animalSpin: 4,
  /** A thrown animal hitting a wall / the ground faster than this (m/s) = an impact (D01 dp, dust, thud). */
  animalImpactV: 14,
  /** X07-b: ripping a fixed prop (sign, lamp, city tree) or a scatter tree out of the ground: kick speed (m/s). */
  ripKick: 3,
  /** Sound volume. */
  volume: 0.55,
});
