import { defineFeatureConfig } from '../../game/features';

/** T5-N02 · Vertigo + parking decks (CONFIG.features.parking, live in ?debug). Read at use time. */
export const PARKING = defineFeatureConfig('parking', {
  /** Parked-car fill (share of the bays): Vertigo / town decks. */
  fillVertigo: 0.93,
  fillTown: [0.7, 0.9] as [number, number],
  /** Car pool capacity (instances, every deck shares it) desktop / phone. */
  capacity: { desktop: 1700, phone: 700 },
  /** Detailed car models within this distance of the camera (m), else the low silhouette. */
  nearCars: { desktop: 42, phone: 22 },
  /** The 60-tri silhouette within this distance (m), the 28-tri box beyond. */
  midCars: { desktop: 140, phone: 60 },
  /** Static colliders exist within this distance of a deck (m, + 150 m hysteresis). */
  colliderR: 520,
  /** Town decks are built within this distance (m, hysteresis + 300). */
  townR: 1600,
  /** D03: ring (columns of one side of one floor) hp, stage delay (s). */
  ringHp: 1400,
  stageDelay: [0.3, 1.2] as [number, number],
  /** The pour: slide friction, live promoted bodies desktop / phone, promotion radius (m from the player). */
  friction: 0.35,
  live: { desktop: 40, phone: 16 },
  promoteR: 320,
  /** Car mass (kg) and bounce of the analytic cars. */
  carMass: 1350,
  bounce: 0.28,
  /** Pancaked floors: share of their cars that burn. */
  burnShare: 0.1,
  /** Rail sections break when a car hits them faster than this (m/s). */
  railBreak: 8,
  /** Alarm wave: floors per second, duration (s), trigger radius (m), crash into a column (m/s). */
  alarm: { speed: 15, duration: 20, radius: 300, crash: 10, voices: 6, volume: 0.55 },
  /** Elevator: slow speed, cruise speed, slow phase (s), accel / decel (m/s²), dwell to start (s), speed to count as stopped. */
  lift: { slow: 2.4, fast: 6, slowFor: 3, accel: 1.6, decel: 1.4, dwell: 0.8, still: 1.5 },
  /** Roof ski jump: catapult target speed (m/s) + accel, aim assist accel cap (m/s²) and its time (s). */
  jump: { speed: 44, accel: 26, assist: 7, assistS: 7 },
  sound: true,
  volume: 0.8,
});
