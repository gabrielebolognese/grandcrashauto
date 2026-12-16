import { defineFeatureConfig } from '../../game/features';

/** T2-N02 · Live feeds: every tunable number (CONFIG.features.livefeeds, live in ?debug). Read at use time. */
export const FEEDS = defineFeatureConfig('livefeeds', {
  /** score = size × 1 / (1 + d / falloff) × offscreen; an inset needs ≥ threshold, a BREAKING takeover ≥ breaking. */
  threshold: 1.2,
  falloff: 800,
  breaking: 4,
  /** Farthest moment that can pop up (m). */
  maxDist: 3000,
  /** Real seconds between two insets (a bigger moment may replace a live one any time). */
  cooldown: 12,
  /** Delay before the on-screen check (s): the director may take it first (then no inset). */
  settle: 0.15,
  /** Inset life (s): min / max, the hold after the subject died, slide in / out. */
  lifeMin: 6,
  lifeMax: 10,
  holdAfter: 2,
  slide: 0.35,
  /** Inset width (fraction of the screen width): desktop default + range, phones. */
  size: 0.3,
  sizeMin: 0.2,
  sizeMax: 0.4,
  sizePhone: 0.34,
  /** Phones: the inset never reaches below this fraction of the screen height (drive stick / flight controls). */
  phoneMaxBottom: 0.52,
  /** Render scale of the inset (× device pixel ratio). */
  dprScale: 0.75,
  /** Refresh: render the feed every N frames on high / medium / low (0 = feeds off on low) / phones. */
  everyHigh: 1,
  everyMedium: 2,
  everyLow: 0,
  everyPhone: 4,
  /** Operator: telephoto distance range (m), ground shot distance (m), sky chase distance (m), lens range (°). */
  teleMin: 400,
  teleMax: 1200,
  groundDist: 120,
  chaseDist: 80,
  fovMin: 18,
  fovMax: 40,
  /** Smoothing (s) and handheld shake (°). */
  smooth: 0.4,
  shake: 0.35,
  /** Take: seconds on the feed before cutting back; beyond this distance (m) a GO THERE button is offered. */
  takeSeconds: 6,
  goThere: 1500,
  /** Hold the take / swap key this long (s) = swap. */
  holdSwap: 0.5,
  /** BREAKING takeover: grow, hold, shrink (s). */
  breakIn: 0.28,
  breakHold: 1.5,
  breakOut: 0.4,
  /** Multicam wall: subject view distance × this, auto-exit under this fps for this long (s). */
  wallFar: 0.6,
  wallMinFps: 24,
  wallFpsSeconds: 3,
  /** Signal weak beyond this distance (m) from the player (streamed terrain ends). */
  weakDist: 1800,
});
