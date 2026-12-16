import { defineFeatureConfig } from '../../game/features';

/** B18 · Pastel Sugarlands tunables (CONFIG.features.candy, live in ?debug). Read at use time. */
export const CC = defineFeatureConfig('candy', {
  /** Soda lakes: fizz overlays for candy lakes within this radius of the focus (m), rescanned every `scanEvery` s. */
  sodaRadius: 9000,
  scanEvery: 2,
  /** Geysers: columns per eruption [min, max] (low quality: lowColumns), height range (m), eruption length (s). */
  columnsMin: 5,
  columnsMax: 12,
  lowColumns: 4,
  heightMin: 80,
  heightMax: 200,
  eruption: 8,
  /** Bodies within `pushR` m of a column are thrown up at pushMin..pushMax m/s for `pushFor` s after it starts. */
  pushR: 15,
  pushMin: 25,
  pushMax: 40,
  pushFor: 2,
  /** Per-lake cooldown for automatic eruptions (s; the `geyser` command ignores it). */
  cooldown: 45,
  /** A blast within this height above a soda lake sets it off (m). */
  blastHeight: 40,
  /** Jelly wobble: blasts make squashy things jiggle within `wobbleMul` × the blast radius (≤ wobbleMax per model). */
  wobbleMul: 2.6,
  wobbleMax: 32,
  /** Low quality: no wobble for blasts farther than this from the camera (m). */
  lowWobbleRange: 150,
  /** Lollipop discs: max rolling at once, roll speed range (m/s), life (s). */
  discs: 16,
  discSpeedMin: 7,
  discSpeedMax: 15,
  discLife: 24,
  /** Cake collapse: Σ blast reach (m) at a cake's foot that brings it down (a big bomb, or 3 rockets). */
  cakeSquish: 40,
});
