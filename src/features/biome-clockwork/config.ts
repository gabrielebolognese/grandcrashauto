import { defineFeatureConfig } from '../../game/features';

/** B20 · Clockwork plains tunables (CONFIG.features.clockwork, live in ?debug). Read at use time. */
export const CC = defineFeatureConfig('clockwork', {
  /** God slider (World → Gear speed): every mechanism's clock runs × this (0 = frozen, 3 = triple). */
  gearSpeed: 1,
  /** Big things (cogwheels, clock towers, pendulum gates, landmarks) drawn within (m) per quality. */
  view: 10000,
  viewMedium: 7500,
  viewLow: 4500,
  /** Medium things (turntables, pistons, drawbridges) within (m); small ones (lamps, signals, vents, hands). */
  midView: 5000,
  smallView: 2200,
  /** Near geometry within (m). */
  nearDist: 1400,
  /** Kinematic bodies + colliders within (m) of the focus (low quality: physDistLow) and at most maxBodies. */
  physDist: 1000,
  physDistLow: 500,
  maxBodies: 30,
  /** Rescan the lattice when the camera moved (m) / every n s; refresh LOD every n s or after moving (m). */
  rescanMove: 1500,
  rescan: 5,
  refresh: 0.35,
  refreshMove: 100,
  /** Turntable riding: bodies slower than rideSlip (m/s) relative to the disc are eased to its surface velocity at
   *  rideGrip (1/s). */
  rideSlip: 6,
  rideGrip: 3,
  /** Crush rule (D01 apply): radius (m), impulse. */
  crushRadius: 4,
  crushImpulse: 6e5,
  /** Pendulum bob hits: D01 impulse per m/s of bob speed. */
  bobImpulse: 9000,
  /** Overclock: reach (m), speed multiplier, ramp (s), run time before the cascade (s), cascade length (s). */
  overclockRadius: 5000,
  overclockMul: 3,
  overclockRamp: 3,
  overclockTime: 30,
  cascade: 5,
  /** Failure: share of gears that shed teeth, teeth debris cap, rolling wheel time (s) and speed (m/s). */
  shedShare: 0.3,
  teethCap: 40,
  rollTime: 60,
  rollSpeed: 24,
  /** Clock tower D01 hp (a 300 m tower; scaled by height), handles within 2.5 km. A medium blast ≈ 240 dp. */
  towerHp: 2600,
  /** Weapons vs mechanisms within breakDist (m): gear (× size), piston press, pendulum rod hp. */
  breakDist: 1400,
  gearHp: 900,
  pistonHp: 700,
  pendulumHp: 520,
  /** Steam vents within (m) of the camera (not on low), puff every 3–8 s. */
  ventDist: 900,
  /** The strike of twelve at 12:00 / 00:00. */
  strike: true,
  soundVolume: 0.8,
});
