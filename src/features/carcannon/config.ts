import { defineFeatureConfig } from '../../game/features';

/** Y01 · Skyshot Cannon tunables (CONFIG.features.carcannon, live in ?debug). Read at use time. */
export const CC = defineFeatureConfig('carcannon', {
  /** Range limits (m, horizontal from the muzzle); absurd mode reaches absurdMax. */
  minRange: 200,
  maxRange: 15000,
  absurdMax: 40000,
  /** Arc angles (deg): high / flat. Flat falls back to high when it has no solution. */
  highDeg: 55,
  flatDeg: 25,
  /** Absurd: apex height above the muzzle (m). */
  absurdApex: 30000,
  /** Aim rates (deg/s) and the 3-2-1 countdown (s). */
  yawRate: 25,
  pitchRate: 12,
  countdownS: 1.5,
  /** Barrel rest pitch (deg) = the angle the ramp meets the breech at. */
  restPitch: 8,
  /** Trajectory carry: position error → velocity (1/s), max correction (m/s). */
  keepK: 2,
  keepMax: 30,
  /** A measured velocity change this big in one step (beyond gravity) = it hit something (m/s). */
  hitDv: 28,
  /** Impact: damage radius = clamp(√E / radiusK, 6, 40); dp = E / jPerDp (≤ dpMax); Δv impulse = radius × impulseK. */
  radiusK: 400,
  jPerDp: 15000,
  dpMax: 6000,
  impulseK: 0.9,
  impulseMax: 36,
  /** Salvo: shots, gap (s), jitter circle radius (m). */
  salvoShots: 6,
  salvoGap: 0.6,
  salvoJitter: 60,
  /** Muzzle blast radius (fx.explosionEx secondary) and recoil slide (m). */
  muzzleBlast: 18,
  recoil: 2,
  /** Auto-load distance from the breech mouth (m) and the F / LOAD reach (m). */
  loadReach: 4,
  interactReach: 45,
  /** CANNON CAM: chase distance / height, apex slow-mo (scale, real s), ground cam lead (s). */
  camBack: 26,
  camUp: 7,
  apexScale: 0.3,
  apexS: 1.5,
  groundCamS: 2,
  /** Spawned cannons (G04): max alive, max slope (deg). */
  maxSpawned: 3,
  maxSlopeDeg: 8,
});
