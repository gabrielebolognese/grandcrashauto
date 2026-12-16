import { defineFeatureConfig } from '../../game/features';

/**
 * V08 · Vehicle weapon mounts tunables: CONFIG.features.mounts (live in ?debug). Read at use time.
 * Lengths are metres on a 1.8 m wide car; hardware scales with the vehicle's width (`refWidth`, clamped).
 */
export const MCFG = defineFeatureConfig('mounts', {
  /** Hardware scale = vehicle width / refWidth, clamped to [minScale, maxScale]. */
  refWidth: 1.8,
  minScale: 0.72,
  maxScale: 3.4,
  /** Bolt-on: each new piece drops onto its mount from boltDrop m above over boltS s (bounce + clank + sparks). */
  boltS: 0.42,
  boltDrop: 0.75,
  turret: {
    /** Slew rate (deg/s), elevation limits (deg). */
    yawRate: 180,
    pitchRate: 120,
    pitchMin: -8,
    pitchMax: 55,
    /** Auto-track (Sentinel): nearest target within this many m, re-picked every `everyS` s. */
    autoRange: 160,
    autoEveryS: 0.2,
    /** Idle: the turret sweeps ± this many deg while nothing is aimed (s per sweep). */
    idleSweepDeg: 25,
    idleSweepS: 4.5,
  },
  hood: {
    /** Barrel recoil per shot (m) and its spring back (s). */
    recoil: 0.07,
    recoilS: 0.09,
  },
  dropper: {
    /** Mines leave the chute this many m behind the rear face, with the car's velocity × carry, pushed back and down. */
    carry: 0.9,
    kickBack: 3,
    kickDown: 1.5,
    /** Hatch: opens to hatchDeg in openS, closes over closeS. */
    hatchDeg: 78,
    openS: 0.06,
    closeS: 0.32,
  },
  plough: {
    /** Blade angle (deg from the ground), width over the body (m), friction of the blade collider. */
    deg: 35,
    extraWidth: 0.4,
    friction: 0.05,
    /** Launch assist: a car the blade meets gets up to this Δv (m/s) per (closing m/s) upward on top of the ramp. */
    launchK: 0.34,
    launchMax: 14,
    /** Min closing speed (m/s) for a launch; the blade's D01 hit on the other vehicle × dmgK, your front zone × selfK. */
    minClosing: 4,
    dmgK: 1.8,
    selfK: 0.3,
    /** The same vehicle is launched at most once per cooldown s. */
    cooldown: 0.8,
  },
  spikes: {
    /** A contact this close (m) to another vehicle's wheel bursts that tyre (D01 bullet 60 dp at the wheel). */
    reach: 0.6,
    dp: 60,
    /** Fleet tyre burst: grip × gripK on that wheel, a yaw kick (rad/s) for the spin-out. */
    gripK: 0.25,
    spinKick: 2.4,
    /** Front spikes impale props: they ride the bar this long (s). */
    impaleS: 2,
  },
  ai: {
    /** Armed AI vehicles (mounts.equip / `mount ai` / `mount chase`): at most this many carry hardware. */
    max: 10,
    /** They engage the player within these ranges (m): guns, pod, mines (target behind them). */
    gunRange: 110,
    podRange: 220,
    mineRange: 45,
    /** Gun bursts: on / off seconds, fire rate × rateK of the weapon's own, aim error (m at the target). */
    burstOn: 1.3,
    burstOff: 1.6,
    rateK: 0.45,
    spread: 1.6,
    /** Seconds between homing missiles (+ up to podJitter random), between mines. */
    podEvery: 5.5,
    podJitter: 3,
    mineEvery: 0.7,
    /** Chase: speed over yours far away / near (m/s), cap, give up beyond leash m. */
    chaseBoost: 14,
    chaseNear: 4,
    chaseMax: 50,
    leash: 700,
    /** Chasers spawn this far behind you (m) and this far apart. */
    spawnBack: 55,
    spawnGap: 14,
    /** Hardware is drawn within this many m of the camera. */
    drawDist: 450,
  },
  armour: {
    /** Glass ignores hits below this many dp; extra mass (kg); hp multiplier (zone damage ÷ hpK). */
    glassMin: 80,
    mass: 300,
    hpK: 2,
  },
});
