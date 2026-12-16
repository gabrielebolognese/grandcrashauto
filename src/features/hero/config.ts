import { defineFeatureConfig } from '../../game/features';

/** H01 · Ki hero tunables: CONFIG.features.hero (live sliders in ?debug; read at use time, never copy out). */
export const HERO = defineFeatureConfig('hero', {
  // ── movement (m/s, m/s²) ──
  walk: 7,
  run: 16,
  jump: 9,
  groundAccel: 70,
  cruise: 45,
  boost: 140,
  dash: 420,
  dashS: 2.5,
  accel: 60,
  /** Braking toward a hover when nothing is held (m/s²). */
  brake: 95,
  /** Turn rate (deg/s) below 200 m/s / above it. */
  turnSlow: 540,
  turnFast: 120,
  /** Space held this long (s) from the ground = take-off; take-off climb speed. */
  takeoffHold: 0.25,
  takeoffSpeed: 30,
  ceiling: 12000,
  /** Flying faster than this hits things and goes THROUGH (D01 impact), keeping keepSpeed of the speed. */
  smashSpeed: 60,
  keepSpeed: 0.7,
  /** Ground contact faster than this = superhero landing (crater, ring push 10 + v / 8 m). */
  landSpeed: 40,
  /** Collision ball radius. */
  radius: 0.45,
  /** Seconds a hit collider stays ignored after a smash (the ball is inside it). */
  throughS: 0.35,
  /** Becoming the hero in the air keeps this fraction of the speed (G03 rule: hover). */
  becomeKeep: 0.3,
  /** Keyboard turn (no pointer lock): rad/s. */
  keyTurn: 2.2,
  /** Mouse look: rad per px. */
  lookK: 0.0024,
  // ── melee ──
  punchReach: 3.5,
  punchConeDeg: 70,
  personLaunch: 25,
  carDv: 22,
  /** Lunge to a target within this (m) on FIRE / `hero punch`. */
  lungeReach: 45,
  lungeSpeed: 70,
  hitStop: 0.06,
  // ── camera ──
  camGround: 5,
  camAir: 8,
  camBoost: 14,
  camFar: 40,
  camShoulder: 2.4,
  fov: 62,
  fovBoost: 84,
  /** Camera position lag (1/s): lower = more lag behind fast flight. */
  camLag: 9,
  // ── spectacle ──
  /** Speed (m/s) from which the hero tears the world up within wakeAgl m of the ground. */
  wakeSpeed: 200,
  wakeAgl: 15,
  boomGlassRange: 300,
  /** Sky lock cones (deg): planes / ships, people / cars. */
  lockBig: 4,
  lockSmall: 2.5,
  /** Wind rush loudness (0 = off). */
  windLevel: 0.55,
  // ── ships (T7 SH02: F takes a helm; Helm.ts) ──
  /** F with a ship in the crosshair within this (m) = the swoop to her helm. */
  helmReach: 2500,
  /** `hero helm nearest` looks this far (m). */
  helmCommandReach: 6000,
  /** Swoop: aim to arrive in about this many s (speed = d / t, ≥ boost), capped at helmMaxSpeed m/s. */
  helmTime: 1.1,
  helmMaxSpeed: 1600,
  /** Swoop timeout (s): then he blinks the rest of the way. */
  helmTimeout: 5,
  /** Leaving a helm: the kick up off her bridge (m/s, on top of her speed). */
  helmLeap: 14,
});

export type HeroConfig = typeof HERO;
