import { defineFeatureConfig } from '../../game/features';

/** B06 · Jungle live module (CONFIG.features.jungle, live in ?debug). Read at use time. Sites: src/terrain/gen/jungleSites.ts. */
export const CFG = defineFeatureConfig('jungle', {
  /** The streamer runs while the jungle is within `reach` m; each kind is built within its view distance (m, × 0.75 on low). */
  structures: {
    on: true,
    reach: 6000,
    view: { ropebridge: 1500, temple: 1900, camp: 1400 } as Record<string, number>,
  },
  /**
   * B06 waterfalls (falls.ts): draw distance of the falls massifs / Thunder Falls (m, × 0.65 / 0.75 on low), how many
   * small falls at most, mist puffs per small fall (scaled by its width) and per Thunder Falls (none on low).
   */
  falls: { view: 4500, viewGreat: 10200, max: 14, mistSmall: 18, mistGreat: 150 },
  /** B06-b far Thunder Falls (farfalls.ts): W04 far silhouettes of every great fall within reach (m, × lowMul on low). */
  farFalls: { on: true, reach: 36000, lowMul: 0.55, minDist: 0 },
  /**
   * B06-b lianas (lianas.ts): rescan period (s), canopy-tree search radius (m), caps, span range (m), shares of trees
   * with 2 / 1 vines, low vines (across the floor), dangling strands; snap: focus speed (m/s) and hit radius (m).
   */
  lianas: { on: true, every: 1.5, radius: 150, maxTrees: 320, maxItems: 560, minSpan: 8, maxSpan: 26, twoShare: 0.2, oneShare: 0.55, lowShare: 0.2, strandShare: 0.35, snapSpeed: 5, hitR: 1.7 },
  /**
   * B06-b research camps (camp.ts): D03 hp of the hut / water tower and of each mast section, the impact impulse that
   * flattens tents / lights drums, a fuel drum's blast reach (m).
   */
  camp: { hutHp: 260, mastHp: 110, minImpact: 15000, drumRadius: 8 },
  /**
   * B06 temples (temple.ts): D03 hp per tier (× 2.5 for the plinth, the great temple's own), shell blocks popped per
   * hit at most, the share of a tier's shell that must be blown out before it gives way, debris life (s), the impulse
   * an impact / crush needs to pop blocks (a car at ~15 m/s).
   */
  temple: { hp: 420, hpGreat: 950, popsPerHit: 14, giveWay: 0.33, debrisLife: 14, minImpact: 20000 },
  /**
   * B06 stone balls (balls.ts): radius (m), mass (kg), pooled bodies, release stagger (s), initial speed down the stairs
   * (m/s), the push that keeps them rolling while younger than pushS (to minSpeed m/s), crush damage + push impulse
   * per hit, freeze age (s).
   */
  balls: { radius: 3, mass: 60000, max: 8, stagger: 0.45, speed: 10, pushS: 21, minSpeed: 15, crush: 380, push: 16000, freezeS: 22 },
  /**
   * B06 canopy burst (index.ts): any blast ≥ minRadius (m) in the jungle launches a parrot flock (birds, ≤ low/medium/high)
   * and fells the trees in a ring (× ringMul of the radius, over ringS seconds).
   */
  burst: { minRadius: 20, birds: [60, 140, 200] as number[], ringMul: 1.7, ringS: 1.2, cooldown: 4 },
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
