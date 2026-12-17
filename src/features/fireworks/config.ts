import { defineFeatureConfig } from '../../game/features';

/** Y10 · CONFIG.features.fireworks (live in ?debug; read at use time). Distances m, times s (game time). */
export const FW = defineFeatureConfig('fireworks', {
  /** Program phases (s) and launch rates (shells / s). The 90 s show = opening + body + build + finale. */
  program: { opening: 15, body: 55, build: 10, finale: 15, finaleOnly: 20, openRate: 1, bodyMin: 2, bodyMax: 4, buildRate: 6, finaleRate: 12 },
  /** Burst heights above the barge deck, rise time is solved from the height (drag `k`). */
  heights: { min: 150, max: 320, k: 1.3, gravity: 9.8 },
  /** Star counts at high quality (× quality share) and star life (s). */
  patterns: {
    stars: { peony: 120, chrys: 160, willow: 90, ring: 80, palm: 8, crossette: 16, strobe: 70, shape: 60, crackle: 60 },
    life: { peony: 2.3, chrys: 2.6, willow: 5, ring: 2.2, palm: 3.2, crossette: 1.5, strobe: 2.8, shape: 2.6, crackle: 1.3 },
    /** Star launch speed (m/s) and drag (1/s): spread radius ≈ speed / drag. */
    speed: 62,
    drag: 1.45,
    size: 2.1,
    heat: 6,
  },
  /** Star share per quality; phones use `mobile`. Pool capacity (stars + trails alive at once). */
  quality: { low: 0.4, medium: 0.7, high: 1, mobile: 0.4 },
  pool: { low: 2000, medium: 4000, high: 6500, mobile: 2000 },
  /** Low quality: at most this many shells / s (spec). */
  lowRate: 1.5,
  /** Burst light through fx's POOLED lights (Fx.flash): peak cd, decay 1/s, range m; at most perSecond per second. */
  lights: { peak: 90000, decay: 2.2, distance: 600, perSecond: 4 },
  /** Short streak decals on the water under bursts (not on low). */
  water: { streaks: true, life: 1 },
  /** Smoke: a puff per burst (medium / high) + the smoke ceiling (F10 plume) after the show. */
  smoke: { puffs: true, ceiling: true },
  barge: { hp: 1200, dist: 500, minDist: 300, maxDist: 700, chaosShells: 220, chaosSeconds: 6, flatShare: 0.3, sinkSeconds: 12 },
  /** Planes through a burst: within `radius` of a star shell → sparks + D01 'fire' damage. */
  plane: { radius: 15, damage: 35 },
  /** The clock goes to `hour` when a show starts (unless keep time). */
  hour: 22.5,
  keepTime: false,
});
