import { defineFeatureConfig } from '../../game/features';

/** H08 · Blink & speed moves: CONFIG.features.heroBlink (live in ?debug; read at use time, never copy out). */
export const HB = defineFeatureConfig('heroBlink', {
  // ── blink ──
  /** Range (m) × the form's speed scale, capped at rangeMax; nothing in the crosshair = missDist along the look. */
  range: 600,
  rangeMax: 3000,
  missDist: 300,
  /** Pulled back along the ray from the hit point (m). */
  pullBack: 2,
  /** Camera FOV punch (deg). */
  punch: 8,
  /** Blinks per second at most. */
  maxPerSec: 6,
  /** Afterimages along a blink path, their life (s, real time) and the slice smear (m). */
  ghosts: 4,
  ghostLife: 0.6,
  ghostSmear: 1.4,
  // ── dodge ──
  dodgeDist: 8,
  /** Double-tap window (s) on the stick / A-D. */
  dodgeWindow: 0.3,
  /** Rival attacks aim at the ghost this long (s). */
  decoyS: 0.3,
  // ── super-speed dash ──
  /** Top speed (m/s) × the form's speed scale (H04 violet 3.5 → ~1260) and the seconds to reach it. */
  dashSpeed: 360,
  dashAccelS: 1.2,
  /** Steering at speed (deg/s). */
  dashTurn: 60,
  /** Only within this height above the floor (m); the height he hugs (m), nudged by the look pitch. */
  dashAglMax: 15,
  dashAgl: 3.5,
  /** BOOST held this long (s) to start: on foot (a sprint that bursts) / in the air. */
  holdGround: 0.45,
  holdAir: 0.12,
  /** Looking up harder than this (rad) leaves the dash (a climb out). */
  exitPitch: 0.7,
  // ── wake ──
  /** Ball radius (m), spacing (m) along the path, delay (s) behind him, max shape queries per step. */
  wakeR: 6,
  wakeEvery: 6,
  wakeDelay: 0.08,
  wakeMaxQ: 5,
  /** Cars / trucks: Δv up + outward (m/s) and the roll (rad/s); × (speed / 340)^0.6. */
  wakeUp: 7,
  wakeOut: 4,
  wakeRoll: 3,
  /** People thrown sideways (m/s). */
  peopleSide: 15,
  /** Facade side rays (m) every glassEvery m; a D01 shake every shakeEvery m. */
  glassR: 15,
  glassEvery: 10,
  shakeEvery: 30,
  /** Dust wall puffs every dustEvery m (spray sheets on water). */
  dustEvery: 5,
  /** Supersonic glass rain: floors (4 m) cascading up the facade, s per floor. */
  rainFloors: 8,
  rainStep: 0.05,
  /** Small boats within this (m) of the path capsize. */
  boatR: 30,
  // ── blink barrage ──
  /** V on a target within this (m) starts a barrage; stops, window (s, real), time scale, damage multiplier. */
  barrageReach: 60,
  barrageCone: 4,
  stops: 5,
  window: 2,
  timeScale: 0.05,
  damageK: 1.5,
  /** No input for this long (s, real) resolves early. */
  idle: 0.9,
  /** Δv (m/s) per stored hit on a body (summed over the stops), D01 points per hit on a vehicle (× form damage). */
  hitDv: 11,
  vehicleDp: 40,
  /** Commands: seconds between scripted stops (real). */
  autoGap: 0.28,
});
