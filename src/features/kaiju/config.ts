import { defineFeatureConfig } from '../../game/features';

/**
 * Y05 · Kaiju "Brinehorn" (CONFIG.features.kaiju, live in ?debug). Read at use time.
 * Lengths in m, times in s (game time), damage in D01 points.
 */
export const KAIJU = defineFeatureConfig('kaiju', {
  height: 150, // visual scale reference (the mesh is built at this height)
  speed: 5.8, // m/s walking (stride / step time)
  speedEnraged: 7.4,
  stepEvery: 2.4, // s between footfalls
  stepEveryEnraged: 1.8,
  stride: 14, // m per footfall
  swing: 0.62, // share of the double step a foot is in the air
  turnRate: 0.14, // rad/s max heading change
  arrive: 70, // m: the goal counts as reached
  hp: 25000,
  core: 3, // × damage on the chest core
  coreR: 10,
  horns: 1500, // hp per horn
  riseS: 8,
  scan: { grid: 200, range: 3000, minDepth: 40, seaRange: 9000 },
  step: {
    radius: 12, damage: 1500, impulse: 55, reach: 120, crater: 14, craterIn: 1600, carBounce: 40,
    shakeAt100: 0.4, shakeFar: 2600, dustIn: 5000,
  },
  attacks: {
    every: [6, 12] as [number, number],
    everyEnraged: [4, 8] as [number, number],
    tail: { seconds: 3.4, arc: 120, radius: 110, damage: 7000, tick: 0.1 },
    stomp: { reach: 300, damage: 5000, radius: 30, crater: 24 },
    grab: { reach: 80, seek: 130, hold: 2, speed: 60, hitDamage: 6000 },
    breath: { charge: 3, seconds: 4, range: 700, dps: 600, sweep: 25, radius: 9, blastEvery: 0.35, enragedEvery: 15 },
    roar: { seconds: 3.4, flee: 800, glass: 150 },
    swat: { reach: 140, hit: 26, cooldown: 6 },
    catchHead: 60, // m: the player's plane this close to the head gets caught (throw-back)
    catchCooldown: 25,
  },
  fall: { stagger: 4, seconds: 8, search: 200, damage: 60000, radius: 45, ring: 900, tilt: 1.47 },
  lod: { low: 1400, medium: 2600, high: 4200 } as Record<string, number>,
  maxDist: 22000,
  colliderIn: 2200,
  glow: 1.6, // fissure emissive
  glowNight: 1.4,
  sound: true,
});
