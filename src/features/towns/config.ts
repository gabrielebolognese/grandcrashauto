import { defineFeatureConfig } from '../../game/features';

/** S05 · Towns & villages (CONFIG.features.towns, live in ?debug). Read at use time. */
export const TOWNS = defineFeatureConfig('towns', {
  /** Towns are built within this radius of the focus (m, per quality) and dropped beyond 1.3×. Low: villages only
   *  within `lowVillages`. Also capped at 0.55 × camera.far (nothing drawn past the squashed terrain). */
  view: { low: 1800, medium: 2400, high: 3000 },
  lowVillages: 1500,
  /** Low quality: at most this many buildings of a town are drawn (nearest the centre first). */
  lowMaxBuildings: 40,
  /** The lattice is scanned this far for the `towns` list / places / map (m). */
  scan: 7000,
  /** Fixed building colliders within this distance (m) (+ 60 m hysteresis). */
  physics: 500,
  /** People on the square / at the diner / gas station within this distance (m; low quality 300). */
  ambient: 900,
  /** ASK-T8 (C04): static crowd areas (square + busy shop fronts) registered within this distance (m, low quality
   *  ×0.5, +150 m hysteresis); people per m² on the square / on a shop front's sidewalk (0 = off). */
  crowds: { radius: 1300, plaza: 0.09, street: 1.3 },
  /** ASK-T6 (Y06): every town gets a construction site (wrecking-ball crawler + tower crane) on a free flat lot,
   *  built within this distance of the focus (m; low quality `low`) and removed 300 m beyond. */
  cranes: { on: true, radius: 1400, low: 700 },
  /** ctx.tasks slice budget (ms) normal / behind a fade. */
  budgetMs: 1.6,
  budgetFadeMs: 6,
  /** Wait this long (s) for the highway streamer to route a town's road before routing it ourselves (sliced). */
  routeWait: 2.5,
  /** Water tower: leg hit points, tank mass (kg, 300 m³ of water + steel), flood front speed (m/s), reach along the
   *  street (m), push (m/s added to cars / props in the front), seconds. */
  tower: { legHp: 240, tankMass: 330000, floodSpeed: 16, floodReach: 260, push: 13, seconds: 6 },
});
