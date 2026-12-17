import { defineFeatureConfig } from '../../game/features';

/**
 * T5-N09 · Switchback Pass runtime numbers (CONFIG.features.pass, live in ?debug; read at use time). Placement
 * (probability, minimum tunnel / ridge, spacing, grade) lives in CONFIG.highway.pass: the network workers need it.
 */
export const PASSCFG = defineFeatureConfig('pass', {
  /** full site (parapets, signs, galleries, nets, summit, colliders) within nearRadius m of a pass, dropped beyond dropRadius */
  nearRadius: 1800,
  dropRadius: 2600,
  /** stone parapet: block length (m; low quality doubles it), height, D01-style hit points per 10 m panel, car speed
   *  (m/s) that bursts a panel */
  blockLen: 2.5,
  parapetH: 0.7,
  parapetHp: 70,
  breakSpeed: 9,
  /** gallery roof panels / net anchors / snow slabs hit points */
  galleryHp: 1400,
  anchorHp: 260,
  slabHp: 400,
  /** falling tracker: contact with a new leg within `legWindow` s; slow-mo on the first leg change after `slowDrop` m */
  legWindow: 3,
  slowDrop: 25,
  slowScale: 0.45,
  slowS: 0.8,
  /** context buttons: ⛰ PASS within this of a pass foot on the highway (m); 🛑 CUT BRAKES within this behind a truck */
  passButtonR: 300,
  cutR: 60,
  /** random brake failure: mean seconds between failures on a descending truck while you are within failR m */
  failEvery: 240,
  failR: 1200,
  /** ambient pass trucks (kinematic crawlers) per near pass */
  trucks: 3,
  climbKmh: 25,
  descendKmh: 35,
  /** runaway: brake fraction, lateral grip (g), extra rolling drag */
  runawayBrake: 0.1,
  grip: 0.75,
  /** rocks: max alive, impact damage interval (s), settled rocks kept as static colliders on roads */
  maxRocks: 120,
  rockHitEvery: 0.1,
  maxRockColliders: 40,
  /** avalanche snow mound life (s) */
  moundLife: 120,
  /** echo: listener within echoR m of a pass; source within srcR m; impacts stronger than echoImpact */
  echoR: 2000,
  srcR: 1500,
  echoImpact: 0.35,
  echoVolume: 0.8,
});
