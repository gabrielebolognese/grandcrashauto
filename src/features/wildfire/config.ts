import { defineFeatureConfig } from '../../game/features';

/**
 * D05 · Wildfire: CONFIG.features.wildfire (live in ?debug: read at use time, never copy values out).
 * Spread model (docs/part4/D05.md): 16 m cells, 4 Hz per cell, p = p × fuel × ease × intensity × wind × slope × (1 − 0.9 wet).
 */
export const WILDFIRE = defineFeatureConfig('wildfire', {
  /** Spread chance per 0.25 s tick toward one neighbour at full intensity (fuel 1, no wind, flat). */
  p: 0.06,
  /** Seconds from ignition to full intensity (forest; grass and fields flash up in half the time). */
  rampS: 6,
  /** Burn time range (s) × fuel. Buildings burn `buildingLifeK` × longer. */
  burnS: [25, 60],
  buildingLifeK: 3.2,
  /** Wind term: 1 + windK × dot(windDir, dirToNeighbour) × min(1, windSpeed / windFull), floored at windMin. */
  windK: 1.5,
  windFull: 10,
  windMin: 0.15,
  /** Slope term: clamp(1 + slopeK × rise / run, slopeMin, slopeMax) (uphill runs faster). */
  slopeK: 1.5,
  slopeMin: 0.7,
  slopeMax: 1.4,
  /** Rain above this stops new ignitions (and doubles the burn-out rate). */
  rainStop: 0.6,
  /** Fire-only wind override (m/s, 0 = the weather's wind) and its direction (deg, 0 = north / −Z, clockwise). */
  windOverride: 0,
  windDirDeg: 45,
  /** Burning cells by quality (beyond: the oldest burn out early, spread slows). */
  capBurning: { low: 100, medium: 250, high: 600 },
  /** Burnt cells kept as scars (oldest freed first); scars fade after `scarLifeS`. */
  capScars: { low: 2000, medium: 4500, high: 8000 },
  scarLifeS: 600,
  /** Smoke columns by quality. */
  capColumns: { low: 16, medium: 32, high: 64 },
  /** Flame cards per burning cell at full intensity (+1 ground glow quad each). */
  cardsPerCell: { low: 1, medium: 2, high: 3 },
  /** New cells sampled per frame (terrain / city / D01 queries, ~30–100 µs each; edge tests count too). */
  samplesPerFrame: 4,
  /** Cells farther than this from the focus freeze (m); farther than `dropM` are dropped. */
  freezeM: 3000,
  dropM: 6000,
  /** D01 'fire' damage: dp/s × intensity, radius (covers the 16 m cell), applies per second (round-robin). */
  damageDps: 4,
  damageRadius: 11.5,
  damagePerSecond: 40,
  /** Buildings in a burning cell: a directed fire hit on the ground floors, dp/s × intensity (D02 core ≈ 220 hp / 0.3 resist). */
  buildingDps: 10,
  /** Ignition thresholds: explosions from this radius light the ground (0.5 r, intensity 0.7). */
  explosionMinR: 8,
  /** Fire whirl: cluster size, wind (m/s), life (s), cooldown (s), height range (m). */
  whirl: { minCells: 40, minWind: 6, lifeS: 20, cooldownS: 40, height: [30, 60], speed: 5, radius: 10, lift: 2.6, swirl: 3.2 },
  /** Smoke: column height range (m) by cluster size, rise speed (m/s), lean (m of drift per m/s of wind at the top). */
  smoke: { minH: 80, maxH: 400, rise: 9, lean: 9, alpha: 0.85, nightGlow: 1.3 },
  /** fx near the camera: smoke puffs / embers per second within `nearM`. */
  nearFx: { smokePerS: 4, embersPerS: 6, nearM: 260, lights: 1 },
  /** Debug: draw nothing (simulation still runs). */
  hidden: false,
});
