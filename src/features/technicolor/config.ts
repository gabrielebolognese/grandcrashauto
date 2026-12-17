import { defineFeatureConfig } from '../../game/features';

/** T8-N05 · CONFIG.features.technicolor (live in ?debug). The paint layer's own numbers: PAINT_CFG (src/fx/paint). */
export const TECH = defineFeatureConfig('technicolor', {
  /** Paint radius (m) per blast tier (the splat, not the damage). */
  tierR: { small: 6, medium: 14, huge: 45 },
  /** Legacy `explosion` events: radius × this, clamped. */
  legacyK: 1.1,
  legacyMin: 4,
  legacyMax: 60,
  /** Satellite splats per blast (min..max). */
  satMin: 3,
  satMax: 8,
  /** Same blast reported twice (blast + explosion + damage.hit) within this many s and × r m = one paint. */
  dedupeS: 0.35,
  dedupeK: 0.6,
  /** Ignore explosions smaller than this (m). */
  minRadius: 2.5,
  /** Player car painted when within × r of a blast. */
  carK: 1.8,
  /** Rainbow nuke. */
  nuke: { rings: 7, inner: 400, outer: 3000, falloutS: 60, segs: 160, steps: 64 },
  /** Powder: puff count per cloud and life (s). */
  powder: { puffs: 26, life: 6 },
  /** Festival (see Festival.ts). */
  festival: { dancers: 1500, dancersPhone: 400, handles: 60, bpm: 124, dropBars: 8, sheetsPhone: 2 },
});
