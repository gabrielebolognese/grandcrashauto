import { defineFeatureConfig } from '../../game/features';

/** B12 · Mushroom forest live module (CONFIG.features.mushrooms, live in ?debug). Read at use time. */
export const CFG = defineFeatureConfig('mushrooms', {
  /** The module wakes while the mushroom forest is within this many m. */
  reach: 4000,
  bounce: {
    on: true,
    /** Rebound = min(max, gain × incoming + add) m/s on a cap top (normal y > minNy); slower falls are ignored. */
    gain: 1.12,
    add: 4,
    max: 60,
    minNy: 0.7,
    minFall: 3,
    /** Down-ray length under the body (m) and the restitution that marks a cap collider (W04 bounce 0.92). */
    probe: 8,
    capRestitution: 0.85,
    cooldown: 0.25,
    /** Planes bounce too (breakup still judges the touch: < 25 m/s vertical reads as a landing). */
    planes: true,
    /** Apex slow-mo: a car rebound ≥ apexSpeed m/s hangs at the top at apexScale for apexHold real s (0 = off). */
    apexSpeed: 36,
    apexScale: 0.35,
    apexHold: 0.9,
  },
  spores: {
    /** Live spore clouds (low: 2), their radius (m), growth (s), life (s), drift (× wind). */
    max: 6,
    radius: 40,
    grow: 1.6,
    life: 20,
    drift: 0.35,
    opacity: 0.72,
    /** Puffball chain: neighbours within `chainR` m pop after `chainDelay` s (± half). */
    chainR: 16,
    chainDelay: 0.35,
    /** The cap slam: spore clouds of this radius around a felled parasol's cap. */
    slamR: 110,
    /** Medium+ blasts on the forest floor throw up a spore cloud (1.4 × the blast radius). */
    blastSpores: true,
  },
});
