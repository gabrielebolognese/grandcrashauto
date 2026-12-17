import { defineFeatureConfig } from '../../game/features';

/** X08 weird weapons tunables (CONFIG.features.weirdweapons, live in ?debug). Read at use time. */
export const WW = defineFeatureConfig('weirdweapons', {
  // ── body launcher core ──
  /** Ragdoll cannon speed range (m/s) over the ALT charge (tap = the middle, 60). */
  ragMin: 30,
  ragMax: 90,
  ragTap: 60,
  /** Cartwheel spin of a fired person (rad/s). */
  ragSpin: 6,
  /** Fired people kept alive at once (oldest released back to C03 first); low quality: half. */
  ragLive: 24,
  /** Car launcher muzzle speed (m/s) and tumble (rad/s). */
  carSpeed: 70,
  carTumble: 3,
  carLive: 12,
  /** Car launcher: auto-fire rate after `carAutoAfter` s of holding FIRE (the def's rate = 1 Hz before that). */
  carAutoRate: 5,
  carAutoAfter: 1,
  /** Cow catapult: speed (m/s) and launch elevation above the aim line (deg). */
  cowSpeed: 45,
  cowLoftDeg: 35,
  cowLive: 16,
  /** Gap between the muzzle and the launched thing (m), + its half length. */
  spawnGap: 2,
  /** Launched cars: seconds of CCD + impact tracking ("thrown"); a speed drop above impactDv = an impact. */
  thrownS: 4,
  impactDv: 9,
  /** D01 impact damage = ½ m Δv² / impactJPerDp, ≤ impactDpMax. */
  impactJPerDp: 3500,
  impactDpMax: 6000,
  /** Cinematic touch: a big hit (≥ slowmoDp) within slowmoDist of the camera slows time to slowmoScale for slowmoS real
   *  seconds (at most once every slowmoGap s; never for the agent / the film recorder). */
  slowmoDp: 1500,
  slowmoDist: 90,
  slowmoScale: 0.3,
  slowmoS: 0.55,
  slowmoGap: 5,

  // ── bubble gun ──
  bubbleSpeed: 15,
  bubbleLife: 6,
  bubbleRadius: 0.9,
  bubbleCap: 24,
  /** Wrapped bodies at once. */
  wrapCap: 8,
  /** Seconds a wrapped thing floats before the bubble pops. */
  floatS: 8,
  /** Gravity scale and linear damping while wrapped (rise = −g·scale / damping: −0.45 / 1.5 ≈ 2.9 m/s; the spec's
   *  −0.25 only reaches 1.6 m/s with Rapier's damping, short of its "≈ 3 m/s, ≥ 15 m in 8 s"). */
  floatGravity: -0.45,
  floatDamping: 1.5,
  /** Bob: ± m at Hz. */
  bobAmp: 0.5,
  bobHz: 0.5,
  /** Bubble radius around a wrapped body = this × its bounding radius. */
  wrapPad: 1.3,
  /** Impulse (N·s per tonne) on the wrapped body that pops the bubble (a hit / blast). */
  popDv: 6,
  /** People: the pelvis is pinned this fast up the float path (C03 pin rate). */
  personRise: 3,

  // ── size ray ──
  rayRange: 150,
  /** X08-c: when the ray meets nothing within rayRange it still finds sky planes out to this (m). */
  planeRange: 3000,
  /** Seconds of beam per zap. */
  zapS: 0.6,
  grow: 2,
  shrink: 0.5,
  minScale: 0.1,
  maxScale: 12,
  /** Mass clamp (kg) of a resized body. */
  massMin: 50,
  massMax: 400000,
  /** Giant animals (scale ≥ this) crush what they land / walk on. */
  giantAt: 2.5,
  /** Giant crush: D01 dp per tonne of animal per m/s of fall / tumble speed. */
  crushK: 0.9,
});
