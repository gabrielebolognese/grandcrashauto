import { defineFeatureConfig } from '../../game/features';

/** G06 · CONFIG.features.editor (live in ?debug: read at use time). */
export const ED = defineFeatureConfig('editor', {
  /** Free-fly camera: base speed (m/s; the wheel scales it), min / max, Shift multiplier. */
  flySpeed: 24,
  flyMin: 2,
  flyMax: 900,
  boostMul: 4,
  /** Speed grows with the height above the ground: × clamp(agl / flyAglRef, 1, flyAglMax). */
  flyAglRef: 30,
  flyAglMax: 10,
  /** Velocity smoothing (1/s). */
  flyAccel: 8,
  /** Mouse / touch look (rad per px). */
  lookSens: 0.0032,
  /** Keep the camera this far over the ground. */
  minClear: 1.2,
  fov: 62,
  /** Grid snap steps (G cycles them, then off). */
  snapSteps: [1, 5, 0.5] as number[],
  rotSnapDeg: 15,
  scaleMin: 0.1,
  scaleMax: 10,
  /** Placed objects cap (phones / desktop). */
  capPhone: 300,
  capDesktop: 2000,
  undoMax: 200,
  /** BUILD respawn: ms of spawning per frame. */
  respawnMs: 4,
  /** TransformControls size (phones get the bigger one). */
  gizmoSize: 1,
  gizmoSizePhone: 1.8,
  /** One-shot effects (meteors, blasts, lightning…) fire this long after PLAY unless they carry their own delay. */
  effectDelay: 0.6,
  /** Ghost trail of the last PLAY: samples per second, max samples, ribbon width (m). */
  ghostHz: 12,
  ghostMax: 1400,
  ghostWidth: 1.4,
  /** Soft grid radius around the cursor (m). */
  gridRadius: 60,
  /** Max ray distance for picking / placing (m). */
  pickRange: 3000,
  /** Copies land this far to the side (m, at least one grid step). */
  dupOffset: 3,
  /** Layouts kept in the save (share codes). */
  maxLayouts: 20,
  /** Phones: a still finger this long, then a drag = box select (nothing armed) / a row of the armed item (ms). */
  touchHoldMs: 420,
  /** Pad: D-pad ↓ held this long opens the radial palette (a shorter tap = the next item) (ms). */
  radialHoldMs: 220,
});
