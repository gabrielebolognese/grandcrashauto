import { defineFeatureConfig } from '../../game/features';

/** B10 · Swamp & bayou: live tunables (CONFIG.features.swamp, ?debug). */
export const CFG = defineFeatureConfig('swamp', {
  /** the live module wakes when the swamp weight within 3 km of the camera is above this */
  nearWeight: 0.02,
  mud: {
    /** V01 fallback: the player's car sinks into the mud below this speed (m/s) */
    slowSpeed: 8,
    /** sink rate at a standstill (m/s; spec −0.4) and the cap (m: the doors) */
    rate: 0.4,
    maxSink: 1.1,
    /** how fast it rises again on firm ground / at speed (m/s) */
    rise: 0.55,
    /** linear damping while stuck (spec 2.5), ramped with the sunk depth from `dampStart` × */
    damping: 2.5,
    dampStart: 0.3,
    /** stuck at the cap, slower than this (m/s), no throttle, for `swallowS` s → the swamp swallows the car (0 = never) */
    swallowSpeed: 1,
    swallowS: 10,
    /** how deep it goes while being swallowed (m) and how long that takes (s) before the reset */
    swallowDepth: 2.4,
    swallowTime: 3.2,
    /** mud spray from spinning wheels (fx.dust) */
    sprayEvery: 0.09,
    color: 0x4a3c2a,
  },
});
