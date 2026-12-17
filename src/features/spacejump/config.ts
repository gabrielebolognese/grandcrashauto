import { defineFeatureConfig } from '../../game/features';

/** Y07 · Space jump tunables: CONFIG.features.spacejump (live in ?debug; read at use time). */
export const SJ = defineFeatureConfig('spacejump', {
  /** Start height (m above the ground under you). */
  altitude: 30000,
  /** Jet start: speed (m/s) and nose-down pitch (deg). */
  jetSpeed: 200,
  jetPitch: 60,
  /** Time warp ×scale while above warpFloor (m); released there or on any crash. */
  warpScale: 4,
  warpFloor: 3000,
  /** Orbital view: the orbital ground fades in fadeLo → fadeHi (m); the flat far layers (horizon ring, giants, ocean
   *  grid) hide above hideAt; curvature ramps curveLo → curveHi; sky tint skyLo → skyHi; fog gone fogLo → fogHi. */
  fadeLo: 6000,
  fadeHi: 8000,
  hideAt: 8200,
  curveLo: 8000,
  curveHi: 14000,
  skyLo: 10000,
  skyHi: 20000,
  fogLo: 8000,
  fogHi: 12000,
  /** Fake planet radius (m): vertices drop d² / 2R (3 km at 60 km). */
  planetR: 600000,
  /** Orbital ground: grid cells (high / low), outer skirt radius (m), re-bake when the camera is this far from the bake
   *  centre (m), dispose this long (s) after you came down below disposeBelow (m). */
  grid: 256,
  gridLow: 128,
  skirtR: 340000,
  rebakeDist: 22000,
  disposeS: 60,
  disposeBelow: 5000,
  /** Haze: extinction per metre of sea-level air (straight down from 30 km ≈ 0.14, the limb ≈ 0.9). */
  hazeBeta: 1.7e-5,
  /** Camera clip above fadeLo: near = alt / nearDiv (≤ nearMax), far ≥ alt × farMul, the limb, ≤ farMax (m). */
  nearDiv: 4000,
  nearMax: 4,
  farMul: 4,
  farMax: 400000,
  /** Jets: speed cap above capAlt (m/s), drag-free model above it, deceleration limit below it (m/s²). */
  jetCap: 1000,
  capAlt: 10000,
  jetDecel: 25,
  /** Re-entry glow: speed (m/s) and height (m) gates; heat = ρ/ρ0 · (v / 500)³. */
  glowSpeed: 250,
  glowAlt: 12000,
  glowHeatLo: 0.01,
  glowHeatHi: 0.25,
  /** Orbital strike: impacts faster than this (m/s); fireball r = clamp(strikeK · E^(1/3), rMin, rMax) m. */
  strikeSpeed: 400,
  strikeK: 0.06,
  rMin: 30,
  rMax: 180,
  /** Plume height (m) and life (s). */
  plumeH: 2000,
  plumeLife: 90,
  /** The wide shot after a strike (real s); the reveal shot at 30 km (real s, 0 = off). */
  wideS: 4.5,
  revealS: 4,
});
