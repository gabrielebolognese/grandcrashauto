import { defineFeatureConfig } from '../../game/features';

/** G05 · Crowd brush tunables: CONFIG.features.crowdbrush (live in ?debug; read at use time). */
export const CB = defineFeatureConfig('crowdbrush', {
  /** Painted people alive at once (desktop / phone): the oldest strokes fade out (dithered) beyond it. */
  capDesktop: 2000,
  capPhone: 600,
  /** People per stroke: the count slider's range and its default. */
  strokeMin: 10,
  strokeMax: 500,
  strokeDefault: 150,
  /** Undo / redo depth (strokes). */
  undoDepth: 20,
  /**
   * LOD by camera distance to a chunk's edge (m), per quality: the full mesh (1780 tris) only this close and for at most
   * midCap people (nearest chunks first), the box mesh (288 tris) to farDist, sticks (84 tris) beyond; nothing past
   * cull. Phones: distances × 0.7, mid × 0.5.
   */
  midDist: { low: 0, medium: 12, high: 22 },
  midCap: { low: 0, medium: 64, high: 160 },
  farDist: { low: 60, medium: 110, high: 160 },
  cullDist: 2200,
  /** Blob shadows under people within this distance (m). */
  shadowDist: 70,
  /** Shapes. line: spacing (m) · block: people per m² · circle: spacing along the ring · spray: brush radius (m) + people/s · text: cell (m). */
  line: { spacing: 1.1, min: 0.8, max: 1.6 },
  block: { density: 0.8, min: 0.4, max: 1.2 },
  circle: { spacing: 0.85 },
  spray: { radius: 6, min: 2, max: 20, rate: 40 },
  text: { cell: 2.5, min: 1.2, max: 4, letters: 12, per: 1.25 },
  /** March: column speed (m/s) and the ping-pong path = the stroke's length + extra (m). */
  march: { speed: 1.3, extra: 20 },
  /** Panic: run speed range (m/s), ellipse minor/major ratio, smallest loop radius (m). */
  panic: { min: 3.2, max: 4.6, ratio: 0.62, minR: 2.4 },
  /** Dominoes: chain speed ramps vStart → vMax (m/s along the row) over `ramp` people; push = topple speed (m/s). */
  domino: { vStart: 5, vMax: 24, ramp: 16, push: 2.4, slowmo: true, slowScale: 0.4, slowS: 2.2, spacing: 0.75 },
  /** Hits: car knock speed (km/h), scan rate of other moving bodies (Hz), their min speed (m/s); anticipation: heads turn
   * `look` s before impact, the front rows run at `run` s (chance runChance), corridor half-width margin (m). */
  hit: { kmh: 6, scanHz: 20, minSpeed: 6, look: 3, run: 1.15, runChance: 0.7, corridor: 7 },
  /** Blasts: flee reach = radius × flee; ragdoll launches per frame (the rest queue). */
  blast: { flee: 2.4, perFrame: 8 },
  /** Ragdolls only within this camera distance (m) and while C03 has room; else a canned fall + lie (zero CPU). */
  ragdollDist: 170,
  /** Seconds a knocked painted person lies before getting up (C03 bodies and canned falls). */
  lie: 14,
  /** New people dither in (0.6 s each), popping along the stroke `pop` s apart (capped at popMax s). */
  pop: 0.004,
  popMax: 1.4,
});
