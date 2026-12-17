import { defineFeatureConfig } from '../../game/features';

/**
 * T7-N08 · Wildcat: every tunable number of the oil fields (CONFIG.features.wildcat, live in ?debug). Read at use time.
 * HP values are in D01 damage points (a rocket hit = 160, C4 300, a 105 mm shell ≈ 260): the spec's 1.2e6-style
 * numbers were in another unit and would never break (decision in the lane notes).
 */
export const WC = defineFeatureConfig('wildcat', {
  /** first field: this far off the city's south coast (ABSOLUTE z of the city beach ≈ 350) */
  firstOffshore: 7000,
  /** one candidate per cell (m) */
  cell: 12000,
  minDepth: 60,
  maxDepth: 300,
  minOffshore: 3000,
  laneClear: 1000,
  /** fields within this distance of the camera are built (m) */
  realiseDist: 8000,
  dropDist: 9500,
  maxRealised: 2,
  maxRealisedPhone: 1,
  /** platform */
  deckY: 26,
  legSpan: 56,
  hingeDepth: 44,
  derrickH: 60,
  flareLen: 70,
  /** D01 hp (damage points) */
  hpLeg: 1600,
  hpDeck: 1200,
  hpDerrick: 500,
  hpWellbay: 320,
  hpQuarters: 700,
  hpFlare: 260,
  hpValve: 240,
  /** blowout */
  gasMin: 4,
  gasMax: 8,
  plumeMaxR: 180,
  vceImpulse: 26,
  vceSlowMo: 0.3,
  vceSlowS: 1.2,
  vceSlowNear: 2000,
  columnH: 120,
  columnR: 11,
  dropsDesk: 256,
  dropsPhone: 64,
  /** plane damage inside the column: amount per 0.5 s */
  columnPlaneDp: 40,
  /** burning sea */
  seaGrow: 2,
  seaMax: 1200,
  seaDrift: 0.03,
  seaBurnOut: 90,
  /** N08-b: an unlit crude sheen (hose spill, unlit slick) waits this long for a spark (s) */
  sheenS: 240,
  tuftsDesk: 600,
  tuftsPhone: 150,
  tuftSpacing: 15,
  /** boiling sea */
  boilR: 90,
  boilBuoyancy: 0.55,
  boilFireS: 60,
  /** snuff */
  snuffRadius: 12,
  snuffReach: 15,
  /** topple */
  toppleH: 70,
  toppleSlowMo: 0.25,
  toppleSlowS: 2,
  derrickDetachDeg: 12,
  splitDeg: 55,
  waveH: 7,
  /** life */
  supplyBoats: 2,
  /** N08-b: supply boats circle at this radius (+110 m each), knots; the helm holds them within boatHelmDist of the camera */
  boatCircleR: 330,
  boatKn: 8,
  boatHelmDist: 3000,
  /** while the well burns they hold a fire station this far off and spray it */
  boatFightR: 230,
  boatFleeR: 700,
  hoseSnap: 80,
  /** N08-b: crew shuttle (P05 Atlas) coast ↔ helideck: on the pad (s), ashore (s), cruise (km/h), cruise altitude (m) */
  shuttleEvery: 240,
  shuttlePadS: 90,
  shuttleAwayS: 75,
  shuttleKmh: 190,
  shuttleAlt: 140,
  volume: 0.9,
});
