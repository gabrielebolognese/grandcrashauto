import type { GameContext } from '../../game/contracts';
import { defineFeatureConfig } from '../../game/features';

/**
 * R03 · Railways & trains: live config (`CONFIG.features.rails`, ?debug sliders). Read at use time.
 * Physics numbers follow the spec (1D sim on the line); `arcade` scales traction so a 24-car freight gets going in
 * seconds instead of minutes (the game is a crash toy, not a simulator).
 */
export const RAILS = defineFeatureConfig('rails', {
  /** Traction multiplier on F = min(P/v, μ·m_loco·g) (1 = the real thing). */
  arcade: 3.2,
  /** Adhesion μ (loco weight → max tractive effort). */
  mu: 0.3,
  /** Service / emergency brake decelerations (m/s²). */
  serviceBrake: 0.9,
  emergencyBrake: 1.6,
  /** Rolling resistance (× m g) and aerodynamic drag (N per (m/s)²) for a whole train. */
  rolling: 0.002,
  drag: 8,
  /** Lateral acceleration a_lat (m/s²): safe curve speed √(a_lat·R); above derailK × that, the train leaves the rails. */
  aLat: 1.4,
  derailK: 2.2,
  /** AI: target fraction of the safe curve speed, look-ahead (m), gap kept to the train ahead (m). */
  aiCurveK: 1.15,
  aiLookahead: 900,
  aiGap: 220,
  /** Trains within this radius of the focus (m); ambient counts per quality tier [low, medium, high]. */
  radius: 2500,
  ambient: [1, 2, 3] as number[],
  /** Trains within this distance of the focus get physics bodies (m). */
  bodyRadius: 1400,
  /** Obstacle scan: box length ahead of the front (m), interval (s), mass that derails a train (kg). */
  scanAhead: 30,
  scanEvery: 0.1,
  heavyKg: 20000,
  /** Collisions under this closing speed (m/s) stop the train instead of derailing it. */
  crashSpeed: 8,
  /** Derailment: dynamic cars cap [desktop, phone], coupler break angle (deg) and lifetime range (s). */
  maxDynamic: [24, 10] as number[],
  couplerDeg: 70,
  couplerLife: [0.8, 3] as number[],
  groundFriction: 0.6,
  /** Settled wrecks freeze after (s); removed beyond (m). */
  settleS: 20,
  wreckFar: 3000,
  /** Camera. */
  cam: { dist: 24, height: 6, fov: 58, sens: 0.0032, recentre: 2.5 },
  /** Wheel sparks while braking above this speed (m/s), horn volume. */
  sparkSpeed: 12,
  hornGain: 0.5,
  /** Track drawing: pieces within this distance get sleepers (m), farther ones the flat LOD, up to farDist. */
  nearDist: 520,
  /** Mid LOD (ballast + rail tops) out to here; beyond: 30 m ballast spans (m). */
  midDist: 1500,
  farDist: 5200,
  /** Phones / low tier: everything rails draws stops at terrainViewDistance × this (≈ the fog), near + mid × lowNearK. */
  lowDrawK: 0.85,
  lowNearK: 0.5,
  /** Rolling stock: full models within this distance, a livery-coloured box beyond [desktop, phone / low] (m). */
  trainLod: [700, 300] as number[],
  bogieDist: [320, 150] as number[],
  /** Background line survey: ms per frame [desktop, phone / low]. */
  surveyMs: [1.5, 0.8] as number[],
});

/** Phones and the low tier get the cheap rails (draw distance, LODs). */
export function railLowTier(ctx: GameContext): boolean {
  return ctx.quality.isMobile || ctx.quality.level === 'low';
}

/** How far rails draws track, viaducts and trains (m, ABSOLUTE distance from the camera). */
export function railDrawDist(ctx: GameContext): number {
  if (!railLowTier(ctx)) return RAILS.farDist;
  const tv = ctx.quality.current.terrainViewDistance || 1400;
  return Math.min(RAILS.farDist, Math.max(600, tv * RAILS.lowDrawK));
}
