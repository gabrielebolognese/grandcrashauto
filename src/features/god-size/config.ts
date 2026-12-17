import { defineFeatureConfig } from '../../game/features';

/** T2-N10 · Size ray: CONFIG.features.size (live in ?debug; read at use time). Metres, seconds, m/s. */
export const SZ = defineFeatureConfig('size', {
  /** Scale range per object (× its born size); phones max. Below popScale the thing pops out of existence. */
  minScale: 0.05,
  maxScale: 24,
  maxScalePhone: 16,
  /** Things at a non-unit scale at once (the next one "bakes" the oldest: it keeps its size, leaves the list); phones. */
  maxScaled: 24,
  maxScaledPhone: 10,
  /** Spring of the visible scale, in log space (ω rad/s, ζ: 0.5 = one ~15 % overshoot and a wobble). */
  springW: 9,
  springZ: 0.5,
  /** Reset: a softer, non-bouncy ease back to ×1 (≈ 1.2 s). */
  resetW: 4.2,
  resetZ: 1,
  /** Colliders follow the spring at this rate (owners that rebuild bodies: rebuildHzOwner). */
  rebuildHz: 20,
  rebuildHzOwner: 10,
  /** Mass grows as s^massExp (s³ would wreck the solver beside ordinary cars); min mass (kg). */
  massExp: 2.2,
  minMass: 2,
  /** Hold 5 / POWER this long on a target = continuous grow / shrink at × contRate per second while held. */
  holdS: 0.6,
  contRate: 2.6,
  /** Aim: camera ray reach (m), aim-assist ball radius (m), sky plane cone (deg) and reach (m). */
  range: 800,
  assist: 3,
  skyCone: 4,
  skyRange: 9000,
  /** Growth shoves neighbours: Δv cap (m/s) × the expansion speed. */
  shoveCap: 40,
  shoveK: 1.4,
  /** Grown things (s ≥ impactScale) landing faster than impactSpeed (m/s) hit D01 (radius 3 × s, ≤ impactRadiusMax);
   *  F02 ring from shockScale, hit-stop from stopScale; one per body per impactCooldown s. */
  impactScale: 4,
  impactSpeed: 6,
  impactRadiusMax: 90,
  impactCooldown: 0.5,
  shockScale: 8,
  stopScale: 12,
  /** Static-overlap lift (N10-b): a grow step that sinks a thing into a static collider (a wall top, a kerb, a roof,
   *  bumpy terrain) deeper than liftMin + liftK × its radius is lifted onto it (shape cast down from above, ≤ liftMax m,
   *  first liftColliders colliders). */
  liftMin: 0.3,
  liftK: 0.04,
  liftMax: 120,
  liftColliders: 6,
  /** Beam life (s) and the shell (fresnel glow) life after a step (s). */
  beamS: 0.35,
  shellS: 1.4,
});
