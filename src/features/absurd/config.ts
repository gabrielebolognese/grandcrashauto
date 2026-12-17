import { defineFeatureConfig } from '../../game/features';

/** V07 · Absurd vehicles: live-tunable numbers (CONFIG.features.absurd, ?debug panel). Read at use time. */
export const ABSURD = defineFeatureConfig('absurd', {
  /** Comet Sled: rocket thrust (N), burn seconds per charge, seconds to refill an empty charge, aero lift (N per (m/s)²
   *  above liftFromKmh), CCD on above ccdKmh, the brake chute (drag ×, seconds, tears above km/h). */
  sled: { thrust: 45000, burnS: 12, refillS: 6, liftK: 0.45, liftFromKmh: 1000, chuteDragK: 12, chuteS: 4, chuteTearKmh: 900 },
  /** Sonic boom (any vehicle with the sled / jet hook): at machKmh (rearms below rearmKmh), glass sphere radius, D01 shake. */
  boom: { machKmh: 1235, rearmKmh: 1150, glassR: 250, shakeR: 60, shakeImpulse: 3, slowmo: 0.35, slowmoS: 0.7 },
  /** Ferro Thrust: jet thrust (N) at full throttle, afterburner (N), blast cone half-angle (deg), length (m), Δv at the
   *  nozzle per tick (m/s), tick (s), min throttle. */
  jet: { thrust: 18000, afterburner: 30000, coneDeg: 9, coneLen: 40, dv: 3.2, tick: 0.1, minThrottle: 0.8 },
  /** Bramble Swing: ball mass (kg), radius (m), chain links, link length (m), swing impulse (N·s per tick), D01 k. */
  ball: { mass: 4000, radius: 0.8, links: 6, linkLen: 1.15, swing: 2600, maxSwing: 22, hitK: 2, minHitSpeed: 4 },
  /** Lumo Plow: blade lift (m), crush k (× speed × √6), min speed (m/s) for a crush tick. */
  plow: { lift: 0.6, crushK: 1, minSpeed: 4, tick: 0.15 },
  /** Orbit Ball: radius, mass, restitution, torque (N·m), hop (m/s), hop cooldown, sprint ×. */
  hamster: { radius: 6, mass: 1500, restitution: 0.55, torque: 120000, hop: 9, hopEvery: 1, sprint: 1.8, maxSpin: 14 },
  /** Couch Rocket: passengers launch speed (m/s up + forward). */
  sofa: { launch: 18 },
});
