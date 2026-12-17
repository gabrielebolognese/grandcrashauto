import { defineFeatureConfig } from '../../game/features';

export type BreakSize = 'chip' | 'crack' | 'shatter';
export const BREAK_SIZES: readonly BreakSize[] = ['chip', 'crack', 'shatter'];
export type PanePlan = 'flat' | 'edge' | 'plant';

/** T4-N06 · CONFIG.features.skybreak (live in ?debug; read at use time). */
export const SB = defineFeatureConfig('skybreak', {
  /** Shell radius (m) around the break's ground centre: the zenith of the dome is S above it. */
  shellR: 4000,
  /** Angular size of one Voronoi cell (rad): 0.06 × 4 km ≈ 240 m panes (80–400 m with the jitter). */
  cellRad: 0.06,
  jitter: 0.82,
  /** Cap of the web (deg) per size. */
  capDeg: { chip: 9, crack: 25, shatter: 45 },
  /** Panes that fall per size (phones: ≤ maxPanesPhone live). */
  panes: { chip: 1, crack: 12, shatter: 40 },
  /** Seconds between two detaches [min, max] per size. */
  interval: { chip: [0.6, 0.6], crack: [1.5, 4], shatter: [0.35, 1.1] } as Record<string, [number, number]>,
  /** First detach after the impact (s). */
  firstDelay: 2.2,
  /** The crack front (m/s along the shell). */
  crackSpeed: 300,
  thickness: 4,
  maxPanes: 40,
  maxPanesPhone: 24,
  maxPlanted: 12,
  // ── fall (analytic: v = vt·tanh(g t / vt)) ──
  loosenS: 1.3,
  loosenDrop: 30,
  gravity: 50,
  terminal: 450,
  /** Max tumble around the vertical (rad/s). */
  spin: 0.3,
  /** Horizontal drift outward from the break centre (m/s) + wind share. */
  drift: 6,
  windK: 0.6,
  /** Landing classes by the pane's tilt from horizontal (deg). */
  flatMax: 35,
  edgeMin: 55,
  /** Buildings taller than this can be sliced (m). */
  sliceMinH: 28,
  /** Buried share of an upright pane [min, max]. */
  bury: [0.2, 0.5] as [number, number],
  // ── landing ──
  shatterImpulse: 70,
  shatterDamage: 900,
  /** Slow-mo dip when a pane lands this close to the player (m). */
  slowMoReach: 450,
  // ── shard river ──
  riverShards: 3200,
  riverShardsPhone: 1500,
  rivers: 3,
  riverLife: 20,
  riverReach: [80, 200] as [number, number],
  /** Tyre grip on the river (× normal). */
  riverGrip: 0.8,
  // ── the hole / outside ──
  /** Hole stays this long after the last pane detached (s) unless "Keep the hole". */
  holeKeepS: 50,
  holeCloseS: 8,
  /** Max violet cast weight (× hole fraction). */
  skyWeight: 0.35,
  /** Soft ceiling push (m/s²). */
  ceilingPush: 14,
  climbAgl: 800,
  healS: 6,
  /** Chaos: distance band (m). */
  chaosRange: [1000, 3000] as [number, number],
});
