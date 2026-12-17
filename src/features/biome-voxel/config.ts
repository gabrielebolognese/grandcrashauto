import { defineFeatureConfig } from '../../game/features';

/** B22 Voxel lands tunables: CONFIG.features.voxel (live in ?debug, read at use time). */
export const VC = defineFeatureConfig('voxel', {
  /** Cubes per blast = min(cubesMax, cubesPerR × radius); blasts smaller than minBlast throw none. */
  cubesMax: 80,
  cubesPerR: 3,
  minBlast: 2.5,
  /** Rapier cube bodies (nearest the camera) by quality; the rest fly analytically. */
  bodiesLow: 20,
  bodies: 48,
  /** Bodies only for blasts within this distance of the camera (m). */
  bodyNear: 170,
  /** Persistent settled cubes (oldest fade first) by quality. */
  persistLow: 600,
  persist: 2000,
  /** Blasts at least this big rain cubes onto piles up to rainReach m away. */
  rainMin: 25,
  rainReach: 200,
  /** Share of 4 m / 2 m cubes (the rest are 1 m). */
  big: 0.42,
  mid: 0.33,
  /** Toy gravity (m/s²) and bounce. */
  gravity: 22,
  restitution: 0.45,
  /** A cube slower than this on landing settles (m/s). */
  settleSpeed: 2.2,
  /** Flying cubes settle where they are after this long (s). */
  maxFlight: 11,
  /** Pile colliders (heightfields per 16 m cell) within this distance of the player, at most pileColliders. */
  pileNear: 380,
  pileColliders: 40,
  /** W06 stepped craters for voxel blasts with radius in [craterMin, craterMax) (D04 cuts the bigger ones). */
  craterMin: 6,
  craterMax: 57,
  craterK: 0.45,
  craterDepthK: 0.6,
  /** Settled cubes within this share of the blast radius fly again. */
  rethrowK: 0.6,
  /** Fade-out of a removed cube (s). */
  fadeS: 0.7,
  /** Ground tiles: voxel mesher up to this terrain level (low quality: 1). */
  voxelMaxLevel: 2,
});
