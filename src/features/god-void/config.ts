import { defineFeatureConfig } from '../../game/features';

/** T2-N16 · The Void: CONFIG.features.void (live in ?debug; read at use time). Metres, seconds, m/s. */
export const VC = defineFeatureConfig('void', {
  /** Brush widths (m) cycled by the wheel / D-pad; default index. A tap = a round hole of this diameter. */
  widths: [10, 20, 40, 80, 160],
  width: 40,
  /** Voids / primitives at once (desktop, phones). The oldest void heals itself when one more opens. */
  maxVoids: 16,
  maxVoidsPhone: 6,
  maxPrims: 256,
  maxPrimsPhone: 32,
  primsPerVoid: 64,
  /** The rub adds a capsule every rubStep m of crosshair travel; aim ray reach. */
  rubStep: 4,
  aimRange: 1500,
  /** The rim dissolves outward at openSpeed m/s; heal closes a void in healSeconds. */
  openSpeed: 25,
  healSeconds: 3,
  /** Shaft depth below the lowest rim point (m); wall sample step (m); walls rebuild at most every rebuildS. */
  depth: 600,
  wallStep: 2,
  rebuildS: 0.2,
  /** Body scan rate (Hz), bodies swallowed per scan, people / traffic knocked in per second. */
  scanHz: 10,
  perScan: 64,
  bodiesMax: 96,
  /** A body's centre must be this far inside the shape (m) and lower than ground + lift to fall in. */
  inside: 0.4,
  lift: 14,
  /** Below this depth (m under the rim) a body loses its damping (free fall, a trail). */
  freeFall: 80,
  /** Sky return: on by default; the mouth sits mouthUp m above the rim, mouthOut m beyond the void's edge. */
  skyReturn: true,
  mouthUp: 1000,
  mouthOut: 160,
  mouthSpread: 300,
  /** Heal: a body this close under the closing ground pops up at popSpeed. */
  popDepth: 2,
  popSpeed: 3,
  /** Hungry: finger growth (m/s), fingers per void, new capsules per second, stops at maxSpan m across. */
  hungrySpeed: 2,
  fingers: 4,
  hungryPrimsPerS: 4,
  maxSpan: 400,
  /** A player car this close to a hungry rim gets the red edge pulse. */
  warnDist: 15,
  /** Buildings: footprint share inside → topple toward the shaft; less → cracks at the rim. Per second. */
  toppleShare: 0.35,
  staticsPerS: 3,
  /** Director: this many swallowed within crowdWindow s = a bigMoment. */
  crowdCount: 5,
  crowdWindow: 3,
  /** The player: rim cam seconds before the chase cam takes over. */
  rimCamS: 1.5,
  /** Trails behind falling bodies (desktop only). */
  trails: true,
  /** N16-b · W06 slabs cut into the lip as the rim opens (ground slumps): on, per-session cap, min gap (s), chance per
   * finished capsule, radius (m), depth (m). Terrain modifiers are a shared pool of 96: keep the cap low. */
  slabs: true,
  slabMax: 24,
  slabEvery: 0.8,
  slabChance: 0.45,
  slabR: 9,
  slabDepth: 3.5,
  /** N16-b · terrain scatter inside a void is hidden (back when it heals); chunks checked per frame. */
  scatterHide: true,
  scatterChunksPerFrame: 2,
});
