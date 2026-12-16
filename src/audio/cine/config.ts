import { defineFeatureConfig } from '../../game/features';

/**
 * F11 · Cinematic sound: CONFIG.features.cinesound (live in ?debug; read at use time). Slice 1 = traffic (R04
 * 'traffic.honk' / 'traffic.crash'). The rest of F11 (sub layer, pressure duck, stretch, crowd bed…) adds its blocks
 * here, next to `traffic`.
 */
export const CINE = defineFeatureConfig('cinesound', {
  traffic: {
    enabled: true,
    horn: {
      level: 0.3, // one horn at its ref distance (the player's own horn is CONFIG.audio.horn.level 0.27 at 7 m)
      ref: 20, // m: horns carry
      maxDist: 760, // m (R04 only honks within 600 m of you)
      perEvent: 3, // horns voiced per 'traffic.honk' (its count can be higher)
      maxLive: { low: 2, medium: 4, high: 6 }, // concurrent traffic horns (the rest are dropped, never queued)
      airChance: 0.16, // truck / bus air horns
      compactChance: 0.22, // small-car beeps
      vanChance: 0.18,
      angerRise: 0.045, // per horn: a jam that keeps honking gets angrier (stutters, leaning on the horn)
      angerDecay: 0.03, // per second
    },
    crash: {
      level: 0.8,
      ref: 30, // × (1 + severity)
      maxDist: 1400,
      perSecond: 5, // crunch tokens per second: a 20-car chain reaction is a rolling series, not 20 stacked voices
      burst: 4,
      stuckChance: 0.3, // a driver slumped on the wheel: that wreck's horn drones on (× 0.6 + severity)
      stuckSeconds: [4, 9],
      stuckLevel: 0.26,
      alarmChance: 0.35, // a car alarm wakes up near a crash within alarmDist (R04's far pileups: 380–700 m)
      alarmDist: 650,
      alarmCooldown: 12,
    },
    replies: {
      chance: 0.55, // honk at traffic (H / L3 / horn button) and the drivers around you honk back
      radius: 70,
      max: 3,
      cooldown: 2.2,
    },
  },
});
