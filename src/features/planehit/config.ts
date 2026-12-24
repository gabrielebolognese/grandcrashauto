import { defineFeatureConfig } from '../../game/features';

/** FR-0025 hits on your own plane: CONFIG.features.planehit (live in ?debug; read at use time). Seconds are game time. */
export const PH = defineFeatureConfig('planehit', {
  /** Per size: fireball / fire radius (m, on a 14 m fighter), world trail size, seconds it burns, camera shake. */
  small: { r: 0.9, trail: 0.45, burnS: 14, shake: 0.45 },
  medium: { r: 1.6, trail: 0.85, burnS: 60, shake: 0.8 },
  big: { r: 2.7, trail: 1.4, burnS: 600, shake: 1 },
  /** Bigger planes get a bigger hit: (span / 14) ^ pow, clamped. */
  spanPow: 0.5,
  spanK: [0.8, 2.2] as [number, number],
  /** Cockpit view: smoke / flames / sparks licking past the canopy on the side of the hit (0 = none). */
  canopy: 1,
  /** Cockpit view: the pilot looks round at the hit: delay, turn, hold, turn back (s), limits (deg), lean (m). */
  glance: { on: true, delay: 0.3, turn: 0.35, hold: 1.8, back: 0.6, maxYaw: 128, maxDown: 24, leanFwd: 0.32, leanSide: 0.12 },
  /** Borrowed light (candela): the flash next to the canopy, then the flicker. */
  light: { flash: 260, flicker: 16, distance: 45 },
});

export type HitSize = 'small' | 'medium' | 'big';
export type HitPart = 'left' | 'right' | 'engine' | 'tail' | 'nose';
