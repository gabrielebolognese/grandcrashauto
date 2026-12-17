import { defineFeatureConfig } from '../../game/features';

/** T7-N06 · CONFIG.features.gyre (live in ?debug). Distances m, speeds m/s, times s. */
export const GCFG = defineFeatureConfig('gyre', {
  speed: 133,
  alt: 2500,
  altMin: 1200,
  altMax: 4500,
  r: 1800,
  rMin: 900,
  rMax: 3000,
  /** Terrain floor under the plane (m above the natural ground). */
  floor: 600,
  vyMax: 15,
  slew: 60,
  slewLock: 110,
  rRate: 60,
  /** W/S A/D change rates (m/s of altitude / radius at full stick). */
  altInput: 220,
  rInput: 260,
  /** Crosshair roam (deg from the orbit centre) and mouse / stick sensitivity. */
  roamDeg: 25,
  mouseK: 0.0022,
  stickK: 1.1,
  /** Sensor FOV (deg) per zoom step: wide, 2×, 6×, 20×. */
  zoom: [40, 20, 6.7, 2] as number[],
  /** Wind drift of the circle (s of wind). */
  windDrift: 8,
  // guns
  gatlingRate: 35,
  gatlingPerShot: 2,
  gatlingSpeed: 1800,
  cannonRate: 2,
  cannonSpeed: 1000,
  howitzerReload: 6,
  howitzerSpeed: 500,
  howitzerDrag: 0.06,
  // brass
  brassDesktop: 512,
  brassPhone: 128,
  // thermal
  blobsDesktop: 400,
  blobsPhone: 160,
  heatR: 1500,
  // threats
  samGap: 7,
  samMaxInFlight: 3,
  samRange: 6000,
  flaresPerPress: 3,
  flarePresses: 6,
  flareReload: 20,
  flareDivert: 0.8,
  /** One engine out: m/min the orbit loses. */
  sinkPerMin: 100,
  fallSlowMo: 0.35,
  fallSlowS: 6,
  fallKeepGunsAgl: 200,
  // AI
  aiMax: 3,
});
