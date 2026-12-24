import { defineFeatureConfig } from '../../game/features';

/** V03 · Trucks: live-tunable numbers (CONFIG.features.trucks, ?debug panel). Read at use time. */
export const TRUCKS = defineFeatureConfig('trucks', {
  /** Trailer brakes follow the tractor's pedal at this fraction (realistic jackknife risk). */
  trailerBrake: 0.7,
  /** Trailer linear damping while hitched (a free fleet car uses 0.04; lower = the rig reaches its top speed). */
  hitchedDamping: 0.012,
  /** Jackknife event above this hitch angle (deg), re-armed below jackRearm. */
  jackDeg: 60,
  jackRearm: 40,
  /** Auto-unhitch: angle (deg) above this, faster than unhitchSpeed (m/s), for unhitchTime (s). */
  unhitchDeg: 110,
  unhitchSpeed: 10,
  unhitchTime: 0.3,
  /** D01 damage points landing within hitchRadius m of the kingpin that tear the trailer off. */
  hitchDp: 80,
  hitchRadius: 3,
  /** G re-hitches a loose trailer whose kingpin is within this distance (m) and relative speed (m/s). */
  rehitchDist: 2,
  rehitchSpeed: 2,
  /** HITCH button shows for a loose trailer within this distance (m) of the fifth wheel. */
  hitchShowDist: 6,
  /** Below this speed (m/s) an unhitch lowers the landing legs (a parked trailer); faster = the nose drops and drags. */
  legsSpeed: 3,
  /** Tanker: second-stage fireball delay (s), radius (m), impulse (Δv m/s). */
  tankerDelay: 0.4,
  tankerRadius: 45,
  tankerImpulse: 30,
  /** Fire river: burning patches, spacing (m), burn time (s), D01 fire dp/s and reach, patch interval (s). */
  riverPatches: 6,
  riverSpacing: 8,
  riverTime: 40,
  riverDps: 6,
  riverReach: 6,
  riverStagger: 0.3,
  /** Sparks / scrape while a dropped trailer nose drags (m/s). */
  dragSparkSpeed: 3,
  /** Trailer sway assist: damping rate (1/s) of the trailer's yaw relative to the tractor below 30°, off under hard braking. */
  swayAssist: 1.2,
  /**
   * V05-b container / flatbed / log trailer buckle: one D01 hit of buckleDp (× scale^1.5; a hit at an end counts half) or a jolt of
   * buckleJolt m/s in one step faster than buckleSpeed m/s breaks its back. The fold's revolute joint holds buckleHold s
   * (limits ± buckleMaxFold rad), kicked at buckleKick m/s; the rear half rolls on balls (friction buckleRoll) with a
   * lateral grip rate (1/s); slow-mo for the player's rig.
   */
  buckleDp: 85,
  buckleJolt: 4.5,
  buckleSpeed: 15,
  buckleHold: 1,
  buckleMaxFold: 0.8,
  buckleKick: 7,
  buckleRoll: 0.08,
  buckleGrip: 6,
  buckleSlowMo: 0.35,
  buckleSlowTime: 0.9,
  /**
   * FR-0023 runaway truck: push of the stuck throttle (m/s²), share of shoved cars that go OVER instead of aside, bodies
   * heavier than runawayHeavy kg stop it, s between the final hit and the burst, let go beyond runawayFar m.
   */
  runawayAccel: 9,
  runawayOver: 0.55,
  runawayHeavy: 15000,
  /** Hit points tractor and trailer hold while it runs (topped up each step; one stronger blast still sets it off). */
  runawayHp: 600,
  runawayFuse: 0.14,
  runawayFar: 900,
});
