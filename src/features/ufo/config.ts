import { defineFeatureConfig } from '../../game/features';

/** Y04 · UFO mothership tunables: CONFIG.features.ufo (live in ?debug). Read at use time. */
export const UFO = defineFeatureConfig('ufo', {
  /** Disc diameter (m), thickness is fixed by the profile (60 m). */
  diameter: 420,
  /** Hover height above the ground (m) and the arrival start height (m, absolute). */
  altitude: 300,
  arriveFrom: 3000,
  arriveS: 10,
  /** Drift (m/s) on a slow loop round its anchor (radius m) and the turn rate (rad/s). */
  drift: 5,
  loopR: 140,
  spin: 0.05,
  beam: {
    /** Ground radius of the cone (m) and its emitter radius (m). */
    radius: 25,
    top: 14,
    /** Rise speed (m/s) near the ground → high up (it reels faster once off the street). */
    lift: 8,
    liftHigh: 24,
    /** Horizontal pull toward the axis (1/s) and the gentle spin (rad/s). */
    pull: 0.9,
    spin: 0.6,
    /** Max lifted bodies (desktop / phone or low). */
    cap: 10,
    capLow: 5,
    /** Seconds per target while nothing is caught, max hold while something rises, search range (m). */
    dwell: 4,
    hold: 26,
    range: 300,
    /** Sweep speed of the ground spot (m/s). */
    sweep: 45,
    /** Abducted things stored for the finale (cap). */
    store: 40,
  },
  laser: {
    /** Seconds between shots (min / max), charge and burn time (s), the sweep length (m). */
    intervalMin: 6,
    intervalMax: 10,
    charge: 1.5,
    burn: 2.5,
    sweep: 40,
    /** D01 'beam' damage per second along the line, its radius (m). */
    dps: 400,
    radius: 3,
    /** Building search radius round the ground point (m). */
    range: 380,
    /** Shots at the player's jet: within this distance (m), at most one per `planeEvery` s, D01 damage per shot. */
    planeRange: 400,
    planeEvery: 12,
    planeDamage: 900,
  },
  pods: { n: 8, hp: 800 },
  core: { hp: 3000, heroMul: 2 },
  fall: {
    /** Death fall (s), its tilt (deg), drift (m/s), the split at this fraction of the altitude. */
    seconds: 18,
    tilt: 20,
    drift: 14,
    splitAt: 0.33,
    /** Ground impact: the F01 tier radius and the D01 damage radius (m). */
    blastR: 120,
    damageR: 250,
  },
  drones: {
    /** Released when this many pods are gone; count, speed (m/s), HP each. */
    atPodsLost: 4,
    count: 6,
    speed: 55,
    hp: 120,
  },
  /** Streetlights within this radius (m) flicker while it hovers (F02 surge). */
  blackoutR: 600,
  /** Shadow decal darkness 0..1 and the boss bar. */
  shadow: 0.5,
  bossBar: true,
  sound: true,
  volume: 1,
});

export type UfoConfig = typeof UFO;
