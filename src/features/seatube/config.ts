import { defineFeatureConfig } from '../../game/features';

/** T5-N07 · Sea Tube runtime numbers (CONFIG.features.seatube, live in ?debug; read at use time). Placement lives in
 *  CONFIG.highway.tube (the road workers read it). */
export const TUBE = defineFeatureConfig('seatube', {
  /** a tube is built (meshes, colliders, D01) within nearRadius m of the camera, dropped beyond dropRadius */
  nearRadius: 2400,
  dropRadius: 3400,
  /** build slice budget (ms per frame) */
  budgetMs: 1.5,
  /** D01 hit points */
  paneHp: 220,
  jointHp: 2800,
  towerHp: 1600,
  /** breach areas (m²): a pane, a joint, an open vent shaft */
  paneArea: 7,
  jointArea: 22,
  ventArea: 12,
  /** inflow (m³/s) = inflowK × area × √(depth under the surface) (real orifice: 4.4; ×3 for the show) */
  inflowK: 12,
  /** flood cells (m) and the fixed step rate while you are within simRadius m (beyond: 1 Hz) */
  cell: 10,
  simHz: 30,
  simRadius: 2000,
  /** how fast the water runs along the bore (m/s cap) and the front's foam threshold (m of depth) */
  flowMax: 22,
  /** section lights short out at this fill (0..1 of the bore height: the cable trays are low) */
  lightsDie: 0.15,
  /** a car fully under water this long (s) is reset */
  drownS: 8,
  /** the air blast: front within blastReach m of a still-sealed portal → a blastS s jet pushing blastPush m/s within blastR */
  airBlast: true,
  blastReach: 400,
  blastS: 3,
  blastR: 120,
  blastPush: 40,
  /** 🌊 TUBE context button: within buttonR m of a portal; drops you tubeBack m before the gallery at tubeSpeed m/s */
  buttonR: 1500,
  tubeBack: 300,
  tubeSpeed: 30,
  /** breach float: net lift (fraction of g), max float time (s) */
  floatLift: 0.4,
  /** the whale passes every whaleEvery s (± 30 %) while you are in the gallery or near it */
  whaleEvery: 90,
  /** slow-mo when a segment breaches the surface within this distance (m) */
  slowR: 1500,
});
