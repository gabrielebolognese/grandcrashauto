import { defineFeatureConfig } from '../../game/features';

/** T2-N01 · Wrath brush: every tunable number (CONFIG.features.wrath, live in ?debug). Read at use time. */
export const WRATH = defineFeatureConfig('wrath', {
  /** Stroke sampling while drawing (m), Douglas–Peucker tolerance (m). */
  sample: 4,
  simplify: 1.5,
  /** Max total stroke length per unleash (m): PC / phones. */
  maxLen: 4000,
  maxLenPhone: 2000,
  /** Max strokes queued (a word counts as one). */
  maxStrokes: 16,
  /** Seconds between the strokes of one unleash (0 = all at once: `sync`). */
  stagger: 0.4,
  /** Front speed m/s (default / range). */
  speed: 60,
  speedMin: 10,
  speedMax: 400,
  /** Word letter height (m) default / range. */
  wordHeight: 140,
  wordMin: 40,
  wordMax: 400,
  /** Rift: trench segment length (m) PC / phones, terrain modifiers per unleash, depth range (m), rim (m). */
  riftSeg: 24,
  riftSegPhone: 36,
  maxMods: 40,
  riftDepthMin: 8,
  riftDepthMax: 40,
  riftRim: 2,
  /** Firewall: ignite spacing (m), ground fire patches (fx.fuelFire) spacing (m) + their burn time (s). */
  fireStep: 12,
  firePatchStep: 30,
  fireBurnS: 18,
  /** Lightning fence: bolt spacing range (m), bolts per second cap. */
  boltMin: 25,
  boltMax: 40,
  boltRate: 2,
  /** Meteor stitch: spacing (m, × width), flight lead (s), caps in flight PC / phones. */
  meteorStep: 30,
  meteorLead: 4,
  meteorCap: 12,
  meteorCapPhone: 6,
  /** Tornado path: caps PC / phones, how far the tornado may lag the front (m). */
  tornadoCap: 4,
  tornadoCapPhone: 2,
  tornadoLag: 70,
  /** Force wall: spacing (m), impulse per m of width. */
  forceStep: 10,
  forceImpulse: 900,
  /** Sinkholes: spacing (m), depth (m). */
  sinkStep: 40,
  sinkDepth: 25,
  /** Airstrike fallback blast spacing (m). */
  strikeStep: 30,
  /** First contact slow-mo: scale, real seconds, reach (m). */
  slowmo: 0.35,
  slowmoS: 1.2,
  slowmoR: 80,
  /** The Signature: a high pull-back over the scar after each unleash (s; 0 = off). */
  signS: 3,
  /** Scar glow after the front passed (s). */
  scarS: 14,
  /** Preview ribbon width (× stroke width, clamped m). */
  ribbonK: 0.35,
  ribbonMin: 2.5,
  ribbonMax: 16,
});
