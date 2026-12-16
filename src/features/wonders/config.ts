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
  /** Kinematic collapse (our own engine): gravity ×, max hinge rate (deg/s), arch sag time (s), stub height share. */
  fall: { gravity: 0.85, maxRate: 25, archSag: 6, stub: 0.2, sinkShare: 0.16, tumble: 6 },
  /**
   * D03's conventions on that engine (wonders stay off ctx.collapse: km-scale pieces tumble free, kind plans, their
   * own D01 handle with weak spots / resist / aim point): staged failures for `stageKinds` (every section that lost
   * its support waits a seeded delay in [stage0, stage1] s, then falls with whatever still rests on it), the sonic
   * boom (a hinge's tip past boomSpeed m/s: D03's `collapse.boom`), the big-landing beat (a section ≥ beatSize m
   * lands: F02 ring, 'huge' from hugeSize m = cars flip; D03's `collapse.impact`; the director's impact beat; at
   * most one per beatGap s per wonder) and one slow-mo dip per collapse within slowDist m of the camera.
   */
  d03: {
    stage0: 0.5, stage1: 6, stageKinds: { pyramid: true } as Record<string, boolean>, boomSpeed: 340,
    beatSize: 120, hugeSize: 400, beatGap: 2.5, slowmo: 0.45, slowS: 1.4, slowDist: 4000,
  },
  /** Landing show: dust puffs per landing, shake reach (m), crush radius × size, trees flattened radius × size. */
  land: { puffs: 18, shakeReach: 9000, crush: 1.15, trees: 1.6 },
  /** Damage handling: hits at or above this impulse (nukes) break every section in reach. */
  nukeImpulse: 60,
  /** Build slice budget per frame (ms). */
  buildMs: 3,
});
