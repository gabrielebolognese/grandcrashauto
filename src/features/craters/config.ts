import { defineFeatureConfig } from '../../game/features';

/** D04 tunables: CONFIG.features.craters (live in ?debug, read at use time). */
export const CRATERS = defineFeatureConfig('craters', {
  enabled: true,
  /** D01 hits (explosion / crush / lava on the ground) smaller than this leave nothing (m). */
  minBlast: 3,
  /** Crush hits (falling towers, slides) need this radius (m): they leave dusty dents, no soot. */
  crushMin: 6,
  /** Crater radius rc = rcK × blast radius, clamped. */
  rcK: 0.35,
  rcMin: 1.5,
  rcMax: 400,
  /** Rim height = rimK × rc, clamped (m). */
  rimK: 0.12,
  rimMin: 0.2,
  rimMax: 12,
  /** rc below this: a scorch decal only (no rim). */
  scorchBelow: 2.5,
  /** Scorch life (s; fades over the last 20 s). */
  scorchLife: 180,
  /** Blasts this big (r, m) glass the centre (nukes). */
  glassBlast: 300,
  /** Open terrain craters at least this big (rc, m) cut the real heightfield (W06); smaller = rim mesh. */
  cutMin: 20,
  /** Bowl depth of a terrain cut = cutDepthK × rc (unless the caller gives one). */
  cutDepthK: 0.25,
  /** Terrain cuts share the terrain's 96 modifiers: a token bucket (burst, one more every refill s). */
  cutBurst: 6,
  cutRefillS: 4,
  /** Live caps by quality (the oldest far one sinks into the ground over sinkS). */
  capMarks: { low: 24, medium: 64, high: 128 },
  capCraters: { low: 6, medium: 12, high: 24 },
  sinkS: 3,
  /** A new crater whose centre lies in an older one grows it (×) instead of stacking (≤ 2.5× the bigger one). */
  mergeGrow: 1.3,
  /** A direct add within this many s of the D01 crater at the same spot upgrades it (no growth). */
  freshMergeS: 0.6,
  /** Ground sampling budget per frame (ms): big craters build over a few frames, hidden by the fireball. */
  buildMs: 1.2,
  /** Rim colliders exist for craters within `colliderNear` m of the focus, go beyond `colliderFar`. */
  colliderNear: 400,
  colliderFar: 600,
  /** Burning debris in the bowl for craters at least this big (rc, m): F01 already lights smaller blasts. */
  fireMinRc: 12,
  /** Molten floors cool with this e-folding time (s): ~3× it to go dark. */
  coolS: 20,
  /** Smoke wisps rise from fresh craters for this long (s). */
  smoulderS: 45,
  /** Rain fill: seconds of full rain to reach maxFill of the bowl (+ rim); dries 4× slower. */
  fillS: 180,
  maxFill: 0.4,
  /** Rim rubble heaps (D01 rubble, drivable) for craters at least this big (rc, m). */
  rubbleMinRc: 20,
});

export type CratersCfg = typeof CRATERS;
