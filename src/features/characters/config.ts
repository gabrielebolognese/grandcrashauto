import { defineFeatureConfig } from '../../game/features';

/** C01 · character system tunables: CONFIG.features.characters (live sliders in ?debug; read at use time). */
export const CHAR_CFG = defineFeatureConfig('characters', {
  /** m: characters are posed live on the CPU within this camera distance (baked clips beyond). */
  liveDist: 60,
  liveDistLow: 40,
  /** CPU-posed characters at once (C03 ragdolls have their own rows on top). */
  liveBudgetPhone: 32,
  liveBudgetDesktop: 64,
  /** m: pooled characters are not drawn beyond this. */
  cullDist: 400,
  /** Rubberneck: heads turn toward blasts within radius × this (capped), soot within radius × sootRadii. */
  rubberneckRadii: 25,
  rubberneckMax: 1200,
  sootRadii: 1.5,
  /** s for soot to fade out completely. */
  sootFade: 60,
});
