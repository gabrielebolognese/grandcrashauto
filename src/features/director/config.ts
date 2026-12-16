import { defineFeatureConfig } from '../../game/features';

/**
 * F03 director camera tunables: CONFIG.features.director (live in the ?debug panel; read at use time).
 * Every duration is REAL seconds (the director's lenses keep moving while the world crawls in slow motion).
 */
export const DIRECTOR = defineFeatureConfig('director', {
  /** Take-over score (magnitude × proximity × novelty) at the 'normal' frequency; 'low' / 'high' use these. */
  threshold: 1.0,
  thresholdLow: 1.6,
  thresholdHigh: 0.6,
  /** After a take-over ends, wait this long; and never two take-overs closer than minGap. */
  cooldown: 4,
  minGap: 6,
  /** Impact slow-mo (`holdTimeScale('director')`): scale, hold, ease back. */
  slowScale: 0.25,
  slowHold: 1.2,
  slowOut: 0.8,
  /** Shot length clamp. */
  shotMin: 1.2,
  shotMax: 6,
  /** 1 in 4 crowd-side impacts is filmed by a bystander's phone (never on Low). */
  witnessChance: 0.25,
  /** Proximity falls to 0 this far from you (m); a kind taken over again within noveltyWindow s scores half. */
  proximityRange: 1500,
  noveltyWindow: 20,
  /** A predicted impact ≥ antMin s ahead gets an anticipation lens antLead s before it. */
  antMin: 1.5,
  antLead: 3.2,
  /** The pre-shot (anticipation / track) holds on the impact this long before the cut. */
  impactHold: 1.1,
  /** Shot lengths after the impact. */
  orbitLen: 3.2,
  wideLen: 3,
  topLen: 2.4,
  witnessLen: 2,
  /** Into the first shot (0 = a cut, film grammar) and back home at the end; a cancel blends home this fast. */
  blendIn: 0,
  blendOut: 0.8,
  cancelBlend: 0.25,
  /** Car jumps: film flights of at least this many metres; the landing lens goes up this long before touchdown. */
  jumpMinDist: 40,
  landLead: 1.2,
  /** Your car's own hits score strength × impactMag above impactMin (normal frequency: only "high" takes them). */
  impactMin: 0.6,
  impactMag: 0.9,
  /** Big impacts (score ≥ 1.4) hang on the flash this long before the slow-mo (F08 hit-stop, real s; 0 = off). */
  impactFreeze: 0.07,
  /** No take-over within this long of your last shot fired (you are aiming with the camera); firing during a shot
   * (after its first 0.6 s) cuts back to your camera. */
  fireGuard: 0.4,
  /** Lens hits: debris / bodies faster than lensHitSpeed (m/s) within lensHitRadius (m) of a live lens. */
  lensHitRadius: 3,
  lensHitSpeed: 6,
  /**
   * W04 giants (T3's giantFall / giantImpact): proximity reaches giantRange × the giant's height; the intro (timber
   * profile ⇄ looking up the trunk) runs up to giantIntro s, then hands the camera back when the landing is more than
   * giantBack s away (WATCH IT LAND offered meanwhile); the drop-zone lens comes up giantLand s before the predicted
   * landing; the impact holds giantHold s before the crane-up along the fallen trunk. Shot lengths in real s.
   */
  giantRange: 5,
  giantIntro: 9.5,
  giantBack: 9,
  giantLand: 4.5,
  giantHold: 2,
  timberLen: 5.5,
  wormLen: 3.2,
  trunkLen: 4.2,
  /** 2.39:1 letterbox bars + HUD fade while a shot runs (DOM, 0 draw calls). */
  letterbox: true,
  /** The shot's name in the corner (🎬 ORBIT). */
  label: true,
  /** Long-press on the 🎬 chip opens the settings sheet. */
  longPressMs: 450,
});

export type DirectorConfig = typeof DIRECTOR;
