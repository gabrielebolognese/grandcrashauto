import { defineFeatureConfig } from '../../game/features';

/**
 * C07 · skydive tuning: CONFIG.features.skydive (live in ?debug). Read at use time.
 * Freefall: belly terminal ≈ √(g / drag) = 52 m/s (drag 0.0036), head-down dive (× 0.45) ≈ 78 m/s.
 * Wingsuit: point-mass glider, lift / drag coefficients per V² (best L/D 2.5 at 50 m/s, see Skydive.ts).
 */
export const SKY = defineFeatureConfig('skydive', {
  freefall: {
    drag: 0.0036, // per m (a = drag · v²): belly terminal 52 m/s
    diveDrag: 0.45, // × drag head down (Shift): ≈ 78 m/s
    trackAccel: 6, // m/s² of body-flight steering
    trackFwd: 22, // m/s max forward tracking (W)
    trackSide: 11, // m/s sideways / back
    flailS: 2, // s of tumbling after a violent exit (> flailSpeed m/s relative wind)
    flailSpeed: 38,
    thinAir: 15000, // m: no drag above this (space jump: ~540 m/s from 30 km), e^(−h/8,500) air below, full drag below 3 km
    thinAirFade: 2500, // m below thinAir over which the drag fades in
    maxDragG: 4, // × g: cap of the drag braking (a space jump slows from ~540 m/s in ~10 s, crossing Mach 1 near 12 km)
  },
  wingsuit: {
    openS: 0.6,
    cl0: 0.00364, // lift per V² at best glide (50 m/s, L/D 2.5)
    cd0: 0.000728, // parasitic, induced k below: L/D max = 1 / (2 √(cd0 · k)) = 2.5
    k: 54.9,
    pitchRange: 0.55, // ± share of cl0 from W / S
    bankMax: 50, // deg
    bankRate: 2.2, // rad/s
    stall: 28, // m/s: below this for stallS → freefall
    stallS: 0.6,
    maxG: 3, // lift cap (× g)
    proxRange: 30, // m: proximity effects below this at > proxSpeed
    proxSpeed: 45,
    passDist: 10, // m: a close pass
    missileSpeed: 50, // m/s: human missile threshold
  },
  canopy: {
    deployS: 1.2,
    snatchG: 3.2,
    fwd: 10, // m/s
    sink: 5.5,
    brakeFwd: 3,
    brakeSink: 4,
    frontFwd: 13, // W: front risers
    frontSink: 7.5,
    turnRate: 60, // deg/s
    turnSink: 2.5, // extra sink at full turn
    flareAgl: 8,
    flareSink: 1.3,
    soft: 3.2, // touch-down below this = on the feet
    lineLen: 6.8,
    span: 9,
    chord: 3.6,
    cutDespawnS: 10,
  },
  formation: {
    max: 8,
    ringR: 3.2,
    breakAgl: 900,
    spin: 0.1, // rad/s
  },
  camera: { freefall: 4, wingsuit: 6, canopy: 8, fov: 70, fovWing: 92 },
  windLevel: 0.6,
  streaks: 48,
});

export type SkyConfig = typeof SKY;
