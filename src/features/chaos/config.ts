import { defineFeatureConfig } from '../../game/features';

/** F06 · CONFIG.features.chaos (live in ?debug). Read at use time. */
export const CC = defineFeatureConfig('chaos', {
  /** Per level 0..4: events per minute, max concurrent events, min gap between two scheduled events (s). */
  levels: [
    { rate: 0, maxConcurrent: 0, minGap: 0 },
    { rate: 0.6, maxConcurrent: 1, minGap: 45 },
    { rate: 1.5, maxConcurrent: 2, minGap: 18 },
    { rate: 4, maxConcurrent: 4, minGap: 6 },
    { rate: 10, maxConcurrent: 8, minGap: 2 },
  ],
  /** Phones: max concurrent per level, and the min gap multiplier. */
  phoneMaxConcurrent: [0, 1, 2, 2, 4],
  phoneGapMul: 2,
  /** The first event after picking a level comes within this many seconds (instant feedback). */
  firstEventS: [0, 14, 8, 4, 2],
  /** G09's chaos slider (0–3) writes ctx.features.chaos.rateScale; this is the default. */
  rateScale: 1,
  /** Placement band from the player (m), on the ground / flying. */
  distance: [150, 900] as [number, number],
  distanceFlying: [300, 2500] as [number, number],
  /** 70 % of the events land inside the camera's forward cone (deg). */
  coneDeg: 100,
  coneShare: 0.7,
  /** Never closer to the player than this (m), except near-miss events. */
  minPlayerDist: 40,
  /** "Chaos favours you": share of events aimed at your surroundings. */
  favourChance: 0.125,
  /** The level that introduces an event favours it (weight ×). */
  newEventBoost: 2,
  /** Two events within this many metres may combine. */
  comboRadius: 300,
  /** News ticker. */
  ticker: true,
  tickerSeconds: 6.5,
  /** Apocalypse: weight of W07's `apocalypse` red sky (0 = off, 1 = the full apocalypse palette). */
  skyTint: 1,
  /** Leaving Apocalypse after ≥ [1] s of it: an impact-winter aftermath sky for [0] s (0 = none). */
  aftermath: [45, 20] as number[],
  /** Seconds a running event counts when its entry gives no duration. */
  defaultRunS: 12,
});

export type ChaosConfig = typeof CC;
