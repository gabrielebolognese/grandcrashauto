import { defineFeatureConfig } from '../../game/features';

/** S08 · breakable bridges (CONFIG.features.bridges, live in ?debug; read at use time). The plan's piece length /
 * min bridge length live in CONFIG.highway.bridges (pure net code reads them). */
export const BRIDGES = defineFeatureConfig('bridges', {
  /** D01 hit points of a deck piece / a pier (a rocket does 160–260 dp: one good hit drops a pier, a deck piece takes
   *  two or three; falling spans crush the next pier: dominoes). */
  deckHp: 420,
  pierHp: 220,
  /** S08-b: a Narrows / Halcyon cable-stayed pylon (≈ 5 rockets; a jet into it does it at once) */
  pylonHp: 1000,
  /** Deck mass per m² of deck (kg) and pier density (kg/m³ of the pier box): the crush of a falling span. */
  deckKgM2: 2200,
  pierKgM3: 900,
  /** Traffic on a falling piece turns physical with this small kick (R04 blast strength). */
  trafficKick: 0.05,
  /** Stand-in batch: initial vertex / instance capacity (grows when needed). */
  batchVerts: 60000,
  batchInstances: 192,
  /** "BRIDGE DOWN" toast at most every toastS s; map ring for ringS s. */
  toastS: 4,
  ringS: 25,
  /** Splash when a piece lands in water deeper than this (m). */
  splashDepth: 1.5,
  /** The deck under you goes: time scale and real seconds of the slow-motion breath. */
  slowmo: 0.35,
  slowmoS: 1.3,
  /** S08-b: a fallen tower's main span lets go piece by piece from the tower outward, this many s apart. */
  unzipS: 0.3,
  /** S08-b: radius of the whipping cut cables (m; the drawn main cable is 0.42). */
  ropeRadius: 0.6,
  /** SH05: a ship hull hitting a pier with this much energy (J, ½ μ v²) takes it out (a trawler at 4 kn does it). */
  shipRamJ: 2e6,
  /** FR-0006: hits of at least this many damage points are remembered for bridges that are not loaded (a rocket is
   *  160–260); routes far from you are checked against new hits every scanS s. */
  logMinDp: 15,
  scanS: 0.25,
});
