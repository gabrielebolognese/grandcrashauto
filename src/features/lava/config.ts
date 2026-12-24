import { defineFeatureConfig } from '../../game/features';

/** E07 · Lava meets the sea: CONFIG.features.lava (live in ?debug; read at use time). */
export const LAVA = defineFeatureConfig('lava', {
  /** Default source: emits for `seconds` (10–300) at `rate` (0.3–3). */
  seconds: 60,
  rate: 1,
  /** Front speed v = k·√(sin θ)·rate, clamped to [vFlat, vMax] (m/s). */
  k: 14,
  vFlat: 0.3,
  vMax: 18,
  /** Front width (m): narrow in valleys / on steep ground, wide on flats. */
  w0: 20,
  w1: 120,
  /** Ribbon row spacing along the flow (m). */
  rowSpacing: 7,
  /** Fresh lava thickness at the centre line (m; edges thinner). */
  thick: 1.1,
  /** FR-0021: a bump between two vertices (a road embankment) lifts the ribbon over it by at most this (m)… */
  drapeMax: 2.5,
  /** …for fronts within this many m of the camera. */
  drapeNear: 3000,
  /** Simulation tick (s, game time). */
  tick: 0.1,
  maxSources: 4,
  maxLobes: 12,
  lobesPerSource: 6,
  /** Max total front length per source (m). */
  maxFrontM: 8000,
  /** Fronts keep creeping (slowing) this long after their source stops (s). */
  tailS: 25,
  /** After the source stops, the channel cools over this many seconds (shader fed → 0). */
  coolS: 15,
  /** Contact: hot lava = effective age below this (s). */
  hotAge: 60,
  /** D01 'lava' along the front every damageEvery s; fire at the edges every fireEvery s. */
  damageEvery: 0.5,
  fireEvery: 1.2,
  /** Ribbon rows per quality (5 verts across, 8 triangles per row). */
  rows: { low: 1024, medium: 1536, high: 2560 },
  /** Sea entry: littoral explosions every [a, b] s per entry point. */
  blastEvery: [0.5, 2] as [number, number],
  plumeH: [50, 300] as [number, number],
  jets: [4, 12] as [number, number],
  bombs: [1, 3] as [number, number],
  /** Explosion D01 radius (m) and launch radius for cars / boats on the shore (m). */
  blastRadius: 12,
  launchR: 26,
  launch: [20, 40] as [number, number],
  /** New land: the delta grows `deltaGrow` m/s seaward while fed, top at water + deltaTop. */
  deltaGrow: 1,
  deltaTop: 2,
  deltaW: [30, 80] as [number, number],
  /** W06 mounds per entry point and in all (W06 keeps 96: never crowd out the volcanoes). */
  deltaMounds: 12,
  maxMods: 40,
  /** Player car on hot lava: drag factor and seconds to burst. */
  carDrag: 6,
  carExplodeS: 3,
  /** Planes in a steam plume: vertical gust range (m/s), jolt share of inertia, whiteout (s). */
  gust: [8, 20] as [number, number],
  jolt: 0.05,
  whiteout: 1,
  /** E01 eruptions spawn 2–4 flank sources in their waning stage (within this many m of the camera). */
  eruptionSources: [2, 4] as [number, number],
  eruptionReach: 25000,
  /** E07-b: rows whose effective age passed this (s, past black basalt) merge into static per-source chunks. */
  mergeAge: 125,
  mergeEvery: 0.5,
  /** E07-b heat shimmer: sprites over lava younger than shimmerAge (s) within shimmerRange m of the camera. */
  shimmerAge: 14,
  shimmerRange: 1100,
  shimmerEvery: 0.08,
  shimmerCap: { low: 20, medium: 40, high: 64 },
  /** E07-b wet canopy: droplets per second inside a steam plume; a shore blast this close to the camera splashes it (m). */
  dropsRate: 16,
  dropsNear: 90,
});
