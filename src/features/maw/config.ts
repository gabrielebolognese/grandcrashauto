import { defineFeatureConfig } from '../../game/features';

export type MawSize = 'whirl' | 'maw' | 'abyss';
export const MAW_SIZES: readonly MawSize[] = ['whirl', 'maw', 'abyss'];
export const MAW_LABEL: Record<MawSize, string> = { whirl: 'Whirl (600 m)', maw: 'Maw (1.2 km)', abyss: 'Abyss (2 km)' };

/** T4-N02 · CONFIG.features.maw (live in ?debug; read at use time). */
export const MC = defineFeatureConfig('maw', {
  // ── shape: rim radius R (m), throat r0 = throatK·R, depth D = depthK·R, h(r) = -D·(1 - ((r - r0)/(R - r0))^exponent) ──
  radius: { whirl: 300, maw: 600, abyss: 1000 },
  throatK: 0.06,
  depthK: 0.3,
  exponent: 0.45,
  lip: 2.2, // m: the white crest standing on the rim
  // ── life (s) ──
  spinUp: 8,
  spinDown: 15,
  // ── the sea around it (O01 dip: uniforms only) ──
  dipRadiusK: 1.15,
  dipDepthK: 0.25,
  dipMax: 60,
  // ── flow (Γ = gammaK·R; vt(r) = min(Γ / 2πr, vtMax); inflow 3 → 8 m/s toward the throat) ──
  gammaK: 40,
  vtMax: 45,
  inflow: [3, 8] as [number, number],
  wallPull: 2.5, // m/s² down the wall for loose things inside the rim
  kFloat: 0.8,
  kCar: 0.35,
  kAir: 0.06,
  shipMassCap: 5e6,
  heel: 0.3, // rad the ships lean toward the throat
  capRadiusK: 1.3,
  scanHz: 4,
  maxBodies: { high: 64, medium: 40, low: 24 },
  maxShips: 8,
  shipReach: 3000, // m from you: farther ships stay on their rails
  throatReach: 10, // m outside r0: swallowed
  sinkBelowWall: 1.2, // m: the reported water surface sits this far under the wall (cars drive ON it, hulls float in it)
  wallGrip: 0.95, // tyre grip on the funnel (a thin film of racing water)
  // ── blowhole ──
  blowhole: { min: 2000, max: 6000, queue: 24, delay: [2, 5] as [number, number], up: [60, 90] as [number, number], every: 20, playerUp: 77 },
  // ── ESCAPE (phone context button / `maw escape`) ──
  escape: { speed: 25, cooldown: 8 },
  // ── drain (lakes: 0.6 m/s to the bed, refill ring 12 s; seas: a 4 km 30 m dip) ──
  drain: { rate: 0.6, max: 60, refillS: 12, seaRadius: 4000, seaDepth: 30, lakeDipK: 3 },
  // ── waterspout (F07) + lightning from the mist (E03) ──
  spout: { seconds: 40, boltEvery: 3 },
  biteRadius: 60, // a blast this big (m) in the throat = it bites back
  // ── quality ──
  segs: { high: [96, 40], medium: [64, 28], low: [48, 20] } as Record<string, [number, number]>,
  colliderSegs: [48, 20] as [number, number],
  mist: { high: 64, medium: 40, low: 24 },
  bedProps: { high: 24, medium: 16, low: 8 },
});
