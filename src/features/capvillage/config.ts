import { defineFeatureConfig } from '../../game/features';

/** B12-b · Cap-top village + spore research station (CONFIG.features.capvillage, live in ?debug). Read at use time. */
export const CFG = defineFeatureConfig('capvillage', {
  /** Parasols of this height (m) can carry a village; a parasol qualifies when its seeded hash < `share`. */
  minH: 215,
  maxH: 320,
  share: 0.4,
  /** The nearest village is built within `buildR` m of you and dropped beyond `dropR` m. */
  buildR: 2600,
  dropR: 3300,
  /** Huts: 6..10, HP each (D01), how far from the cap centre (× cap radius). */
  hutsMin: 6,
  hutsMax: 10,
  hutHp: 260,
  ringIn: 0.26,
  ringOut: 0.5,
  /** The wooden deck (× cap radius): no trampoline on it, so cars and planes can stop in the village. */
  deck: 0.58,
  /** Fell: huts skid toward the rim at `slideAcc` m/s² for `slideMin..slideMax` s (downhill first), then go. */
  slideAcc: 7,
  slideMin: 0.35,
  slideMax: 1.6,
  /** Push off the rim (m/s along the fall) and the spin (rad/s). */
  push: 12,
  spin: 1.6,
  /** Wreck huts collide with the world only below this height above the ground (they fall past the cap). */
  worldAgl: 45,
  /** Wrecks turn into rubble piles after this many s. */
  wreckLife: 35,
  /** Spore Lift: the vent's trigger radius (m), the apex above the deck (m, raised until the rim is cleared). */
  liftR: 6.5,
  liftApex: 14,
  liftClear: 22,
  /** Soft catch: a launched car falling faster than this (m/s) within `catchH` m of the deck is slowed to `catchV`. */
  catchV: 7,
  catchH: 10,
  /** Station: lab HP, tank HP. */
  labHp: 900,
  tankHp: 90,
});
