import { defineFeatureConfig } from '../../game/features';

/** S10 tunables (CONFIG.features.themepark, live in ?debug). Read at use time. */
export const PARK = defineFeatureConfig('themepark', {
  /** Build radius (m, focus → site centre); low quality × lowMul. */
  view: 3800,
  lowMul: 0.7,
  /** Colliders (floor, stalls, station, supports, ride bodies) within this distance of the park centre (+ hysteresis). */
  physRadius: 700,
  physHysteresis: 150,
  /** Coaster: chain speed (m/s), friction μ, station dwell (s), track piece hp, support hp, train hp (a hit ≥ this derails). */
  chain: 4,
  friction: 0.02,
  dwell: 7,
  pieceHp: 400,
  supportHp: 260,
  trainHp: 300,
  carMass: 1200,
  /** A fresh train rolls out of the station this long after a derail (s). */
  relaunch: 30,
  /** Riders flung as ragdolls per derail (24 max), low quality cap. */
  riders: 24,
  ridersLow: 8,
  /** Ferris wheel: rotation (rad/s), hub hp, leg hp, the roll (initial speed m/s, max duration s, rolling resistance m/s²). */
  wheelSpin: 0.05,
  hubHp: 1500,
  legHp: 900,
  rollSpeed: 15,
  rollMax: 60,
  rollDrag: 0.12,
  /** Gondolas detach on a hard bump with this chance each; crush damage along the path (radius m, every s). */
  gondolaDrop: 0.3,
  crushEvery: 0.15,
  /** Freeze the rolling wheel beyond this distance from the focus (m). */
  rollFreeze: 900,
  /** Drop tower: rise (s), hold (s), free fall (s), brake distance (m), rest (s), section hp. */
  towerRise: 12,
  towerHold: 3,
  towerFall: 3.5,
  towerBrake: 20,
  towerRest: 6,
  towerHp: 700,
  /** Mascots: density (kg/m³), buoyancy (× weight), linear damping, tether stiffness (N/m per tether), tether hp. */
  mascotDensity: 8,
  buoyancy: 1.05,
  damping: 1.5,
  tetherK: 4000,
  tetherHp: 60,
  mascotHp: 40,
  /** Deflate: seconds, random thrust (m/s²); a free mascot despawns above this altitude (m over the park). */
  deflateS: 4,
  thrust: 20,
  despawnAlt: 1000,
  /** Carousel spin (rad/s) normal / when the mascot lands on it; horses fly off above this spin. */
  carouselSpin: 0.45,
  carouselMad: 4.2,
  flingSpin: 3,
  /** Sounds (screams, calliope, balloon squeal, metal). */
  sound: true,
  volume: 0.8,
  /** Visitors (C04 crowd area density per 100 m², 0 = off). */
  crowdDensity: 1.2,
});
