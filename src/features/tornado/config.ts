import { defineFeatureConfig } from '../../game/features';

/** F07 · Tornadoes: every tunable number (CONFIG.features.tornado, live in ?debug). Read at use time. */

export const TORNADO_SIZES = ['small', 'big', 'monster'] as const;
export type TornadoSize = (typeof TORNADO_SIZES)[number];

export interface TornadoSizeCfg {
  /** Core radius rc (m) at the ground. */
  rc: number;
  /** Funnel top = cloud base above the ground (m). */
  top: number;
  /** Max tangential wind (m/s) at the core edge. */
  vmax: number;
  /** Bodies are flung out at this height above the base (m). */
  ceiling: number;
  /** Tangential fling speed (m/s), + flingUp. */
  fling: number;
  /** Seconds before it ropes out. */
  life: number;
}

export const TC = defineFeatureConfig('tornado', {
  sizes: {
    small: { rc: 25, top: 600, vmax: 45, ceiling: 120, fling: 30, life: 60 },
    big: { rc: 60, top: 900, vmax: 80, ceiling: 300, fling: 55, life: 90 },
    monster: { rc: 140, top: 1400, vmax: 120, ceiling: 600, fling: 80, life: 120 },
  } as Record<TornadoSize, TornadoSizeCfg>,
  /** Wind → body velocity gain (1/s) per body class. */
  coreK: { car: 0.9, person: 2.5, debris: 4, plane: 0.35 },
  /** Radial inflow = −inflow · v_t (pulls bodies into the core). */
  inflow: 0.35,
  /** Updraft = updraft · vmax inside 1.5 rc, falling to 0 at 3 rc. */
  updraft: 0.6,
  /** Outer profile exponent: v_t = vmax · (rc / r)^outerExp beyond the core. */
  outerExp: 0.6,
  /** Extra vertical speed at the fling (m/s). */
  flingUp: 10,
  /** Seconds a flung body is left alone (it flies off instead of being re-captured). */
  flingCooldown: 7,
  /** Bodies heavier than this (kg) are only pushed (ships, trains). */
  maxMass: 60000,
  /** Captured bodies (nearest first): phones, low, medium, high. */
  capPhone: 12,
  caps: { low: 12, medium: 20, high: 40 },
  /** Max simultaneous tornadoes: phones / desktop. */
  maxPhone: 1,
  maxDesktop: 3,
  /** Wander speed range (m/s) and heading noise (rad/s). */
  speed: [8, 16] as [number, number],
  headingNoise: 0.35,
  /** Chase: × player speed, cap (m/s). */
  chaseMul: 0.8,
  chaseCap: 25,
  chaseMin: 6,
  /** Seconds over a fire before it turns into a firenado; firenado trail patch spacing (m) and their burn time (s). */
  firenadoDelay: 2,
  fireSpacing: 30,
  fireBurn: 20,
  /** Body discovery period (s), damage tick (s). */
  scanS: 0.25,
  damageS: 0.5,
  /** Dust skirt puffs / s (× particleScale; low quality halves it), debris-ring chips / s. */
  dustRate: 120,
  chipRate: 70,
  /** Touch-down (s): the funnel drops out of the cloud. Rope-out (s). */
  touchdownS: 4,
  ropeS: 5,
  /** Cloud-lightning interval (s). */
  boltEvery: [4, 8] as [number, number],
  /** Sky tint reaches full strength within this distance (m) of the camera, fades out at 3×. */
  skyNear: 1500,
  skyWeight: 0.85,
  /** Default spawn distance (m) ahead. */
  ahead: 400,
  /** Physical junk (D01 debris) fed into the vortex per second while it has room. */
  junkPerS: 2,
});
