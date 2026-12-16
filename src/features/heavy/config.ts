import { defineFeatureConfig } from '../../game/features';

/** V04 · Heavy machines: live-tunable numbers (CONFIG.features.heavy, ?debug panel). Read at use time. */
export const HEAVY = defineFeatureConfig('heavy', {
  /** Skid-steer drive servo per machine: top speed (km/h), reverse share, accel / brake (m/s²), pivot turn (deg/s),
   * angular accel (deg/s²), turn share kept at top speed, grip (× g) along and across the tracks, boost × top. */
  drive: {
    tank: { top: 70, reverse: 0.45, accel: 2.6, brake: 7, coast: 1.6, turn: 44, turnAccel: 110, turnAtTop: 0.4, grip: 0.95, side: 0.85, boost: 1.3 },
    dozer: { top: 18, reverse: 0.7, accel: 1.6, brake: 5, coast: 2.2, turn: 34, turnAccel: 90, turnAtTop: 0.6, grip: 1.1, side: 1.0, boost: 1.4 },
    excavator: { top: 12, reverse: 0.8, accel: 1.2, brake: 4, coast: 2.0, turn: 28, turnAccel: 70, turnAtTop: 0.7, grip: 1.0, side: 0.95, boost: 1.5 },
    tractor: { top: 45, reverse: 0.4, accel: 2.4, brake: 6, coast: 1.2, turn: 38, turnAccel: 120, turnAtTop: 0.35, grip: 0.9, side: 0.8, boost: 1.25 },
  } as Record<string, { top: number; reverse: number; accel: number; brake: number; coast: number; turn: number; turnAccel: number; turnAtTop: number; grip: number; side: number; boost: number }>,
  /** Turret: yaw rate (deg/s), gun elevation rate (deg/s), limits (deg). */
  turret: { yawRate: 40, pitchRate: 22, minPitch: -8, maxPitch: 25 },
  /** Cannon: muzzle speed (m/s), gravity ×, life (s), blast radius / impulse, buildings it punches through, dp at the
   * entry / along the tunnel / at the exit, speed kept per building, recoil (m/s), muzzle blast radius / impulse. */
  cannon: {
    speed: 900, gravity: 1, life: 5, radius: 10, impulse: 25, pens: 2, entryDp: 160, tunnelDp: 70, exitDp: 120,
    keep: 0.6, recoil: 0.6, muzzleRadius: 4, muzzleImpulse: 7, reload: 3, streak: 26,
  },
  /** Wheel / track crush: minimum load (t) on a vehicle, dp, push down (m/s) for props' parked cars. */
  crush: { minLoadT: 8, dp: 400, propDown: 6, cooldown: 0.5 },
  /** Behemoth landing quake: vertical speed (m/s) that triggers it, radius (m), impulse. */
  quake: { minSpeed: 12, radius: 40, impulse: 6 },
  /** Camera: distance × machine length, height, look sensitivity, sight FOV (deg), recentre delay (s). */
  cam: { distK: 1.45, distMin: 11, height: 0.55, sens: 0.0042, fov: 60, sightFov: 20, recentre: 2.5 },
  /** Up to this many spawned machines kept (phone: half). */
  maxSpawned: 4,
});
