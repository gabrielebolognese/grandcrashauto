import { defineFeatureConfig } from '../../game/features';

/** V07 · Absurd vehicles: live-tunable numbers (CONFIG.features.absurd, ?debug panel). Read at use time. */
export const ABSURD = defineFeatureConfig('absurd', {
  /** Comet Sled: rocket thrust (N), burn seconds per charge, seconds to refill an empty charge, aero lift (N per (m/s)²
   *  above liftFromKmh), the brake chute (drag ×, seconds, tears above km/h). V07-b: 60 kN (was 45) against drag solved
   *  for 1,450 km/h → Mach 1 in ≈ 7 s from a standstill (≈ 1.4 km of road) instead of ≈ 10 s at the edge of the burn. */
  sled: { thrust: 60000, burnS: 12, refillS: 6, liftK: 0.45, liftFromKmh: 1100, chuteDragK: 12, chuteS: 4, chuteTearKmh: 900 },
  /** Sonic boom (any vehicle with the sled / jet hook): at machKmh (rearms below rearmKmh), glass sphere radius, D01 shake. */
  boom: { machKmh: 1235, rearmKmh: 1150, glassR: 250, shakeR: 60, shakeImpulse: 3, slowmo: 0.35, slowmoS: 0.7 },
  /** Ferro Thrust: jet thrust (N) at full throttle, afterburner (N), blast cone half-angle (deg), length (m), Δv at the
   *  nozzle per tick (m/s), tick (s), min throttle; the wind it drags bodies toward (m/s at full power), the share of
   *  the gap closed per tick, the lift share, the mass above which pushes shrink (kg), the people-throw speed (m/s).
   *  V07-b: a wider, longer cone (11° × 48 m), heavy 9 t (vans and buses slide too), a 0.45 s opening SLAM on V. */
  jet: {
    thrust: 18000, afterburner: 30000, coneDeg: 11, coneLen: 48, dv: 3.6, tick: 0.1, minThrottle: 0.8,
    wind: 64, share: 0.4, lift: 0.26, heavy: 9000, people: 24, slamDv: 9,
  },
  /** Bramble Swing: ball mass (kg), radius (m), chain links, link length (m), swing impulse (N·s per tick), D01 k.
   *  V07-b chain stability: links 700 kg (ball : link 5.7 : 1, was 11 : 1), extra solver iterations, link damping,
   *  the ball's speed capped while hung (maxHungSpeed), a blown-apart chain (a link > snapK × linkLen off) re-hangs. */
  ball: {
    mass: 4000, radius: 0.8, links: 6, linkLen: 1.15, swing: 2600, maxSwing: 22, hitK: 2, minHitSpeed: 4,
    linkMass: 700, solverIters: 4, linkDamping: 0.15, maxHungSpeed: 34, snapK: 2.5,
  },
  /** Lumo Plow: blade lift (m), crush k (× speed × √6), min speed (m/s) for a crush tick. */
  plow: { lift: 0.6, crushK: 1, minSpeed: 4, tick: 0.15 },
  /** Orbit Ball: radius, mass, restitution, torque (N·m), hop (m/s), hop cooldown, sprint ×. */
  hamster: { radius: 6, mass: 1500, restitution: 0.55, torque: 120000, hop: 9, hopEvery: 1, sprint: 1.8, maxSpin: 14 },
  /** V07-b free Orbit Balls (spawn absurd.ball, `absurd balls`): mass, damping, hp (bullets / blasts pop them),
   *  life (s), removed beyond farM. Radius / restitution = hamster's. */
  free: { mass: 1500, linDamp: 0.03, angDamp: 0.06, hp: 70, lifeS: 180, farM: 900 },
  /** Couch Rocket: passengers launch speed (m/s up + forward); arm waving: hello below helloKmh, wild above wildKmh. */
  sofa: { launch: 18, helloKmh: 25, wildKmh: 70 },
});
