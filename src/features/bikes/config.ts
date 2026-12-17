import { defineFeatureConfig } from '../../game/features';

/** V06 · Motorbikes & quads: live-tunable numbers (CONFIG.features.bikes, ?debug panel). Read at use time. */
export const BIKES = defineFeatureConfig('bikes', {
  /** Upright PD on the ground (natural frequency rad/s, damping ratio) and the visual lean limit (deg). */
  upright: { freq: 11, zeta: 1, maxLeanDeg: 52 },
  /** Lateral grip the steering may ask for (m/s², ≈ tan(lean) × g) and the steer smoothing rate (1/s). */
  steer: { latAcc: 10.5, rate: 5 },
  /** Brakes (× g of deceleration): front, rear, engine braking when off the throttle. */
  brakes: { front: 1.05, rear: 0.45, engine: 0.12 },
  /** Wheelie / stoppie: target pitch (deg) = base + throttle × perThrottle (+ nitro), PD freq, loop-out angle. */
  wheelie: { base: 14, perThrottle: 36, nitro: 18, freq: 6, loopDeg: 60, stoppieBase: 12, stoppiePerBrake: 20, overBarsDeg: 52 },
  /** Air control: pitch rate (deg/s, Q backflip / E frontflip), roll rate (deg/s, A / D), angular accel (deg/s²). */
  air: { pitchRate: 360, rollRate: 180, accel: 1500, levelK: 2.2, flipDeg: 300 },
  /** Landing: clean below cleanDeg off the ground normal, ejected above ejectDeg. */
  landing: { cleanDeg: 25, ejectDeg: 35, minAir: 0.35 },
  /** Ejection: impact Δv (m/s) in one step, bail speed (km/h), launch × bike velocity + up (m/s), spin range (rad/s). */
  eject: { dv: 9, bailKmh: 15, velK: 1.05, up: 4, spinMin: 3, spinMax: 8, slowmo: 0.35, slowmoS: 1, backOnS: 2 },
  /** Riderless: seconds until it falls over, D01 hp, Δv (m/s) that blows it up. */
  riderless: { fallAfter: 1.5, hp: 60, boomDv: 14 },
  /** D01 hp while someone rides it (it takes a beating before it blows). */
  riddenHp: 420,
  /** Nitro: × acceleration, × top speed. */
  nitro: { accel: 1.45, top: 1.12 },
  /** Camera: distance, height, look-ahead, roll share of the visual lean, FOV + per m/s. */
  cam: { dist: 4.6, height: 1.55, fov: 62, fovPerMs: 0.22, roll: 0.3, ragdollDist: 7.5, sens: 0.0042 },
  /** Spawned (parked) bikes kept (phone / low: half). */
  maxSpawned: 6,
});
