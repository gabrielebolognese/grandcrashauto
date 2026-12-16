import { defineFeatureConfig } from '../../game/features';

/** G12 · Wonders & discovery (CONFIG.features.wondersUi, live in ?debug). Distances m, times s. */
export const WUI = defineFeatureConfig('wondersUi', {
  /** Horizon labels on (rec mode needs `labels on` as well). */
  labels: true,
  /** Label candidates: distance band (m) and the cone around the screen centre (deg). */
  labelMin: 1500,
  labelMax: 40000,
  coneDeg: 10,
  /** Labels on screen at once (pool of 6 DOM labels). */
  maxLabels: 3,
  /** A label fades out this long after you stopped looking at it. */
  lingerS: 4,
  /** Candidate scan period (real s) and the catalog refresh period (s). */
  tickS: 0.25,
  refreshS: 2,
  /** Seen: within this range and on screen this long → ✓. */
  seenRange: 10000,
  seenS: 1,
  /** Postcard shot the first time a wonder is seen (phones: off by default, toggle). */
  postcards: true,
  postcardS: 3,
  postcardGap: 45,
  /** Time while a postcard plays (slow drift). */
  postcardTime: 0.35,
  /** Take me there in a jet: distance out, speed (m/s), agl = clamp(k × height, min, max). */
  jetOut: 6000,
  jetSpeed: 250,
  jetAglK: 0.6,
  jetAglMin: 300,
  jetAglMax: 3000,
  /** Crash a jumbo into it: seconds to impact (the agent's homing dive). */
  jumboEta: 14,
  /** Thumbnail size (px) and the in-memory LRU. */
  thumbW: 160,
  thumbH: 120,
  thumbCache: 96,
});

export type WuiConfig = typeof WUI;
