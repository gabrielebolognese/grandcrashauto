import { defineFeatureConfig } from '../../game/features';

/** B14 · Violet forest live module (CONFIG.features.violet, live in ?debug). Read at use time. */
export const CFG = defineFeatureConfig('violet', {
  /**
   * Light painting (pollenTrail.ts): ring-buffer motes (low / other quality), life (s), the night gate (uNight), the
   * trail of the player body below `trailAgl` m above the ground, faster than `trailSpeed` m/s, ~`trailRate` motes/s.
   * Bursts: a violet tree breaking (motes per tree, ≤ `burstFrame` per frame), a blast (motes per metre of radius,
   * within `blastR` m of the camera). Sparks: the pod fireworks' own ring.
   */
  trail: {
    motes: { low: 1200, high: 4000 },
    sparks: { low: 600, high: 1500 },
    life: 30,
    night: 0.5,
    trailAgl: 140,
    trailSpeed: 3,
    trailRate: 130,
    burstTree: 14,
    burstFrame: 160,
    burstBlast: 2.2,
    blastR: 1000,
    size: 0.55,
  },
  /**
   * Bloom pods (pods.ts): blast radius (m) and Δv impulse, neighbour reach (m), delay to the neighbours / between a
   * tree's own pods (s), pods per chain, the minimum gap between two pops (s: 60 pods ≥ 3 s), visual fx.blast pops per
   * second, sparks per pod, the player's touch radius (m), the weapon-ray reach (m) and its pod radius ×.
   */
  pods: {
    radius: 6,
    impulse: 4,
    neighbour: 25,
    delay: [0.15, 0.4] as [number, number],
    crackle: [0.08, 0.24] as [number, number],
    maxChain: 60,
    minGap: 0.05,
    blastsPerS: 9,
    sparks: 34,
    touch: 2.6,
    rayReach: 380,
    rayPodMul: 2.4,
    /** A tree whose pods all popped stays spent (dark, no pods) for this long, then its pods may grow back (s). */
    spentS: 1800,
  },
  /**
   * B14-b structures (structures/*): the streamer runs while the violet forest is within `reach` m; each kind is built
   * within its view distance (m, × 0.75 on low quality) and disposed beyond 1.3 ×. Sites: src/terrain/gen/violetSites.ts.
   */
  structures: {
    on: true,
    reach: 8000,
    view: { walkway: 1600, lodge: 2200, dome: 2600, garden: 4500, arch: 7000 } as Record<string, number>,
    /** Player masses on rope bridges (kg): car / walker. */
    carMass: 1500,
    footMass: 80,
  },
});
