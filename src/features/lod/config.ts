import { defineFeatureConfig } from '../../game/features';

/** Z04 tunables (CONFIG.features.lod, live in ?debug). Read at use time. */
export const LOD = defineFeatureConfig('lod', {
  /** Projected size thresholds (px ≈ radius / distance × screen height / tan(fov/2) × quality lodBias). */
  px: { full: 220, mid: 60, far: 12, cull: 1.5 },
  /** ± share around each threshold before a level changes (no flicker on the edge). */
  hysteresis: 0.12,
  /** Every entry is re-evaluated every N frames (staggered). */
  stagger: 4,
  /** Instances per mid / far pool (one pool per geometry + material). */
  poolCap: 64,
  /** Impostor card light: sun × , ambient ×. */
  card: { sun: 1.1, amb: 0.55 },
  /**
   * The home city's far skyline: parts whose top is ≥ minTop m (tallest first, cap / capLow on the low tier), drawn
   * per building only where the real one is clipped (dither from cut0 × camera far to cut1 × far), boxes inset so the
   * real building always wins; a felled lot (D02) drops to a stump of `stump` × its height.
   */
  skyline: { on: true, minTop: 12, cap: 2600, capLow: 1200, cut0: 0.8, cut1: 0.95, inset: 0.985, stump: 0.12, windows: 1 },
  /**
   * Far towns (farTowns.ts): known S05 towns that aren't built, as walls + roofs in one draw, out to `reach` m (and
   * quality.farViewKm) wherever the haze is under `maxHaze`; at most `cap` buildings (`capLow` on the low tier).
   */
  towns: { on: true, reach: 14000, maxHaze: 0.96, cap: 2400, capLow: 700 },
  /** `lod demo`: the test landmark (the Lantern Spire): distance (km), height (m). */
  demo: { km: 25, height: 720 },
});
