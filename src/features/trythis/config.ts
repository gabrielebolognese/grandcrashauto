import { defineFeatureConfig } from '../../game/features';

/**
 * G13 Try this! tunables: CONFIG.features.trythis (live in the ?debug panel; read at use time, never copied).
 * Durations are REAL seconds unless the name says otherwise.
 */
export const TRY = defineFeatureConfig('trythis', {
  /** One step of the 3-2-1 countdown. */
  countdownStep: 0.6,
  /** The world's speed during the countdown (things settle in slow motion: spawned cars land, traffic flows). */
  settleScale: 0.2,
  /** Time scale ramp back to full speed after GO. */
  goRampS: 0.35,
  /** Hidden escalation: the preset fires its own climax after this many seconds without player input (a preset may
   * override it, e.g. the jumbo waits for its own impact first). */
  escalateAfter: 12,
  /** ... and in any case this long after GO when nothing big happened yet (every preset ends in destruction). */
  forceAfter: 30,
  /** The preset is over (its timers stop) this long after GO; its settings stay until a reset or the next preset. */
  liveS: 90,
  /** The clock of a preset is locked for this long, then it runs on from there (G10 lock). */
  lockS: 60,
  /** Weather blend into the preset's weather (s; env's own locked blend is 8 s, too slow under a 2 s warp). */
  weatherSnapS: 0.6,
  /** Remix never repeats one of the last N fusions (Again replays the exact one). */
  surpriseHistory: 5,
  /** Remix adds one F06 chaos event this long after GO (game s). */
  remixChaosAfter: 6,
  /** A clean slate before every preset: what the previous scene left behind is cleared under the cover. */
  cleanSlate: true,
  /** The director films the preset (F03): 'on' / 'auto' (+ a second angle) / 'keep' (leave it as it is). */
  director: 'on' as 'on' | 'auto' | 'keep',
  /** Director frequency during a preset (more takes). */
  directorFreq: 'high' as 'low' | 'normal' | 'high',
  /** Show presets whose features are missing as greyed "coming soon" cards (always in ?debug). */
  showMissing: false,
});
