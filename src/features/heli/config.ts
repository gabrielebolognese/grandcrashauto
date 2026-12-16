import { defineFeatureConfig } from '../../game/features';
import type { HeliSpec, HeliTypeId } from './types';

/** P05 · helicopter numbers (docs/part4/P05.md "Behaviour & numbers"). */
export const HELI_SPECS: Record<HeliTypeId, HeliSpec> = {
  mantis: {
    name: 'Mantis AH-6', kind: 'attack helicopter', icon: '🚁', mass: 5500, rotorD: 14.6,
    topKmh: 300, cruiseKmh: 240, dashKmh: 340, maxPitchDeg: 30, maxRollDeg: 40, yawRateDeg: 90, climb: 12, descend: 10, blastR: 12,
    hp: { mainRotor: 60, tailRotor: 40, tailBoom: 120, cabin: 200, engine: 100, stub: 60 }, rotorHz: 4.8,
  },
  atlas: {
    name: 'Atlas CH-9', kind: 'twin-rotor heavy transport', icon: '🚁', mass: 15000, rotorD: 18,
    topKmh: 270, cruiseKmh: 220, dashKmh: 300, maxPitchDeg: 20, maxRollDeg: 25, yawRateDeg: 45, climb: 8, descend: 7, blastR: 20,
    hp: { mainRotor: 90, tailRotor: 90, tailBoom: 200, cabin: 320, engine: 160, stub: 60 }, rotorHz: 3.6,
  },
  skyline: {
    name: 'Skyline 4', kind: 'news helicopter', icon: '📺', mass: 1600, rotorD: 10,
    topKmh: 230, cruiseKmh: 180, dashKmh: 260, maxPitchDeg: 28, maxRollDeg: 35, yawRateDeg: 80, climb: 11, descend: 9, blastR: 8,
    hp: { mainRotor: 45, tailRotor: 30, tailBoom: 80, cabin: 120, engine: 70, stub: 40 }, rotorHz: 6.6,
  },
};

/** Live tunables: CONFIG.features.heli (read at use time). */
export const HELI_CFG = defineFeatureConfig('heli', {
  /** hover hold + drift cancel + landing flare (off = raw collective lever) */
  assist: true,
  /** lift = m·|g|·(liftBase + liftGain·c)·rpm */
  liftBase: 0.15,
  liftGain: 1.7,
  groundEffect: 0.15,
  translationalLift: 0.1,
  /** attitude PD: natural frequency (rad/s) and damping ratio (ζ 0.8, settle ≈ 1.2 s) */
  attOmega: 4.2,
  attZeta: 0.8,
  /** yaw-rate tracking gain (1/s) */
  yawGain: 5,
  /** heading follows the flight path above this speed (m/s) with no yaw input */
  yawFollowSpeed: 15,
  yawFollowGain: 1.6,
  /** vertical speed tracking (1/s) and the altitude hold gain (1/s) */
  vzGain: 2.2,
  altGain: 0.8,
  /** collective input overrides the altitude hold this long after release (s) */
  holdDelayS: 1,
  /** drift cancel (stick centred): target tilt per m/s, stronger below `driftSlow` */
  driftK: 0.035,
  driftKSlow: 0.09,
  driftSlow: 8,
  /** extra arcade push along the cyclic (m/s²), fading out at top speed */
  cyclicAccel: 9,
  /** dash: seconds, cooldown, extra push (m/s²) */
  dashS: 3,
  dashCooldownS: 4,
  dashAccel: 12,
  /** lateral / vertical drag × the forward drag */
  dragSide: 2.2,
  /** terminal fall speed with no lift (m/s) */
  fallTerminal: 38,
  /** rotor spool time (s) to 100 % on the ground; engine-out rpm time constant (s) */
  spoolS: 3,
  engineOutTau: 6,
  /** autorotation: rpm gained per m/s of descent through the disc */
  autorotK: 0.05,
  /** spin-out: yaw rate (rad/s) reached in rampS, controls × */
  spinRate: 4,
  spinRampS: 1.5,
  spinControl: 0.3,
  /** crash: vertical touchdown (m/s) on the skids, any impact Δv (m/s) */
  crashTouchdown: 6,
  crashImpact: 18,
  /** blade strike: rays per main rotor, rpm share needed to shear */
  strikeRays: 8,
  strikeRpm: 0.5,
  /** flying blades: launch × tip speed, spin (rad/s), slicing seconds, mass (kg), life (s) */
  bladeLaunch: 0.4,
  bladeSpin: 30,
  bladeSliceS: 2,
  bladeMass: 60,
  bladeLifeS: 9,
  /** a blade's cut: D01 impact (radius m, Δv m/s, damage points) */
  sliceRadius: 1.5,
  sliceImpulse: 22,
  sliceDamage: 320,
  /** downwash: within 1.5 rotor diameters of the ground; every dustEvery s; prop / people shove (Δv m/s at full collective) */
  downwashDiam: 1.5,
  dustEvery: 0.15,
  downwashShove: 5,
  /** pilotless helis kept (spawned + left behind); the oldest goes first */
  maxOthers: 4,
  /** F boarding reach (m) on foot / by car */
  boardFoot: 9,
  boardCar: 14,
  /** wreck burns this long (s) */
  wreckBurnS: 30,
  /** HUD text refresh (Hz) */
  hudHz: 10,
});
