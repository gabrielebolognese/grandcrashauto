import { defineFeatureConfig } from '../../game/features';

/**
 * F05 · Lightning strikes: every tunable number (CONFIG.features.lightning, live-tunable in ?debug). Read at use time.
 * Bolt look, flash, thunder and the storm scheduler are E03's (CONFIG.features.stormstrike).
 */
export const LC = defineFeatureConfig('lightning', {
  // ── "Lightning around me" (any weather) ──
  /** Strikes per minute (god-menu slider 2–30, `lightning around on rate N`). */
  aroundRate: 8,
  rateMin: 2,
  rateMax: 30,
  /** Phones never go above this (strikes/min). */
  phoneMaxRate: 10,
  /** Strike distance from the player (m): on the ground / flying. */
  radius: [40, 400],
  airRadius: [300, 2500],
  /** Share of strikes aimed inside the camera's forward cone, and the cone's full angle (deg). */
  coneShare: 0.6,
  coneDeg: 120,
  /** Candidate points per strike (one scanned per frame: ≤ 1 ray per frame). */
  candidates: 6,
  /** Search radius around each candidate point (m). */
  searchRadius: 30,
  /** Score multipliers (applied to positive scores): crowds, cars. */
  weights: { crowd: 1.5, car: 1.3 },
  /** While flying with "around me" on: share of strikes that go for your plane (E03 warning + part damage). */
  planeChance: 0.3,
  // ── people (radius 6 m main, 14 m side flash) ──
  mainRadius: 6,
  sideRadius: 14,
  /** People x-rayed + launched per strike: low, medium, high (phones use the low value). */
  maxPeople: [4, 12, 12],
  /** Glowing skeletons, then the launch. */
  xrayS: 0.25,
  knockDelay: 0.22,
  launchForce: 1.25,
  smokeS: 3,
  // ── cars ──
  carLightsOffS: 5,
  carFireChance: 0.25,
  carBlastChance: 0.1,
  /** Cars within this radius of a strike count as hit (m). */
  carRadius: 5,
  // ── trees ──
  /** Open-ground strikes in a forest fell (charred) every tree this close (m). */
  treeRadius: 5,
  /** A bolt into a tree's crown (E03 Targeting / `lightning strike tree`): the struck tree + its neighbours this close. */
  treeHitRadius: 3,
  /** Superbolts fell a charred clearing this wide (m; ≤ 16 so the trees topple instead of vanishing). */
  treeSuperRadius: 12,
  treeFireRadius: 6,
  /** Close tree hits (camera within this many m) dip into slow-mo as the tree splits. */
  treeSlowMoRange: 60,
  // ── hero ──
  heroRadius: 5,
  heroAuraS: 3,
  // ── ball lightning ──
  ballChance: 1 / 30,
  ballMax: 2,
  ballSpeed: 8,
  ballLife: 6,
  /** Orb radius (m): a 2 m ball. */
  ballSize: 1,
  ballZapRadius: 3,
  /** D01 'electric' damage per second around the orb. */
  ballDps: 50,
  // ── chains (power lines, towers, tall roofs) ──
  chainMinRate: 15,
  chainHops: 3,
  chainRange: 60,
  chainDelay: 0.12,
  // ── lightning rod: the tallest tower near you is hit this many times more often ──
  rodBonus: 3,
  // ── cinematics ──
  /** Close crowd / car hits dip into slow-mo (camera distance m, time scale, real seconds, cooldown s). */
  slowMoRange: 120,
  slowMoScale: 0.3,
  slowMoS: 1.1,
  slowMoCooldown: 8,
  /** Glowing Lichtenberg burn figure on the ground around open-ground / people / car strikes (segments per tier). */
  burnSegments: [40, 90, 140],
  burnSize: 9,
});

export type LightningConfig = typeof LC;
