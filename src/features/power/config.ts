import { defineFeatureConfig } from '../../game/features';

/** S11 tunables (CONFIG.features.power, live in ?debug). Read at use time. */
export const POWER = defineFeatureConfig('power', {
  /** Proxy radius around the focus (m; quality low uses proxyRLow) and caps. */
  proxyR: 600,
  proxyRLow: 400,
  maxTurbines: 60,
  maxPylons: 80,
  scanEvery: 0.4,
  /** Break thresholds (accumulated D01 dp); impacts count × impactMul (a car at ~95 km/h drops a pylon). */
  pylonHp: 600,
  turbineHp: 900,
  impactMul: 5,
  /** Rotor: spin (rad/s), blade mass (kg), launch boost × the tangential speed, outward / up kick (m/s). */
  omega: 1.6,
  bladeMass: 6000,
  bladeBoost: 1.5,
  bladeOut: 10,
  bladeUp: 9,
  /** Blades cut while faster than this (m/s): a D01 impact every `bladeTick` s around the blade. */
  bladeCutSpeed: 15,
  bladeTick: 0.12,
  bladeCutR: 7,
  /** Quality low: no CCD, launch speed capped. */
  lowSpeedCap: 30,
  /** Dynamic wreck bodies alive at once (nacelles + blades), settle → static. */
  maxBodies: 24,
  settleS: 2.5,
  bodyLife: 45,
  /** Domino: chance a cable drags the next pylon, delay range (s), max pylons each way. */
  dominoP: 0.75,
  dominoMin: 0.5,
  dominoMax: 1.0,
  dominoReach: 10,
  /** Snapped cable: electric D01 at both ends. */
  snapR: 6,
  snapImpulse: 25,
  /** Whipping ropes (verlet, 8 points): max, life once both ends are free (s). */
  ropes: 16,
  ropeLife: 25,
  /** A dead line darkens the nearest loaded town within this distance of its pylons (m). */
  townReach: 7000,
  /** Plane through the rotor disc: min speed (m/s). */
  clipSpeed: 25,
  sound: true,
  volume: 0.9,
});
