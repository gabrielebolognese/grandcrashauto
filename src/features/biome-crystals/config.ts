import { defineFeatureConfig } from '../../game/features';

/** B13 · Crystal fields live module (CONFIG.features.crystals, live in ?debug). Read at use time. */
export const CFG = defineFeatureConfig('crystals', {
  /** The module wakes while the crystal fields are within this many m. */
  reach: 4000,
  /**
   * Brittle colossi: a blast (explosion / beam / crush ≥ minRadius m) reaching the foot of a crystal giant (within
   * reachK × its radius + the footprint, below heightShare of its height) cracks it, `crack` s later it shatters.
   */
  brittle: { on: true, reachK: 1.4, heightShare: 0.45, minRadius: 3, crack: 0.45 },
  shards: {
    /** Pool size per quality (one instanced draw). */
    max: { low: 150, medium: 400, high: 600 } as Record<string, number>,
    /** Shards per 100 m of crystal height (a 300 m colossus ≈ 3 × this), big chunks per prism. */
    per100: 150,
    chunks: [3, 5] as [number, number],
    /** The rain spreads over this radius (m); shards glitter on the ground this long (s), the last `fade` s shrinking. */
    spread: 200,
    life: 60,
    fade: 4,
    /** Every `hitEvery` landings: a D01 'impact' (radius, damage, impulse) where the shard came down. */
    hitEvery: 40,
    hitRadius: 6,
    hitDamage: 90,
    hitImpulse: 3500,
    /** A big chunk landing: 'crush' over its size × this. */
    chunkCrush: 1.2,
    /**
     * B13-b: the biggest chunks of a burst within `range` m of the player become REAL bodies (≤ max, low quality
     * lowMax): they tumble, roll down the slopes and block the road; after `life` s they set into the ground (fixed
     * colliders, no dynamic body) until their glitter fades. A hit at ≥ `shatterSpeed` m/s or a blast bursts one.
     */
    bodies: { on: true, max: 4, lowMax: 2, range: 350, life: 9, mass: [2500, 45000] as [number, number], shatterSpeed: 14, impactDv: 9 },
  },
  resonance: {
    on: true,
    /** Crystals within `radius` m of a shatter resonate after delay + d / speed s and take (1 − d / radius) × dmgK. */
    radius: 400,
    speed: 160,
    delay: 0.5,
    dmgK: 0.8,
    /** A giant breaks once its accumulated resonance ≥ breakAt (× its own toughness: colossi 1, spires 0.9, towers 0.6). */
    breakAt: 0.55,
    maxDepth: 4,
    lowDepth: 2,
    maxBreaks: 40,
    /** At most one W04 break per `gap` s (a chain rolls instead of popping at once). */
    gap: 0.1,
    /** Scatter crystals shattered per pulse (cap). */
    scatter: 40,
    /** Slow-mo when a chain reaches `slowAt` breaks. */
    slowAt: 4,
  },
  prism: { on: true, count: 6, range: 2500, length: 460, width: 14, intensity: 0.42, hours: [6, 9, 17, 20] as [number, number, number, number] },
  arches: { on: true, spacing: [1200, 1800] as [number, number], range: 3200, colliders: 450, minWeight: 0.6, max: 24, hp: 2400 },
  rods: { on: true, range: 2000, mul: 1.8, charge: 3 },
  /** B13-b: singing crystal bridges over the gorges (built within `range` m; slab D01 hp; shards per slab burst; ≤ maxFalling slab bodies). */
  bridge: { on: true, range: 3000, slabHp: 1600, slabShards: 90, maxFalling: 4 },
  /**
   * B13-b: crystal mines (built within `range` m; carts are kinematic bodies within `bodies` m, roll at `speed` m/s,
   * derail when rammed at ≥ derailSpeed, burst at ≥ popSpeed; headframe D01 hp).
   */
  mine: { on: true, range: 3000, bodies: 350, speed: 5, derailSpeed: 6, popSpeed: 26, headHp: 1500 },
  /**
   * B13-b: research observatories (built within `range` m; the context button within `button` m; the lens reaches
   * crystal giants within `reach` m, turns at turnRate rad/s, charges `charge` s, rests `cooldown` s; D01 hp;
   * `angry` = shoot it and it fires back, a near miss).
   */
  observatory: { on: true, range: 3000, button: 600, reach: 2500, turnRate: 0.9, charge: 2, cooldown: 4, hp: 3500, angry: true },
});
