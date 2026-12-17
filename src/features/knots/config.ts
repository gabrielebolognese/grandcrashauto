import { defineFeatureConfig } from '../../game/features';

/** T5-N01 · The Knot (CONFIG.features.knots, live in ?debug; read at use time). The pure layout numbers (levels,
 *  grades, cut distances, widths) live in `KNOT` (src/highway/net/knot.ts): Highways / Lanes / chunkBuild read them. */
export const KNOTS = defineFeatureConfig('knots', {
  /** full knot (mesh + D03 + colliders + traffic) within nearRadius (m), +hysteresis to drop it back to the far LOD */
  nearRadius: 3000,
  hysteresis: 350,
  /** far silhouettes up to farRadius (the highway routes reach 7.5 km), models dropped beyond dropRadius */
  farRadius: 7400,
  dropRadius: 8200,
  /** D01 hit points: a deck piece / a pier (1.5 × deckHp: 900 = a missile, a tank shell, a 90 km/h truck) */
  deckHp: 600,
  /** kg per m of deck (D03 mass: the crush of a falling span) */
  massPerM: 24000,
  /** cascade: a falling span breaks the deck under it (≤ maxDrop m below) when it carries more than cascadeMJ */
  cascadeMJ: 25,
  maxDrop: 22,
  /** seeded stage delay between levels (s) */
  stageDelay: [0.6, 1.4] as [number, number],
  /** the FIRST drop of a cascade within slowmoR of the player: time scale for slowmoS real seconds */
  slowmo: 0.5,
  slowmoS: 1.2,
  slowmoR: 400,
  /** dust ring radius of a level going down (F02) */
  ringR: 60,
  /** traffic: density × on the ramps, ramp speed (km/h) */
  dens: 1.5,
  rampKmh: 80,
  /** "collapse": the level-1 piers blow this many s apart */
  chargeGap: 0.4,
  /** build slice (ms) per frame (fade: budgetFadeMs) */
  budgetMs: 1.5,
  budgetFadeMs: 6,
  /** stand-in boxes for falling / fallen pieces (all knots) */
  standins: 768,
  /** the Ramp to Nowhere's barricade breaks when you pass it faster than this (m/s) */
  barricadeV: 6,
});
