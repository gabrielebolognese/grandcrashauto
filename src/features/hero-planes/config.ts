import { defineFeatureConfig } from '../../game/features';

/**
 * H05 · Hero vs planes: live config (CONFIG.features.heroPlanes, sliders in ?debug). Read at use time.
 * Slice C (PUPPET) numbers come from docs/part4/H05.md "Behaviour & numbers"; the far boost and the escalating turn
 * limit are additions (a puppet always connects, and a plane 30 km out doesn't take three minutes).
 */
export const HP = defineFeatureConfig('heroPlanes', {
  puppet: {
    /** Puppets at once (the oldest lets go for a new one). */
    max: 3,
    /** Target speed = cruise × this. */
    speedK: 1.3,
    /** m/s² toward the target speed (a parked plane is yanked up faster: see liftSpeedK). */
    accel: 14,
    /** Beyond this distance (m) the strings pull harder: the target speed grows up to farBoostMax × at 2× the distance. */
    farBoostM: 6000,
    farBoostMax: 2.2,
    /** Holds its height until the glide slope down to the aim point reaches this (deg), then dives. */
    glideDeg: 14,
    /** Turn rate limit (deg/s): far · within midM · within nearM (then it escalates, so it always connects). */
    turnFar: 6,
    turnMid: 15,
    turnNear: 30,
    midM: 2000,
    nearM: 600,
    /** Inside nearM the turn limit grows by this × itself per second spent there (no pursuit orbit, ever). */
    escalate: 0.8,
    /** Impact when the plane is this close to the aim point (m) or this high above the ground / water (m). */
    hitRadius: 25,
    groundClear: 2,
    /** While holding height: at least this high above the ground 1.5 km ahead (m). */
    minCruiseAgl: 150,
    /** A place / spot target aims at the tallest building within this radius (m), at buildingAimK of its height. */
    buildingSearch: 70,
    buildingAimK: 0.6,
    /** "puppet nearest" looks this far (m). */
    nearestRange: 60000,
    /** Seconds of shudder when the strings take it. */
    jolt: 1.3,
    /** A plane on (or near) the ground is ripped into the air: start speed ≥ cruise × this, climbing liftDeg. */
    liftSpeedK: 0.65,
    liftDeg: 24,
    /** D01 impact radius = wingspan × this (jumbo ≈ 52 m). */
    damageSpanK: 0.8,
  },
  cam: {
    /** Chase offsets in plane lengths (behind, above, to the side) and the lens (deg, 16:9 design FOV). */
    back: 2.4,
    up: 0.7,
    side: 0.9,
    fov: 58,
    /** Offset smoothing rate (1/s): the camera swings around the plane in turns. */
    swing: 2.4,
    /** Seconds (game) before impact the wide side shot cuts in. */
    sideEta: 1.5,
    sideFov: 50,
    /** Slow motion during the side shot: scale, hold (real s), ease back (real s). */
    slowScale: 0.35,
    slowHold: 1.2,
    slowOut: 0.5,
    /** Seconds (real) on the fireball before the camera goes home (or to the next puppet). */
    hold: 4,
    blendOut: 0.8,
    /** Blend in from your camera when it is closer than cutFar (m), else a straight cut. */
    blendIn: 0.6,
    cutFar: 1500,
  },
  strings: {
    /** A string is drawn up to this length (m); beyond, only the wingtip trails show the strings' pull. */
    visible: 3000,
    /** Ribbon half-width = distance to the camera × widthK (≈ 2 px), at least minWidth (m). */
    widthK: 0.0016,
    minWidth: 0.05,
    /** HDR colour multiplier (bloom picks it up). */
    glow: 2.2,
    /** Wingtip trail length (s). */
    trailS: 1.5,
    /** The snap-back after an impact (s). */
    snapS: 0.32,
  },
});
