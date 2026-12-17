import { defineFeatureConfig } from '../../game/features';

/** B21 · Giant's table tunables (CONFIG.features.table, live in ?debug). Read at use time. */
export const TC = defineFeatureConfig('table', {
  /** Furniture drawn within (m) per quality: high / medium / low. */
  view: 40000,
  viewMedium: 30000,
  viewLow: 18000,
  /** Near geometry within (m) of the camera; medium things (books, cups, dominoes, cards, toys) within `medDist`,
   *  small ones (cutlery, pencil, crumbs) within `smallDist`. */
  nearDist: 4500,
  medDist: 13000,
  smallDist: 4500,
  /** LOD refresh: camera moved (m) / turned (rad) / every n s. */
  refreshMove: 120,
  refreshTurn: 0.22,
  refresh: 0.6,
  /** Room-set rescan: focus moved (m) / every n s. */
  rescanMove: 1500,
  rescan: 3,
  /** Physics: a set within `physDist` of the focus gets its table colliders; other things within `colliderDist`
   *  (chair legs within `legDist`); dropped beyond `physDrop`. D01 handles within `dmgDist`. */
  physDist: 4200,
  physDrop: 6500,
  colliderDist: 1700,
  legDist: 950,
  dmgDist: 2800,
  /** D01 HP per thing (a jumbo at full speed ≈ 15,000; a bunker buster ≈ a few thousand). */
  hpLeg: 300000,
  hpChair: 9000,
  hpStack: 6000,
  hpLamp: 7000,
  hpClock: 14000,
  hpTeapot: 8000,
  hpTower: 12000,
  hpCup: 900,
  hpToy: 1500,
  hpDomino: 450,
  hpCards: 300,
  /** Ramming: the focus inside a domino / the cup / the card house box (+ pad m) faster than this (m/s) tips it. */
  ramSpeed: 7,
  ramPad: 12,
  /** Sound volume (× sfx volume). */
  soundVolume: 1,
});
