import { defineFeatureConfig } from '../../game/features';

/** S01 tunables (CONFIG.features.wonders, live in ?debug). Read at use time. */
export const WONDERS = defineFeatureConfig('wonders', {
  /** Build radius per kind (m, from the focus to the centre); × lowMul on the low quality tier. Unload at × 1.3. */
  view: { arch: 46000, pyramid: 46000, sentinel: 30000, tether: 52000, ringwall: 42000, monoliths: 30000, lowMul: 0.55 },
  /** Mid LOD inside this distance to the bounds (m), far boxes beyond × 1.25. */
  midDist: 9000,
  /** Fixed colliders + D01 parts within this distance of the bounds (m). */
  colliderDist: 2600,
  /** Cast shadows within this distance (m, medium+ quality). */
  shadowDist: 3500,
  /** Giant-scale haze (clear air): distance (m), max haze, haze colour ×, glow boost. */
  haze: { distance: 17000, max: 0.8, colorMul: 0.93, glow: 1 },
  /** Kinematic collapse (D03 fallback): gravity ×, max hinge rate (deg/s), arch sag time (s), stub height share. */
  fall: { gravity: 0.85, maxRate: 25, archSag: 6, stub: 0.2, sinkShare: 0.16, tumble: 6 },
  /** Landing show: dust puffs per landing, shake reach (m), crush radius × size, trees flattened radius × size. */
  land: { puffs: 18, shakeReach: 9000, crush: 1.15, trees: 1.6 },
  /** Damage handling: hits at or above this impulse (nukes) break every section in reach. */
  nukeImpulse: 60,
  /** Build slice budget per frame (ms). */
  buildMs: 3,
});
