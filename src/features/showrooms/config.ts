import { defineFeatureConfig } from '../../game/features';

/** S04 · CONFIG.features.showrooms (live in ?debug; read at use time). */
export const SHOWROOM = defineFeatureConfig('showrooms', {
  /** Hall size (m): frontage clamp, depth clamp, height (two floors of display). */
  minW: 22,
  maxW: 40,
  minD: 18,
  maxD: 30,
  height: 9,
  /** Glass pane size (m) and rows on the front wall. */
  pane: 4,
  rows: 2,
  /** Pane break: closing speed (m/s) that breaks glass; extra break radius (m) per m/s above it. */
  breakSpeed: 4,
  breakRadiusPerMs: 0.16,
  /** D01 damage points that break a pane / the neon sign. */
  paneDp: 25,
  signDp: 40,
  /** D01 hp of a shell wall (roof × 1.4, mezzanine × 0.7, paint booth × 0.5). */
  partHp: 260,
  /** Display platforms: diameter (m), turning rate (deg/s). */
  platformD: 6,
  platformDegS: 6,
  /** Service door width (m), trigger box (m: across, height, depth into the hall). */
  doorW: 5,
  doorH: 4.6,
  /** Open the showroom only below this speed (km/h). */
  enterKmh: 25,
  /** Display cars stream in / out (m from the focus). Interior hidden beyond hideDist. */
  carsIn: 450,
  carsOut: 700,
  hideDist: 800,
  /** Paint booth (m): length along the back wall, width; roller doors open within this distance. */
  boothL: 6,
  boothW: 4.4,
  boothOpen: 14,
  /** Drive-out speed (km/h). */
  exitKmh: 15,
});
