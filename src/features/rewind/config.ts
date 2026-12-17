import { defineFeatureConfig } from '../../game/features';

/** T2-N05 · Rewind: CONFIG.features.rewind (live in ?debug; read at use time). */
export const REWIND = defineFeatureConfig('rewind', {
  /** Samples per game second (bodies, player, fx clock). */
  hz: 30,
  /** Longest buffer (game s): the ring is allocated once at this length (desktop) / phoneSeconds (phones). */
  maxSeconds: 20,
  phoneSeconds: 10,
  /** Default buffer length (5 / 10 / 20; `rewind length N`, the god menu). */
  length: 20,
  /** Awake dynamic bodies recorded per sample (desktop / phones). */
  bodies: 150,
  phoneBodies: 80,
  /** Rewind speed: 1× for `rampDelay` real s, then up to `maxSpeed` over `rampS`. */
  maxSpeed: 4,
  rampDelay: 0.35,
  rampS: 1.15,
  /** Fine scrub: one mouse-wheel notch (s). */
  wheelStep: 0.1,
  /** Fine scrub with the pad right stick / phone slide: s of rewind per real s at full deflection. */
  stickSpeed: 2,
  /** Phone: finger slide (px) for full scrub speed. */
  slidePx: 90,
  /** After release: sim speed ramps from `resumeFrom` to 1 over `resumeS` real s. */
  resumeFrom: 0.25,
  resumeS: 0.25,
  /** Undo of destruction crossed while rewinding: radius margin (m) and restores per frame. */
  undoMargin: 3,
  undoPerFrame: 2,
  /** A focus jump bigger than this between two samples (m) = a teleport: the rewind stops there. */
  cutJump: 150,
  /** Echo: the undone future plays as gold ghosts for this long (game s). */
  echoS: 3,
  echoGhosts: 12,
  /** Fewer seconds than this stored = nothing to rewind. */
  minStored: 0.2,
});

export type RewindConfig = typeof REWIND;
