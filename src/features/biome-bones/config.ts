import { defineFeatureConfig } from '../../game/features';

/** B17 · Bone wastes tunables (CONFIG.features.bones, live in ?debug). Read at use time. */
export const BC = defineFeatureConfig('bones', {
  /** Near skeletons: build this far past W04's hide distance (m), drop beyond hide + dropPad. */
  prebuild: 700,
  dropPad: 1400,
  /** Sites rescan (s) and max near skeletons at once. */
  scanEvery: 1,
  maxNear: 3,
  /** Colliders: capsules within this radius of the focus (m), at most `maxCapsules`, refreshed every `colEvery` s. */
  colRadius: 1500,
  maxCapsules: 120,
  colEvery: 0.4,
  /** D01 damage × on bones (the spec HP are huge: a tanker ≈ 14k, a jet crash ≈ 30k after this). */
  hitMul: 40,
  /** Ribs: a vertebra whose window (±2) lost this many ribs gives way. */
  ribsToSlump: 3,
  /** Collapse chain: max vertebrae per chain, stagger (s). */
  chainMax: 40,
  staggerMin: 0.15,
  staggerMax: 0.4,
  /** Gravity for the falls (m/s², a little under g: kilometre bones look better slow). */
  gravity: 7.5,
  /** Bell: one ring per bone per `bellCooldown` s; pitch = bellK / length (Hz), clamped. */
  bellCooldown: 0.5,
  bellK: 26000,
  /** Night phosphor glow strength (× uNight; 0 on low quality). */
  glow: 0.4,
  /** Ash plumes: height range (m), life (s), puffs per plume, max plumes alive. */
  plumeMin: 300,
  plumeMax: 600,
  plumeLife: 200,
  plumePuffs: 22,
  plumeMaxAlive: 8,
  /** Tar: drag per second inside a pit, seconds stopped before it swallows you, stop speed (m/s). */
  tarDrag: 1.6,
  tarSwallow: 2.8,
  tarStop: 1.6,
  /** Tar pits drawn within this radius (m). */
  tarRadius: 1800,
  /** B17-b: ambience synth level (moaning wind, ash hiss, rib whistles, the Weeping Skull's roar) × Settings ambience. */
  soundVolume: 0.55,
});
