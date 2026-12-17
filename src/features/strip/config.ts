import { defineFeatureConfig } from '../../game/features';

/** T5-N04 · Jackpot Strip tunables (CONFIG.features.strip, live in ?debug). */
export const STRIP = defineFeatureConfig('strip', {
  /** S01 build radius (m): the far LOD (beam, glow, silhouette) shows from here. */
  view: 16000,
  /** Near build starts (m from the boulevard axis) / near LOD shows. */
  nearR: 4200,
  lodR: 3500,
  /** D03 band hit points, D01 sign pylon hit points. */
  bandHp: 4200,
  signHp: 600,
  /** Sign short-out wave (tubes / s) and the sparks per sign. */
  tubeWave: 25,
  sparksPerSign: 20,
  /** Slot machine: win chance, skull chance, the lever's trigger speed (m/s) and its context-button reach (m). */
  winChance: 1 / 6,
  skullChance: 1 / 12,
  leverSpeed: 14,
  leverReach: 60,
  /** Coins: count per jackpot (desktop / phone), life (s). */
  coins: 2000,
  coinsPhone: 700,
  coinLife: 90,
  /** Roulette ball: mass (kg), turntable spin (rad/s), ball speed round the rim (rad/s), guide stiffness, roll boost
   *  (m/s² down the strip while free), max speed (m/s), fence hit speed (m/s), release reach (m). */
  ballMass: 180000,
  spin: 0.05,
  ballSpin: -0.2,
  guide: 6,
  rollBoost: 2.2,
  ballMax: 34,
  fenceSpeed: 12,
  releaseReach: 80,
  /** Fountain: show period (game minutes), push on cars at a full jet (× g). */
  showEvery: 15,
  jetPush: 1.4,
  /** Implosion: countdown (s), dust front speed (m/s), reach (m), slow-mo. */
  countdown: 10,
  dustSpeed: 25,
  dustReach: 400,
  slowmo: 0.35,
});
