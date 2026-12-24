import { defineFeatureConfig } from '../../game/features';

/** FR-0010 · `wait loaded` (live in ?debug). */
export const LCFG = defineFeatureConfig('loaded', {
  /** Everything must stay loaded this long (game s): most streamers look around every 0.3–0.5 s. */
  settleS: 1,
  /** … and at least this many frames. */
  settleFrames: 8,
  /** Faster than this (m/s) new land never stops coming: each kind only has to be complete once. */
  movingSpeed: 40,
  /** Real s after which feature build jobs and giants no longer hold the scene (the reply names them). */
  patienceS: 60,
  /** Real s after which the wait gives up with an error (`max S` overrides). */
  timeoutS: 180,
  /** One frame counts at most this many s against both (a crawling machine gets its frames). */
  frameCapS: 0.3,
  /** Real ms per frame for the game's build jobs while a scene waits: filming · live. */
  filmMs: 45,
  liveMs: 12,
  /** Ground and road colliders under the player and the targets (m). */
  groundR: 160,
  /** Targets farther than this (m) are not built from here: only their sites are checked. */
  targetReach: 6000,
});
