import { defineFeatureConfig } from '../../game/features';

/** X01 weapon system tunables: CONFIG.features.weapons (live in ?debug). Read at use time. */
export const WCFG = defineFeatureConfig('weapons', {
  /** Reserve ammo never drains (god mode): magazines and reloads exist only for rhythm. */
  infiniteAmmo: true,
  /** God toggle: bottomless magazines (no reloads at all). */
  bottomless: false,
  /** Weapon wheel time scale while open (off when the agent / recorder drives the game). */
  wheelSlowMo: 0.3,
  /** s to switch weapons (chip animation; a charge is cancelled). */
  switchS: 0.25,
  /** s after launch during which the launcher's own body is excluded from the projectile's rays. */
  selfHitS: 0.25,
  /** Share of a blast that hits your own vehicle. */
  selfBlastShare: 0.3,
  /** Weapon impulse (N·s scale) per 1 m/s of radial Δv (D01 `impulse` = Δv): rocket 9000 → ≈ 13 m/s like a car blast. */
  impulsePerDv: 700,
  /** Aim: raycast range of the aim ray (m); with no hit the aim point is this far ahead. */
  aimRange: 1500,
  aimFallback: 800,
  /** Hybrid aim (car / truck): host forward bent up to this toward the camera ray / the locked target (deg). */
  hybridBendDeg: 8,
  hybridLockDeg: 6,
  /** Hitscan: hit applied when the tracer arrives, at most this late (s). */
  hitscanMaxDelay: 0.6,
  /** Ray budget per fixed step (round-robin over live projectiles beyond it). */
  raycastsPerStep: 96,
  /** Projectile pool per quality. */
  pool: { low: 160, medium: 256, high: 512 },
  /** Rocket smoke ribbons at once per quality (extra rockets puff smoke every puffEvery m). */
  ribbons: { low: 4, medium: 8, high: 8 },
  puffEvery: 25,
  /** Tracer quad cap (one draw call). */
  tracerCap: 256,
  /** Tracer streak length (m) and width (m). */
  tracerLen: 9,
  tracerWidth: 0.16,
  /** "Everything at once": FIRE + ALT held this long fires every slot once, gap between slots, then a cooldown. */
  chordHoldS: 1,
  chordGapS: 0.12,
  chordCooldownS: 3,
  /** Overheated guns stop for this long (barrel glows). */
  overheatLockS: 1.5,
  /** X03: …and stay locked until the barrel cooled to this share of heatMax (the glow fades). */
  overheatResume: 0.4,
  /** X03 spin-up guns (minigun) start firing at this spin (0..1), full rate at 1. */
  spinFireAt: 0.35,
  /** Phone WEAPON chip: long-press opens the wheel (ms). */
  longPressMs: 450,
  /** Zoom alt fire: FOV × this. */
  zoomFov: 0.5,
  /** Sky planes before P03's per-part HP: bullet damage points a part takes before it breaks off. */
  skyPartHp: 90,
  /** Camera shake for blasts within this many radii of the camera. */
  shakeRadii: 6,
  /** Overkill echo: a single shot destroying something ratio× bigger than its blast → slow-mo. */
  overkill: { ratio: 10, scale: 0.25, seconds: 1.2 },
  /** Built-in weapon sounds (a small synth; set false once the audio lane plays weaponFired / weaponHit). */
  sound: true,
  volume: 0.75,
});
