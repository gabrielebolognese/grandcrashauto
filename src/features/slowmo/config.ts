import { defineFeatureConfig } from '../../game/features';

/**
 * F08 slow-mo tunables: CONFIG.features.slowmo (live-tunable in the ?debug panel; read at use time, never copied).
 * Every duration is REAL seconds unless the name says otherwise.
 */
export const SLOWMO = defineFeatureConfig('slowmo', {
  /** Default bullet-time speed (0.10 = 10 %). */
  scale: 0.1,
  /** Speed range offered by Alt+wheel, the speed sheet and `bullettime on <s>`: 0..maxScale. */
  maxScale: 0.5,
  /** Ramp into bullet time (ease-out) and back to full speed (ease-in). */
  rampIn: 0.25,
  rampOut: 0.6,
  /** Ease when the speed changes while bullet time is already on (wheel, sheet). */
  retarget: 0.18,
  /** Alt+wheel step per notch. */
  wheelStep: 0.02,
  /** Automatic dips for huge moments (owner 'slowmo.auto'): hold `hold` for `s`, release over `out`. */
  auto: {
    hold: 0.25,
    in: 0.08,
    s: 1,
    out: 0.8,
    cooldown: 5,
    /** Max distance (m) from the camera for blasts / plane crashes / finishers. */
    range: 600,
    meteorRange: 2000,
    nukeRange: 2500,
  },
  /** After-images: objects faster than this (m/s) while the effective scale is below `ghostBelow`. */
  ghostSpeed: 30,
  ghostBelow: 0.3,
  /** Travel between two after-images, in body lengths (sampled on GAME time, 0.025–0.2 s apart). */
  ghostSpacing: 1,
  /** Tracked objects (× 3 after-images each = instances). */
  ghostMax: 12,
  /** Minimum REAL seconds between two candidate scans over the physics bodies. */
  ghostScan: 0.12,
  ghostAlpha: [0.5, 0.3, 0.14],
  /** Grade (cool tint + vignette) fades in below this effective scale; strength 0 disables it. */
  gradeBelow: 0.3,
  gradeStrength: 1,
  /** Slow-mo detonation: freeze-frame on the first flash (s real). */
  detonateFreeze: 0.5,
  /** Your own car / plane blowing up while bullet time crawls: the first flash hangs for this long (s real, 0 = off). */
  ownBlastFreeze: 0.35,
  /** Camera (rig): FOV offset while bullet time / a freeze runs (deg, tighter = negative) and the kick when it snaps back. */
  cameraFov: -5,
  cameraFreezeFov: -8,
  cameraExitKick: 6,
  /** Pad d-pad ↑/↓ and the speed sheet step through these speeds (0 = freeze). */
  presets: [0, 0.05, 0.1, 0.25, 0.5],
  /** Pad d-pad ↑/↓ changes the speed while bullet time runs. TODO(U01): off until U01 takes the engines / interact
   * off the d-pad (Input's legacy pad edges), then default true. */
  padDpadSpeed: false,
  /** Long-press on the ⏱ chip opens the speed sheet. */
  longPressMs: 450,
});

export type SlowMoConfig = typeof SLOWMO;
