import { defineFeatureConfig } from '../../game/features';

/** E05 · Landslides & avalanches: every tunable number (CONFIG.features.slides, live in ?debug). Read at use time. */

export type SlideKind = 'snow' | 'rock';
export type QLevel = 'low' | 'medium' | 'high';

export const SC = defineFeatureConfig('slides', {
  /** Explosion radius (m) that can release a slide; a crash (D01 'impact') needs this radius too. */
  minBlast: 8,
  minCrash: 8,
  /** Release thresholds (deg) of the local slope (5×5 samples, `sampleStep` m apart). */
  rockSlope: 28,
  snowSlope: 24,
  sampleStep: 20,
  /** Release width W = clamp(widthK · r, width) m, slab length = lengthK · W, depth (m) grows with W. */
  widthK: 6,
  width: [60, 600] as [number, number],
  lengthK: 1.5,
  depth: [2, 8] as [number, number],
  /** Snow: the crown crack runs sideways at crackSpeed m/s, the slab lets go after crackS s (clamped). */
  crackSpeed: 80,
  crackS: [0.5, 3] as [number, number],
  /** Rock: dust jets for this long before the face lets go (s). */
  rockDelay: 0.45,
  /** Flow: a = g(sinθ − μcosθ) − drag·v². */
  mu: { snow: 0.15, rock: 0.35 },
  drag: 0.0015,
  vmax: { snow: 80, rock: 45 },
  /** Release speed (m/s) and the speed the slab's tail moves while the front gets going. */
  v0: { snow: 7, rock: 5 },
  seedSpeed: { snow: 26, rock: 18 },
  /** Stops below stopSlope deg AND stopSpeed m/s; max run-out (m) and flow time (s). */
  stopSlope: 8,
  stopSpeed: 5,
  maxRun: 4000,
  maxTime: 150,
  /** Front simulation rate (Hz) and how fast a point turns onto the fall line (1/s). */
  stepHz: 12,
  turn: 2.2,
  /** Blocks per slide (snow 2–6 m, rock boulders 1–8 m) before the quality caps. */
  blocks: { snow: [60, 200] as [number, number], rock: [40, 120] as [number, number] },
  blockR: { snow: [1, 3] as [number, number], rock: [0.5, 4] as [number, number] },
  /** Totals over every live slide (quality). */
  capBlocks: { low: 60, medium: 120, high: 200 },
  capPuffs: { low: 90, medium: 180, high: 300 },
  capBodies: { low: 0, medium: 4, high: 8 },
  /** Physical boulders: promoted within this distance (m) of you, removed after physLife s / beyond physDrop m. */
  physReach: 260,
  physDrop: 700,
  physLife: 25,
  /** Front damage / push tick (s), push ball radius (m), velocity gain per tick, the snow air blast ahead (m). */
  damageS: 0.2,
  pushR: 34,
  pushK: 0.45,
  airBlast: 30,
  /** Max slides at once (a face release may use the whole pool), face release blast radius (m), slides, delays (s). */
  maxSlides: 3,
  faceBlast: 60,
  faceCount: [3, 5] as [number, number],
  faceDelay: [1.5, 3] as [number, number],
  faceWidth: 560,
  /** Quakes (D01 'shake' ≥ quakeMinR, heavy.quake) and E01 unrest: chance per steep slope within quakeReach m. */
  quakeChance: 0.15,
  quakeReach: 3000,
  quakeMinR: 120,
  /** Commands / spawns snap to the steepest slope within snapR m. */
  snapR: 300,
  /** Deposit: seconds of the last run that become the lobe, mound count, blocks lie there settleS s after the stop. */
  depositS: 6,
  mounds: 5,
  settleS: 60,
  /** Buried car: seconds of throttle to dig out. */
  digS: 3,
  /** Powder / dust puffs per second per slide at 50 m/s (× quality). */
  powderRate: 70,
  dustRate: 40,
  /** Whiteout (s) inside the powder; flame-out chance per slide for a plane. */
  whiteoutS: 2,
  flameout: 0.3,
  /** Camera shake reach (m) from the front. */
  shakeReach: 2500,
  /** Seconds between trigger evaluations (cluster bombs). */
  triggerGap: 0.25,
});
