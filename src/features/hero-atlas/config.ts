import { defineFeatureConfig } from '../../game/features';

/** T8-N01 · Atlas form tunables: CONFIG.features.heroAtlas (live in ?debug; read at use time). */
export const ATLAS = defineFeatureConfig('heroAtlas', {
  /** Body scale at full size (1.8 m × 45 ≈ 80 m) and the 1.5 % overshoot of the growth. */
  scale: 45,
  overshoot: 0.015,
  /** Transformation: total s (real time), growth window [s0, s1], the light column at colT. Shrink s. */
  growS: 4.2,
  grow0: 1.2,
  colT: 0.8,
  shrinkS: 1.4,
  /** Game time scale during the growth. */
  growTimeScale: 0.5,
  // ── giant controller (m/s, m/s²) ──
  walk: 9,
  run: 25,
  accel: 14,
  /** Jump: up speed (m/s) and the heavy gravity (× world 9.81 × 0.35 …): a 40 m hop. */
  jump: 21,
  gravity: 5.5,
  fly: 120,
  flyAccel: 40,
  /** Step cadence (s) walking / running. */
  stepWalk: 1.6,
  stepRun: 1.0,
  // ── footsteps ──
  stepHp: 900,
  stepR: 9,
  stepCrater: 12,
  stepReach: 90,
  /** Cars inside the step ring fly 2–6 m up (traffic.blast strength / radial impulse Δv m/s). */
  stepCarLift: 0.55,
  stepCarDv: 7,
  // ── punch ──
  punchReach: 70,
  punchHp: 6000,
  punchR: 14,
  punchKaiju: 900,
  punchKaijuShove: 12,
  /** Nothing in reach: a ki shockwave cone this long (m). */
  punchCone: 200,
  // ── stomp (Q) / landing ──
  stompHp: 2500,
  stompR: 30,
  stompReach: 420,
  // ── grab ──
  grabReach: 60,
  throwK: 1.4,
  throwMin: 60,
  throwMax: 260,
  // ── wrestling ──
  wrestleRange: 200,
  gripGap: 8,
  tugPerTap: 7,
  /** Kaiju push-back (tug units / s): random walk between these. */
  tugBack: [6, 16] as [number, number],
  suplexS: 2.4,
  suplexHp: 1500,
  suplexR: 60,
  suplexStagger: 6,
  thrownBy: 300,
  // ── gale breath ──
  galeMax: 6,
  galeCost: 8,
  galeReach: 600,
  galeHalfDeg: 12.5,
  galeCarR: 150,
  galeCarImpulse: 1200,
  galeGlassR: 120,
  galePeople: [8, 14] as [number, number],
  // ── ki (percent / s) ──
  drain: 1.5,
  drainRun: 3,
  /** Beam firing costs this × the drain. */
  beamCost: 2,
  // ── camera ──
  camDist: 220,
  camUp: 90,
  camFov: 55,
  wormDist: 30,
  /** Blink distance (m). */
  blink: 300,
});

export type AtlasConfig = typeof ATLAS;
