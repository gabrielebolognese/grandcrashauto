import { defineFeatureConfig } from '../../game/features';

/** D02 tunables (CONFIG.features.citydamage, live in ?debug). Read at use time. */
export const CITY = defineFeatureConfig('citydamage', {
  /** A hit activates an intact building when it deals at least this many dp at the wall (explosions: any reach). */
  activateDp: 30,
  /** Bullets vs bay-sized chunks (D01's glass ×4 is meant for windows): × this; small hits add up until activation. */
  bulletK: 0.3,
  /** Fracture grid: bay width (m) and max bays per side; slabs ≤ maxSlabs; ≤ maxChunks per building. */
  bay: 6,
  maxBays: 8,
  maxSlabs: 24,
  maxChunks: 400,
  /** Chunk hit points by kind (D01 material resist applies on top). */
  hp: { concrete: 60, brick: 45, storefront: 25, glass: 30, core: 220, attach: 40 },
  /** A slab fails below this share of its support (perimeter chunks 70 %, cores 30 %). */
  supportFail: 0.4,
  coreShare: 0.3,
  /** Broken chunk → D01 debris: velocity = dir × impulse × falloff × k + up; life (s). */
  debrisK: 0.6,
  debrisUp: 3,
  debrisLife: 8,
  /** Excess damage handed to the chunk above a broken one (sag cascade: storefront hits bring the bays above down). */
  sag: 0.5,
  /** The player's car keeps this share of its pre-impact velocity when it breaks through a wall (drives into the hole). */
  punch: 0.55,
  /** Facade peel: chunks facing a blast at this falloff drop a skin slab (m) without losing support; max per hit. */
  peel: { fMin: 0.25, fMax: 0.6, depth: 0.4, max: 6 },
  /** Pancake: gravity, min time between crushes, velocity kept per crush, rubble rise per crushed slab (× slab height).
   *  An off-centre failure (remaining mass imbalance > balance) leans the falling block up to leanMax rad over leanTime
   *  s (D02-b tune: earlier + a bit more, it read late behind the dust); a balanced one drifts up to wobble rad. */
  pancake: { g: 14, stagger: 0.12, keep: 0.9, rise: 0.15, balance: 0.3, leanMax: 0.24, leanTime: 1.6, crushDown: 3, wobble: 0.06 },
  /** End state: rubble pile footprint × foot, height clamp(h × hK, hMin, hMax), smoke s. */
  rubble: { foot: 1.15, hK: 0.12, hMin: 3, hMax: 18, smoke: 20 },
  /** Dust wall: grows to `grow` × footprint radius in `time` s. Billow (per crushed slab, n by quality): puffs rising
   *  at up (m/s, × min(1, h / 60) + 2) against drag, growing to size × footprint radius over life s. */
  dust: {
    grow: 2.5, time: 4, puffs: { low: 40, medium: 96, high: 220 } as Record<string, number>,
    billow: { n: { low: 1, medium: 2, high: 3 } as Record<string, number>, up: 7, drag: 0.25, size: 1.35, life: 8 },
  },
  /** Office paper drifting out of collapsing towers taller than this (m), for paperTime s. */
  paperMinH: 40,
  paperTime: 10,
  /** Lights die slab by slab, top to bottom: delay between slabs (s), flicker time (s). */
  lights: { step: 0.07, flicker: 0.6 },
  /** Budgets by quality. */
  live: { low: 3, medium: 6, high: 12 } as Record<string, number>,
  chunks: { low: 1200, medium: 2500, high: 6000 } as Record<string, number>,
  /** Colliders: the `near` nearest live buildings (by quality) plus any hit in the last `hot` s or collapsing get exact
   *  colliders (merged runs of intact chunks: the holes are open, you can drive into them); the others keep one cuboid
   *  per standing layer (fewer bodies for the solver). Re-ranked every `every` s; a detailed building keeps its tier
   *  until another one is `margin` m nearer (no flip-flop between two equally near buildings). */
  colliders: { near: { low: 1, medium: 2, high: 4 } as Record<string, number>, hot: 10, every: 0.25, margin: 15 },
  /** Night: fracture faces of lit slabs (rooms seen through the holes, peeled walls) glow warm × this (0 = off). */
  interiorGlow: 1,
  /** F03 director: towers at least minH m tall announce their collapse (bigMoment, score = score + h / perH ≤ maxScore,
   *  ≥ 2 also triggers F08's auto slow-mo); the landing time comes from a dry run of the pancake. */
  director: { minH: 18, score: 0.8, perH: 45, maxScore: 2.4 },
  /** Activations processed per frame (a nuke spreads its city over a few frames). */
  activationsPerFrame: 2,
  /** A hit this strong (dp at the wall) on an intact building skips the live phase: straight to rubble + dust wall
   *  (nukes, meteors), at most ruinsPerFrame per frame. */
  overkill: 1400,
  ruinsPerFrame: 2,
  /** The ground impact of a collapse hits its neighbours: 'crush' dp ≈ (base + height / k) × 8 within footprint × r. */
  impact: { base: 4, perH: 12, r: 1.7 },
  /** Camera shake per crush within this many building heights. */
  shakeReach: 2.5,
});
