import { defineFeatureConfig } from '../../game/features';

/** T2-N06 · Storyboard: CONFIG.features.storyboard (live in ?debug; read at use time). */
export const SB = defineFeatureConfig('storyboard', {
  /** Clapper count (3-2-1), 0.75 s each. */
  countdown: 3,
  /** Longest wait for the setup teleport (real s) before the take starts anyway. */
  setupTimeout: 9,
  /** A beat's camera starts this long (real s) after its command, so what it spawned / became exists. */
  camDelay: 0.15,
  /** The drum riser starts this many story seconds before the end. */
  riserSeconds: 6,
  /** Logo sting length (real s). */
  stingSeconds: 3.2,
  /** "Make me a trailer": how far back it looks (s) and how many moments it keeps. */
  autoWindow: 180,
  autoMoments: 6,
  /** Default jitter (m) of auto-built beats. */
  autoJitter: 25,
});
