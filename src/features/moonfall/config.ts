import { defineFeatureConfig } from '../../game/features';

/** E09 · Moonfall tunables (CONFIG.features.moonfall, live in ?debug). Read at use time. Distances m, times s (game). */
export const MF = defineFeatureConfig('moonfall', {
  /** Fragment diameters offered (km) and the default. */
  sizes: [1, 3, 8] as number[],
  sizeKm: 3,
  /** Seconds to impact: default, command range. */
  eta: 75,
  etaMin: 20,
  etaMax: 180,
  /** Default target distance (km) in front of the camera (god menu "ahead", command without a target). */
  aheadKm: 18,
  /** Where it starts (≈ the moon's angular size for 3 km) and where the plasma / trail / tides begin. */
  startKm: 380,
  entryKm: 80,
  /** The last `finalS` s at ~`finalSpeed` m/s; `endSpeedK` × finalSpeed at the ground (ease-in). */
  finalS: 10,
  finalSpeed: 3000,
  endSpeedK: 1.6,
  /** Crack phase length (s, ≤ 12 % of the ETA). */
  crackS: 5,
  /** Entry angle range (deg above the horizon). */
  entryAngle: [35, 60] as [number, number],
  /** Proxy distance = proxyK × camera.far (sky-space rendering beyond it, same angular size). */
  proxyK: 0.7,
  /** The moon overlay: angular radius (rad, = the sky shader's moon) and the fixed elevation when the moon is down. */
  moonR: 0.017,
  ownMoonEl: 28,
  /** Fireball radius = fireballK × D; shock ring reach / visual speed. */
  fireballK: 1.3,
  shockReach: 40000,
  shockSpeed: 3000,
  /** Cars flipped / planes torn within flipKm (impulse ∝ 1/d), Δv (m/s) at 1 km, cap. */
  flipKm: 15,
  flipDv: 60,
  flipMax: 34,
  /** W06 crater: radius = D, depth / rim × D; molten disc radius × D, cooling time. */
  craterDepthK: 0.2,
  craterRimK: 0.04,
  lavaK: 0.3,
  lavaCoolS: 180,
  /** Aftermath: impact winter seconds (F04 `meteors.winter`), F10 smoke column. */
  winterS: 180,
  /** Tidal pre-effects in the last `tidalS` s: G09 gravity zone (radius, scale), wind floor (m/s) of the sky preset. */
  tidalS: 30,
  gravityKm: 10,
  gravityScale: 0.7,
  windMs: 26,
  /** Rock rain (F04 drops): count per quality, seconds, radius (km) around the impact, share aimed near you. */
  rain: { high: 40, medium: 24, low: 12 } as Record<string, number>,
  rainS: 60,
  rainKm: 30,
  rainNearShare: 0.45,
  /** Instanced puff budgets per quality (one draw call for all of them). */
  ejecta: { high: 600, medium: 300, low: 150 } as Record<string, number>,
  trail: { high: 400, medium: 200, low: 100 } as Record<string, number>,
  fireball: { high: 320, medium: 200, low: 110 } as Record<string, number>,
  surge: { high: 150, medium: 96, low: 56 } as Record<string, number>,
  burst: { high: 160, medium: 110, low: 70 } as Record<string, number>,
  /** Ejecta: visual gravity (m/s²; the curtain climbs to ~20 km and rains down within ~a minute). */
  ejectaG: 22,
  /** Camera hold after a fatal impact (s), then the "Respawn at the crater rim" prompt (s it stays up). */
  cinematicS: 12,
  promptS: 60,
  /** White-out: rise / hold / fall (real s). */
  whiteout: [0.1, 0.8, 2.0] as [number, number, number],
  /** Ask the F03 director for the anticipation shot this many s before impact. */
  directorAt: 9,
  /** Push the W07 `moonfall` sky (the light swings toward the fragment). */
  sky: true,
  /** The moon keeps its wound at night until a world restore (only when the real moon was used). */
  scar: true,
});
