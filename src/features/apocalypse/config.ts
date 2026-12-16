import { defineFeatureConfig } from '../../game/features';

export type Finale = 'moonfall' | 'skycrack' | 'quiet';
export const FINALES: readonly Finale[] = ['moonfall', 'skycrack', 'quiet'];

/** E08 tunables (CONFIG.features.apocalypse, live in ?debug). Read at use time. */
export const AC = defineFeatureConfig('apocalypse', {
  /** Act start times (game s): omen, tremors, the sky falls, fire, finale, aftermath, end. */
  acts: [0, 8, 22, 45, 65, 90, 130] as number[],
  /** Count / intensity multiplier per level 1..3. */
  levelMul: [0.6, 1, 1.6] as number[],
  /** Spectacle budget (sum of live effect costs) per tier: phone / low, medium, high. */
  budget: { phone: 6, medium: 10, high: 16 },
  /** Effect costs and how long (game s) each counts as live. */
  cost: { meteor: 1, shower: 4, tornado: 3, eruption: 4, nuke: 4, tsunami: 4, moonfall: 6, collapse: 1, quake: 2, gas: 2, plane: 1, skyfall: 3, everything: 6 },
  life: { meteor: 10, shower: 20, tornado: 35, eruption: 30, nuke: 16, tsunami: 25, moonfall: 30, collapse: 10, quake: 12, gas: 12, plane: 12, skyfall: 25, everything: 20 },
  /** A blocked event waits this long (game s) for budget, then is halved (showers) or dropped. */
  maxWait: 4,
  /** Frame-time guard: realDt above this (s) for `guardS` real seconds → the budget drops by 2 (floor 3). */
  guardDt: 0.05,
  guardS: 1,
  /** Omen sky: W07 preset pushed at the start (weight, fade-in s), released at the aftermath / stop (fade s). */
  sky: { preset: 'apocalypse', weight: 1, fadeIn: 8, fadeOut: 6 },
  /** Aftermath: F04's impact winter (s, weight). */
  winter: [60, 0.9] as number[],
  /** The eclipsed sun (angular radius rad: the sky's own disc is ≤ 0.024 under the apocalypse preset). */
  sunR: 0.03,
  /** The omen moon (angular radius rad) and where the moonfall lands (km from the centre). */
  moonR: 0.05,
  moonfallKm: [15, 25] as number[],
  moonfallEta: 25,
  /** Lightning walking across the city in Act 1: strikes, ring (m). */
  lightning: { strikes: 22, radius: 3000, rate: 3 },
  /** Nukes: distance band (m) and the arc in front of the camera (deg). */
  nukeKm: [6, 12] as number[],
  nukeArc: 120,
  /** Tsunami: a sea at least this deep (m) within this many m; source amplitude (m) × level multiplier. */
  sea: { depth: 30, reach: 20000, A0: 40 },
  /** Volcanoes erupted (max) within this many m. */
  volcanoReach: 30000,
  /** Sky planes hit within this many m (max per level 1..3). */
  planeReach: 8000,
  planesMax: [2, 4, 7] as number[],
  /** Slow-mo on the biggest hits (scale, real s). */
  slowmo: [0.3, 1.5] as number[],
  /** Letterbox + act title cards: 'auto' = on from the god menu, off from commands unless `titles on`. */
  titles: 'auto' as 'auto' | 'on' | 'off',
  /** God-menu confirm countdown (real s) with a CANCEL button. */
  countdown: 3,
});
