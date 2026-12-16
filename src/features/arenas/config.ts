import { defineFeatureConfig } from '../../game/features';

/** S06 tunables (CONFIG.features.arenas, live in ?debug). Read at use time. */
export const ARENAS = defineFeatureConfig('arenas', {
  /** Build radius (m, focus → site centre) per arena kind; low quality × lowMul. */
  view: { stadium: 4200, track: 4800, derby: 2600 } as Record<string, number>,
  lowMul: 0.7,
  /** Colliders (stands, towers, barriers, ring wall) within this distance of the arena edge; dropped beyond + hysteresis. */
  physRadius: 600,
  physHysteresis: 150,
  /** Crowd cards per stadium per quality (12,000 seats on high). Track grandstands / derby bleachers: × trackFill / derbyFill. */
  fans: { low: 4000, medium: 9000, high: 12000 } as Record<string, number>,
  trackFans: { low: 1500, medium: 3500, high: 5000 } as Record<string, number>,
  derbyFans: { low: 500, medium: 1100, high: 1600 } as Record<string, number>,
  /** Ragdolls launched from the stands per hit / fall, and alive at once from all arenas (phones: capLow). */
  ragPerHit: 40,
  ragCap: 256,
  ragCapLow: 64,
  /** The wave: one lap of the bowl every `waveEvery` s, `waveSpeed` rad/s, `waveWidth` rad. */
  waveEvery: 40,
  waveSpeed: 0.9,
  waveWidth: 0.32,
  /** Match: real seconds per match minute, kick interval (s), ball physics within this distance (m, not on low). */
  minuteS: 6,
  kickEvery: [1, 3] as [number, number],
  ballBodyRadius: 800,
  /** Stand sections: hp, mass (kg), the support model (ground share / neighbour share each side), staged failure (s). */
  sectionHp: 900,
  sectionMass: 1.6e6,
  groundShare: 0.4,
  sideShare: 0.3,
  stage: [0.25, 1.8] as [number, number],
  /** Floodlight towers: 60 m columns (D03), segment hp. */
  towerHp: 520,
  /** Night floodlight strength on everything inside the bowl (emissive share at uNight = 1). */
  flood: 0.62,
  /** Racetrack: cars per quality, speed band (km/h), overtakes. */
  raceCars: { low: 6, medium: 10, high: 12 } as Record<string, number>,
  raceKmh: [150, 222] as [number, number],
  latG: 2.4,
  accel: 7.5,
  brake: 13,
  /** Kinematic race cars within this distance of the player get a body; conversion to dynamic within contactPad. */
  raceBodyRadius: 160,
  contactPad: 1.6,
  /** Wrecked race cars are cleared and the field refilled after this long (s) once you are farther than refillDist (m). */
  refillS: 45,
  refillDist: 500,
  /** Derby: AI cars, aggression (cruise speed m/s), random reverse chance per s, respawn delay (s) within respawnDist. */
  derbyCars: 10,
  derbySpeed: [11, 17] as [number, number],
  derbyReverse: 0.12,
  derbyRespawn: 20,
  derbyRespawnDist: 500,
  /** Sound (crowd bed, cheers, whistle, race engines). */
  sound: true,
  volume: 0.8,
});
