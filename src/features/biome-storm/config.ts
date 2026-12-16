import { defineFeatureConfig } from '../../game/features';

/** B25 · Storm realm tunables (CONFIG.features.biomeStorm, live in ?debug). Read at use time. */
export const BS = defineFeatureConfig('biomeStorm', {
  /** Realm strike scheduler: seconds between bolts at core 1 (÷ core, ÷ E03 rate); never slower than maxInterval. */
  intervalMin: 0.8,
  intervalMax: 2.5,
  maxInterval: 3,
  /** Superbolt odds per realm bolt. */
  superChance: 1 / 8,
  /** Share of realm bolts that go for your plane when you fly in the realm (× highMul above highAgl). */
  planeChance: 0.14,
  highAgl: 800,
  highMul: 1.3,
  /** Bolts land within this radius (m) of you. */
  radius: 3000,
  /** Width (m) of the core ramp inside the border (core = 1 beyond it). */
  coreDist: 2000,
  /** Realm weight at the player above which B25 owns the lightning (E03 / W07 defer). */
  ownWeight: 0.5,
  /** Ball lightning × inside the realm (F05). */
  ballMul: 4,
  // ── reactions ──
  /** Fulgurites within this radius glow after a strike (m; low quality: lowGlowR). */
  glowR: 200,
  lowGlowR: 100,
  /** Glow wave speed through a fulgurite field (m/s). */
  glowWave: 260,
  /** Max fulgurites lit per strike. */
  glowMax: 40,
  // ── glass scars ──
  glassR: [40, 100] as [number, number],
  glassDepth: [6, 14] as [number, number],
  glassGlowS: 20,
  glassCap: 40,
  /** No new glass crater within this many metres of another one (the strike polishes the old one instead). */
  glassSpacing: 60,
  // ── tesla lines ──
  /** D01 hit points of each D03 section of a tower (≈ a jet crash or ~10 missiles at the foot topples it). */
  teslaSegHp: 6000,
  /** Share of realm bolts that hit a roadside rod ahead of you while you are on a storm road. */
  roadShare: 0.25,
  // ── lightning trees ──
  /** D01 hit points of each of the 5 trunk sections (a jumbo crash ≈ 15,000). */
  treeSegHp: 14000,
  // ── anvils ──
  /** D01 hit points of a floating anvil (spec 150,000 is beyond any weapon: ≈ a jet crash or ~12 missiles). */
  anvilHp: 4000,
  /** × g for the 1 km fall (1.4 ≈ 12 s from 1 km). */
  anvilG: 1.4,
  /** Anvil gate: crossing distance to the arc line (m) and the per-gate cooldown (s). */
  gateR: 55,
  gateCooldown: 1.5,
  // ── targets offered to E03 ──
  /** Score multipliers (score = height × mul − 0.5 × distance). */
  rodMul: 1.4,
  fulguriteMul: 1.1,
});
