import { defineFeatureConfig } from '../../game/features';

/** B06 · Jungle live module (CONFIG.features.jungle, live in ?debug). Read at use time. Sites: src/terrain/gen/jungleSites.ts. */
export const CFG = defineFeatureConfig('jungle', {
  /** The streamer runs while the jungle is within `reach` m; each kind is built within its view distance (m, × 0.75 on low). */
  structures: {
    on: true,
    reach: 6000,
    view: { ropebridge: 1500 } as Record<string, number>,
  },
  /**
   * B06 waterfalls (falls.ts): draw distance of the falls massifs / Thunder Falls (m, × 0.65 / 0.75 on low), how many
   * small falls at most, mist puffs per small fall (scaled by its width) and per Thunder Falls (none on low).
   */
  falls: { view: 4500, viewGreat: 9500, max: 14, mistSmall: 18, mistGreat: 150 },
  /**
   * Rope bridges (ropebridge.ts): segments ≈ span / segLen (clamped), solver iterations, node mass (kg: planks + rope),
   * rope hit points (two rifle hits cut one), plank blow-out reach (× blast radius), planks per segment (low quality
   * halves them), missing planks, the slack (rest length × span).
   */
  bridge: {
    segLen: 5.2,
    minSeg: 12,
    maxSeg: 40,
    iterations: 14,
    nodeMass: 85,
    ropeHp: 90,
    plankBlast: 0.7,
    planksPerSeg: 8,
    gaps: 0.04,
    slack: 1.025,
    /** Lanterns along the handrails (every k hangers, both sides alternating) + 2 on each anchor post pair. */
    lanternEvery: 6,
    /** Masses on the deck (kg) by the active player mode (unknown ground modes: `other`); planes / ships weigh 0. */
    mass: { car: 1500, foot: 85, hero: 90, truck: 14000, tank: 52000, other: 3000 } as Record<string, number>,
    /** Above this load (kg) the ropes near it fray: hp/s per tonne over the limit (a monster truck snaps it). */
    maxLoad: 9000,
    overloadDps: 14,
    /** Driving faster than this (m/s) pops planks off under the wheels (visual, ≤ `popsPerS`). */
    popSpeed: 22,
    popsPerS: 9,
    /** Slow-mo dip when a span you are on (or within `slowR` m of) goes: scale, real seconds. */
    slowMo: 0.35,
    slowS: 1.4,
    slowR: 90,
  },
});
