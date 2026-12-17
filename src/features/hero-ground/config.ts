import { defineFeatureConfig } from '../../game/features';

/** T8-N04 · Groundbreaker tunables: CONFIG.features.heroGround (live in ?debug; read at use time). */
export const GB = defineFeatureConfig('heroGround', {
  // ── sizes (slab radius m) by form; phones cap at phoneMax ──
  rBase: 30,
  rBaseMax: 45,
  rGold: 60,
  rBlue: 80,
  rViolet: 100,
  rAtlas: 140,
  phoneMax: 60,
  /** Hold time (s) for the minimum ring / the form's maximum. */
  holdMin: 0.6,
  holdMax: 2,
  /** Ring centre: how far from the hero it may be (m) and how low he must be (AGL m). */
  aimReach: 600,
  maxAgl: 30,
  // ── shape (× r) ──
  rimDepth: 0.12,
  coreDepth: 0.45,
  // ── lift (game s) ──
  diveS: 0.45,
  heaveS: 0.8,
  heave: 2,
  hangS: 0.4,
  riseS: 1.2,
  slowmo: 0.35,
  slowmoS: 0.8,
  /** Dirt pouring off the underside: s, particles / s (phones: pourPhone). */
  pourS: 6,
  pour: 40,
  pourPhone: 15,
  // ── hold ──
  holdHz: 3,
  holdDamp: 0.55,
  /** Flight speed cap while carrying (m/s). */
  carrySpeed: 160,
  /** Tilt per m/s² of the hero's acceleration (rad). */
  wobble: 0.004,
  // ── throw ──
  throwBase: 70,
  throwAtlas: 140,
  throwCharge: 0.3,
  chargeS: 1.2,
  /** Rapier mass cap (kg) and the soil density (kg/m³). */
  massCap: 4e6,
  density: 2000,
  discusSpin: 2,
  tumbleSpin: 1.4,
  /** Buildings break off the flying slab above this rim speed (ω × r, m/s). */
  breakRim: 25,
  /** Impact: a speed drop > dropK in one step (with ≥ minImpact m/s before). */
  dropK: 0.4,
  minImpact: 12,
  /** Thrown slabs alive at once (desktop / phone). */
  maxThrown: 3,
  maxThrownPhone: 1,
  /** Boulders per break (min / max; phones × 0.5). */
  bouldersMin: 12,
  bouldersMax: 40,
  // ── shatter ──
  shatterSpeed: 30,
  // ── slam / plateau ──
  slamS: 0.55,
  quakeK: 3,
  maxPlateaus: 4,
  maxPlateausPhone: 2,
  // ── surf ──
  surfMin: 22,
  surfCruise: 38,
  surfMax: 55,
  surfBoost: 70,
  surfAccel: 14,
  surfBankDeg: 35,
  surfTurn: 0.55,
  surfClimb: 14,
  surfDive: 18,
  surfImpact: 15,
  // ── riders ──
  carsMax: 24,
  carsPhone: 8,
  peopleMax: 64,
  peoplePhone: 24,
  /** Slip chance per second per rad of tilt above slipTilt (rad). */
  slipTilt: 0.32,
  slipK: 1.6,
  /** People run to the rim at this speed (m/s) while surfing. */
  fleeSpeed: 3.2,
  // ── pit ──
  pipeS: 20,
  gasS: 15,
});
