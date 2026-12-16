import { defineFeatureConfig } from '../../game/features';

/** C02 · character customizer: live tunables (CONFIG.features.customizer, ?debug panel). */
export const CZ = defineFeatureConfig('customizer', {
  /** Saved characters (slots). */
  slots: 12,
  /** World time scale while the editor is open (the world keeps breathing behind the panel). */
  editTimeScale: 0.12,
  /** Preview: metres in front of you, orbit distance range, start distance. */
  previewAhead: 4,
  zoomMin: 1.6,
  zoomMax: 7,
  zoomStart: 3.4,
  /** Drag → yaw (rad per pixel) and the idle turntable speed (rad/s) before the first drag. */
  dragYaw: 0.009,
  spin: 0.35,
  /** Randomize: the slot-machine roll (s) and how many looks it flicks through. */
  rollS: 1,
  rollLooks: 20,
  /** Crash test: car speed (m/s; 12.5 = 45 km/h), run-up (m), time scale, camera follow (real s), ragdoll launch boost. */
  crashSpeed: 12.5,
  crashRunUp: 16,
  crashSlow: 0.3,
  crashFollow: 3,
  crashLift: 4.5,
});
