import { defineFeatureConfig } from '../../game/features';

/** B24 · Upside-down lands tunables (CONFIG.features.upsidedown, live in ?debug). Read at use time. */
export const UC = defineFeatureConfig('upsidedown', {
  /** Active while the biome is within this distance (m) of the camera (biomeWeightNear ring). */
  activeRange: 24000,
  /** Plates drawn within (m) per quality (far merged mesh), near detail within nearDist (m; low: nearDistLow), ≤ maxNear. */
  view: 30000,
  viewMedium: 24000,
  viewLow: 16000,
  nearDist: 6000,
  nearDistLow: 3500,
  maxNear: 3,
  /** Rescan the lattice when the camera moved (m). */
  rescanMove: 1500,
  /** Near peaks (detailed geometry) within (m). */
  peakNear: 9000,
  /** Hanging forest: total trees on the near plates per quality. */
  forestCap: 2400,
  forestCapMedium: 1500,
  forestCapLow: 700,
  /** Cloud fringe puffs along the rims of plates within (m). */
  fringeDist: 14000,
  /** Inverted cities drawn within (m), their lights at night (not on low). */
  cityView: 16000,
  /** Colliders: plates (trimesh) and peaks (hull) within (m, horizontal distance to the footprint), city boxes within. */
  colliderDist: 2200,
  cityColliderDist: 1600,
  /** D01 handles (peak roots, anchor pylons) within (m). Calibration: a medium blast ≈ 240 dp. */
  handleDist: 3500,
  peakHp: 2400,
  pylonHp: 700,
  /** Under a plate: the sun × this (W07 tint preset), at most. The ground's own shade is baked by the def. */
  sunUnder: 0.55,
  /** Stalactite drop: gravity × (cinematic), topple speed-up, impale depth (share of the length). */
  dropG: 1.25,
  toppleBoost: 4,
  impale: 0.1,
  /** Falling city: stagger range (s), gravity × . */
  cityStagger: [0.2, 1.5] as [number, number],
  cityG: 1.15,
  /** Up-falls: ribbons within (m), lift radius (m), lift zone height (m), target climb speed (m/s), max accel (m/s²). */
  upfallView: 9000,
  liftR: 25,
  liftH: 230,
  liftSpeed: 26,
  liftAccel: 18,
  /** Light shafts through the gaps (≤ 8). */
  shafts: true,
  soundVolume: 0.8,
});
