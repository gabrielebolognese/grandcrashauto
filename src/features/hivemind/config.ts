import { defineFeatureConfig } from '../../game/features';

/** T7-N03 · Hivemind tunables (CONFIG.features.hivemind, live in ?debug). Read at use time. */
export const HCFG = defineFeatureConfig('hivemind', {
  // ── flock ──
  /** Drones in the player's Hive on desktop (× quality particleScale, ≥ phoneDrones). */
  drones: 600,
  phoneDrones: 240,
  /** Hostile hive size. */
  hostileDrones: 240,
  /** Cruise / attack dive speed (m/s), steering acceleration (m/s²). */
  maxSpeed: 55,
  diveSpeed: 90,
  turnAccel: 60,
  diveAccel: 260,
  /** Boids: separation distance (m), weights. */
  sepDist: 1.5,
  sepK: 40,
  alignK: 1.2,
  /** Murmuration blob radius per √drone (m) and its breathing (1.0 → 600 drones ≈ 83 × 27 m). */
  blobPerSqrt: 1.0,
  blobWave: 0.35,
  /**
   * Flock anchor above / behind the host (m; negative = ahead). The chase camera sits 6–9 m behind and 2 m over the
   * car looking level: an anchor behind the car is behind the camera (the flock was invisible while driving). 24 m
   * ahead and 13 m up puts the murmuration in the top half of the frame, over the road ahead.
   */
  flockUp: 13,
  flockBack: -24,
  /** Escort ring radius (m) and height span above the host. */
  escortMin: 12,
  escortMax: 25,
  /** Launch: drones leaving the case per fixed step; release kick (m/s). */
  launchPerStep: 14,
  launchKick: 22,
  /** Recall: a drone within this of the case docks (m). */
  dockDist: 3,
  // ── attack ──
  /** Drone share by target kind (the flock divides by these; leftover keeps flocking). */
  share: { car: 20, truck: 40, plane: 60, heli: 30, ship: 80, building: 150, structure: 120, person: 1, animal: 3, prop: 6, creature: 60, point: 24, drone: 2 } as Record<string, number>,
  /** Seconds a building attack front takes from top to bottom; a moving target's spread. */
  frontS: 4,
  spreadS: 1.2,
  /** Staging orbit before the dive (s), radius margin (m). */
  stageS: 0.8,
  stageMargin: 14,
  /** Detonation: within this of the aim point (m) = air burst. */
  burstDist: 1.8,
  /** Dive rays per fixed step (staggered: every drone every 2nd step). */
  raysPerStep: 300,
  /** Seconds a spent drone takes to come back (god mode: infinite ammo). */
  respawnS: 30,
  // ── damage ──
  /** One drone: D01 blast radius (m), Δv at the centre (m/s), damage points. Coalesced hits grow by ∛n. */
  radius: 2.2,
  dv: 4.5,
  dp: 55,
  /** Hits within this (m) in one step merge into one apply; at most `appliesPerStep` applies. */
  mergeDist: 1.5,
  appliesPerStep: 24,
  /** F01 blasts (fireball + boom) per step; the rest are pooled flashes. */
  blastsPerStep: 2,
  /** Sky-plane part energy per drone (P03 part HP ≈ 100 × part × size). */
  skyEnergy: 38,
  /** People: launch speed (m/s). */
  personLaunch: 14,
  // ── escort ──
  /** Rounds within this (m) of you, flying your way, get drones; homing at YOU (SAMs, dogfight AAMs): the threat range. */
  interceptRange: 300,
  interceptDrones: 3,
  interceptRangeThreat: 1500,
  interceptDronesThreat: 6,
  /** Drone proximity fuse (m) on top of the round's own step travel (a 640 m/s SAM moves 11 m per step). */
  interceptFuse: 4,
  // ── lift ──
  /** People: grab radius round the aim point (m), at most this many at once, drones per person, pin rate (1/s) / max speed. */
  liftPeopleR: 4.5,
  liftPeopleMax: 6,
  liftPeopleDrones: 14,
  liftPeopleRate: 2.4,
  liftPeopleMaxV: 34,
  /** kg per drone (3 t per 100), lift height above the start (m), lift PD (1/s). */
  liftKgPerDrone: 30,
  liftHeight: 32,
  liftOmega: 2.2,
  throwSpeed: 48,
  // ── show ──
  /** Formation width (m; text × showTextScale). */
  showWidth: 200,
  showTextScale: 1.5,
  /**
   * Self-framing (N03-c, worked out on paper from the 62° chase FOV): the show sits on the camera's horizontal view
   * line, at least showAhead and at most showMaxDist away, as wide as showFit of the frame, its bottom ≥ showElev°
   * above the horizon and its top showTopMargin° under the frame's top edge (live pitch: a chase cam's top edge is
   * ≈ +22°, so a 200 m heart lands ≈ 600 m out), never lower than showClear over the ground (over a point: its
   * bottom showClear above the ground / the roof).
   */
  showAhead: 180,
  showMaxDist: 900,
  showFit: 0.55,
  showElev: 3,
  showTopMargin: 4,
  showClear: 35,
  /** Drones racing out to a far slot go up to this × maxSpeed (then settle at kp). */
  formTransit: 2.2,
  /** Light size (m) by day / night, and the minimum on-screen size in CSS pixels (phone screens stay readable). */
  lightDay: 0.45,
  lightNight: 1.6,
  lightMinPx: 4,
  /** Galaxy spin (rad/s). */
  galaxySpin: 0.25,
  /** Globe spin about the vertical (rad/s). */
  sphereSpin: 0.2,
  // ── render ──
  /** Bodies drawn as meshes within this (m) of the camera, at most nearCap. */
  nearDist: 60,
  nearCap: 160,
  // ── hostile ──
  hostileWaveS: 3,
  hostileWave: 16,
  /** A shot passing within this (m) of a hostile drone kills it. */
  shotRadius: 1.6,
});
