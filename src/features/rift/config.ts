import { defineFeatureConfig } from '../../game/features';

/** T4-N04 · Rift tunables (CONFIG.features.rift, live in ?debug). */

export type RiftSize = 'crack' | 'rift' | 'continental';
export const RIFT_SIZES: readonly RiftSize[] = ['crack', 'rift', 'continental'];

export const RC = defineFeatureConfig('rift', {
  /** Line length (m) per size. */
  length: { crack: 2000, rift: 8000, continental: 20000 } as Record<RiftSize, number>,
  /** Final gap width W (m). */
  width: { crack: 20, rift: 60, continental: 120 } as Record<RiftSize, number>,
  /** Seconds to open fully (T). */
  openS: { crack: 35, rift: 50, continental: 70 } as Record<RiftSize, number>,
  /** Quake magnitude at the start. */
  magnitude: { crack: 6.5, rift: 7.3, continental: 8 } as Record<RiftSize, number>,
  /** Depth of the chasm floor (m below the lip). */
  depth: 400,
  /** The light seam races out both ways (m/s). */
  seamSpeed: 180,
  /** Tips taper to 0 over this fraction of the length (each end). */
  taper: 0.15,
  /** Vertex / jag cell spacing along the line (m): max(cellMin, L / cells). */
  cellMin: 4,
  cells: 2000,
  /** "Pour the sea": the line may grow up to this much to reach the coast (m). */
  seaReach: 6000,
  /** Max live rifts. */
  max: 2,
  /** Narrowest gap that swallows bodies (m): narrower ones a wheelbase bridges. */
  swallowMin: 3.2,
  /** Bodies higher than this above the street over the gap are airborne (not swallowed yet). */
  airborne: 1.6,
  /** Fallen bodies are disabled this far below the lip (m) or after fallS seconds (the magma splash). */
  splashDepth: 380,
  fallS: 9.5,
  /** Edge band (m) where the ground tilts toward the gap while it widens; push = tilt × g × proximity. */
  band: 25,
  tilt: 0.2,
  /** Body scan: rate (s), half-length along the line round the player (m), max candidates. */
  scanS: 0.1,
  scanHalf: 650,
  /** Effects along the line only this close to the player (m). */
  fxRange: 1500,
  /** The player falling: seconds of lip camera before the reset. */
  lipCamS: 4,
  /** Sea inflow: fill level rises from the floor to this (m, relative to sea level) over fillS. */
  fillTop: -60,
  fillS: 90,
  /** Fill reaches this far inland from the coast (m). */
  fillInland: 500,
  /** Rift Run: active while the gap is in [min, max] m within range of the car. */
  run: { min: 6, max: 60, range: 600, slowMo: 0.3, slowS: 1.2, camS: 1.5 },
  /** Close: seconds for the walls to slam back; rubble boulders along the ridge (phones half). */
  closeS: 3,
  rubble: 300,
  /** W06 trenches along the scar outside flat zones (count cap per rift, depth). */
  trenches: 14,
  trenchDepth: 30,
  /** Chaos: origin distance band from the player (m). */
  chaosRange: [1000, 3000] as [number, number],
  sound: true,
  volume: 0.9,
});
