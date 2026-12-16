import { defineFeatureConfig } from '../../game/features';

/** G11 · Codex tunables (CONFIG.features.codex, live in ?debug). Times are REAL seconds / ms. */
export const CODEX = defineFeatureConfig('codex', {
  /** TRY IT caption (feature name + its main control) on screen after the scene is set up. */
  captionMs: 2500,
  /** The caption waits for the warp (teleport) to land, at most this long. */
  captionMaxWaitS: 6,
  /** SURPRISE TOUR: seconds per scene (real time), title card between scenes (ms). */
  tourSceneS: 20,
  tourCardMs: 1200,
  /** Scenes when `codex tour` gets no count. */
  tourDefault: 5,
  /** The big hit of each tour scene: time scale, hold (real s), ramp back (real s). */
  tourSlowmo: 0.28,
  tourSlowmoS: 1.3,
  tourSlowmoOutS: 0.7,
  /** No slow-mo for a hit in the first seconds of a scene (the scene setting itself up). */
  tourSlowmoAfterS: 1.2,
  /** Keys / taps / pad buttons stop the tour only after this long (the press that started it). */
  tourArmS: 0.6,
});
