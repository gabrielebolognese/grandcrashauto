import { defineFeatureConfig } from '../../game/features';

/** B02 · Farmland live module (CONFIG.features.farmland, live in ?debug). Read at use time. */
export const CFG = defineFeatureConfig('farmland', {
  /** Silo grain-dust collapse: fireball of the dust blast (× silo scale), the two secondary pops (s after the hit),
   *  their reach (m: the next silo in the row is ~8 m away, the barn ~15 m), the roof's launch speed (m/s), slow-mo. */
  silo: {
    fireball: 5.5,
    secondary: [0.7, 1.55],
    reach: [13, 10],
    impulse: 16,
    roofSpeed: 24,
    slowMo: 0.4,
    slowMoS: 1.3,
    slowMoRange: 700,
    grainFireS: 28,
  },
  /** Windmill collapse: how hard the sails are flung (m/s) and their spin (rad/s). */
  windmill: { sailSpeed: 9, sailSpin: 2.4 },
  /** Rolling hay bales: pool ≤ 12 bodies, burn time / life (s), blast push (m/s), mass (kg), friction. */
  bales: { max: 12, burnS: 26, lifeS: 50, push: 10, mass: 260, friction: 0.95, chainEvery: 0.35, farM: 700 },
  /** Balloon mornings: count per quality, altitude range above the ground (m), spawn ring (m), drift (m/s), the
   *  clock window (h), pop range around the envelope (m), and how long a forced flight lasts (s). */
  balloons: { count: { low: 6, medium: 9, high: 12 }, alt: [150, 600], ring: [600, 2400], drift: 3.2, from: 5.5, to: 8.5, popRange: 15, forcedS: 900 },
});
