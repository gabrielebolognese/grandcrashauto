import { defineFeatureConfig } from '../../game/features';

/**
 * G15 photo mode tunables: CONFIG.features.photomode (live in ?debug; read at use time). Times are REAL seconds.
 */
export const PHOTO = defineFeatureConfig('photomode', {
  /** Free-cam speed range (m/s), the base speed on entry, wheel step factor, Shift / Ctrl multipliers. */
  speed: [2, 400] as [number, number],
  speedStart: 14,
  speedStep: 1.5,
  boostMul: 5,
  slowMul: 0.2,
  /** Pose smoothing (s). */
  smooth: 0.12,
  /** Clearance over ground / water (m) unless "underground" is on. */
  clear: 0.3,
  /** Mouse / stick look sensitivity (rad per pixel at 60°). */
  lookSens: 0.0024,
  /** Dutch roll range (°) and Alt + mouse X rate (° per pixel). */
  rollMax: 30,
  rollSens: 0.08,
  /** Lens range (vertical °). */
  fov: [8, 120] as [number, number],
  /** Streaming focus leash from the player (m) while time is paused; while time runs the focus stays within
   *  runLeash (the player's ground colliders follow the focus: a car 2 km away would fall through the world). */
  leash: 2000,
  runLeash: 140,
  /** No leash at all (full streaming follow; the player may lose its ground when time runs). */
  leashOff: false,
  /** Time scale on entry (0 = freeze, 1 = full speed) and the steps − / = walk through. */
  enterTime: 0.1,
  times: [0, 0.05, 0.1, 0.25, 0.5, 1],
  /** Depth of field defaults: focus (m), aperture f-number, max blur (px at 1080p). */
  focus: 30,
  aperture: 2.8,
  maxBlur: 22,
  /** Filters offered (ids of Grade.ts FILTERS). */
  filters: ['none', 'warm', 'noir', 'tealorange', 'vintage', 'neon', 'toytown', 'thermal'],
  /** 2× supersampled screenshots on desktop. */
  supersample: false,
  /**
   * FR-0001 tracking shot (`freecam track me`): default distance / camera height over the feet (m), the `low` height,
   * follow smoothing + how fast the rig swings round when the subject turns (s), the lens when the command opens free
   * cam itself, the default distance of bigger subjects (× size) and the swing time from the UI (s).
   */
  track: { dist: 6, up: 1.7, lowUp: 0.35, smooth: 0.3, turn: 0.9, fov: 40, sizeK: 2.2, swing: 1.2 },
  /** Drone (see DroneCam.ts). */
  drone: {
    radiusK: 4.5,
    radiusMin: 3,
    radiusMax: 6,
    minRadius: 9,
    heightK: 0.45,
    spin: 0.25,
    fov: 52,
    pushS: 1.5,
    pushK: 0.62,
    smooth: 0.35,
    clear: 1.5,
  },
  /** Bullet-time sweep: arc seconds, radius = max(minR, k × blast radius), after-speed + ramp back. */
  sweep: {
    seconds: 4,
    minR: 14,
    k: 2.4,
    after: 0.1,
    afterS: 1.6,
    /** Explosions younger than this (real s) are candidates. */
    maxAge: 12,
  },
  /**
   * U03 letterbox + clean frame (`ui.setCinematic('G15')`): the bullet-time sweep always; the drone shot unless the HUD
   * density is 'full'. Free cam never: its own aspect masks own the frame and the HUD is already folded away.
   */
  cineSweep: true,
  cineDrone: true,
});
