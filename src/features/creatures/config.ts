import { defineFeatureConfig } from '../../game/features';

/**
 * C06 · Giant creatures (CONFIG.features.creatures, live in ?debug). Read at use time.
 * Strider = the 300 m four-legged walker, whale = 30 m sea whales (pods), skywhale = 200 m sky whales.
 */
export const CREATURES = defineFeatureConfig('creatures', {
  strider: {
    speed: 6, // m/s on the path
    hip: 212, // hip height above the planted feet (m)
    upper: 118,
    lower: 118,
    cycle: 10, // s per gait cycle (each diagonal pair steps once)
    swing: 3.6, // s a foot is in the air
    lift: 30, // swing arc height (m)
    turnRate: 0.035, // rad/s max heading change
    probe: 450, // m ahead: water / city check
    drinkS: 20,
    lodNear: { low: 3000, medium: 7000, high: 10000 } as Record<string, number>,
    maxDist: 25000, // drawn up to (m)
    colliderIn: 2600, // kinematic colliders built within (m), removed beyond × 1.2
    villageIn: 1400, // village people drawn within (m)
    step: { radius: 25, damage: 2600, impulse: 60, ring: 120, shakeNear: 500, shakeFar: 3000, shake: 0.55, crater: 13, craterIn: 1800 },
  },
  stagger: { decay: 3, decayDelay: 3, flinch: 10, stumble: 40, topple: 100, provokeHits: 3, provokeWindow: 20 },
  topple: { fall: 30, lie: 90, rise: 40, tilt: 1.36, land: { radius: 150, damage: 30000, impulse: 400, ring: 600 } },
  beam: { seconds: 3, radius: 7, dps: 6000, reach: 2500, color: 0xffd48a },
  spawn: {
    strider: { cell: 20000, chance: 0.3, minDist: 30000, active: 15000, max: 2 },
    whale: { cell: 5000, chance: 0.25, offshore: 2000, active: 5000, maxPods: 3 },
    sky: { cell: 9000, active: 14000, maxClusters: 2 },
    every: 1.5, // s between spawn checks
  },
  whale: { speed: 2.6, surfaceMin: 40, surfaceMax: 90, breach: 0.2, slap: 0.25, colliderIn: 700, depth: 9 },
  sky: { speed: 20, altMin: 300, altMax: 1500, fallLie: 60, rise: 40 },
  glow: 0.35, // base emissive of glowing parts
  glowNight: 2.4, // + at full night
});
