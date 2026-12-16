import { defineFeatureConfig } from '../../game/features';

/** X06 doomsday tunables: CONFIG.features.doomsday (live in ?debug). Read at use time. */
export const DCFG = defineFeatureConfig('doomsday', {
  /** The full nuke (silo, nukeBomb, `doomsday nuke`): CONFIG.missiles.nuke has fireball / skyRadius / groundRadius. */
  nuke: {
    /** Buildings inside this radius (m) take a second, full-destruction apply (D01 falloff does the 400–1,200 m band). */
    fullRadius: 400,
    /** D01 Δv (m/s) at the centre of the fireball apply. */
    impulse: 80,
    /** Fallback shock annuli (no F02): one every `annulus` m, racing at `ringSpeed` m/s, `annuli` of them. */
    annulus: 85,
    annuli: 12,
    ringSpeed: 340,
    /** Sky planes broken within this radius (m) at d / 340 s (CONFIG.missiles.nuke.skyRadius when 0). */
    skyRadius: 0,
    /** EMP: radius (m) and seconds. */
    empRadius: 3000,
    empS: 20,
    /** D05 fires: `fires` on a ring of `fireRing` m, each `fireR` m, lit as the shock front passes. */
    fires: 12,
    fireRing: 1000,
    fireR: 40,
    /** Mushroom: top height (m), seconds to climb there, seconds it stays (then fades over `fadeS`). */
    mushroomTop: 6000,
    mushroomRiseS: 40,
    mushroomLife: 300,
    /** Sky flash peak (W07 env.addFlash, day and night) and its decay (s). */
    skyFlash: 1.4,
    skyFlashDecay: 1.4,
    /** Slow-mo beat at the flash when the camera is this close (m): scale, real seconds. */
    slowNear: 6000,
    slowScale: 0.35,
    slowS: 1.6,
  },
  /** The handheld Sunbreaker: a smaller nuke. */
  sunbreaker: {
    fireball: 90,
    groundRadius: 280,
    /** F02 ring reach (m). */
    ringReach: 1200,
    skyRadius: 700,
    empRadius: 1200,
    empS: 12,
    fires: 6,
    fireRing: 400,
    fireR: 25,
    mushroomTop: 2600,
    mushroomRiseS: 26,
    mushroomLife: 200,
    impulse: 55,
    fullRadius: 160,
    /** Launch: horizontal speed (m/s) at least, flight time at most (s) (a far aim point flies faster), range (m). */
    speed: 90,
    maxFlightS: 8,
    range: 3500,
  },
  /** The nuke bomb (jets / bomber, dropped from the belly). */
  nukeBomb: {
    /** Drag (1/s) of the falling bomb: it lags behind the jet. */
    drag: 0.06,
  },
  /** Mushroom look. */
  mushroom: {
    /** Puffs per mushroom by quality (stem, cap, skirt, collar share them). */
    puffs: { low: 110, medium: 170, high: 230 } as Record<string, number>,
    /** Live mushrooms (the oldest goes). */
    max: 4,
    /** Haze length (m) of the mushroom's own aerial perspective (× fog density). */
    hazeL: 30000,
    /** Drift with the wind (m/s) once it stops climbing. */
    drift: 4,
  },
  /** EMP look. */
  emp: {
    /** Seconds the player car's engine dies (V-series stall). */
    engineS: 5,
    /** HUD static strength 0..1 at the centre / at the edge. */
    staticMax: 0.85,
    staticMin: 0.25,
    /** Seconds the static takes to fade at the end. */
    fadeS: 2.5,
  },
  /** Orbital laser (Slice B). */
  laser: {
    seconds: 6,
    /** Spot speed limit (m/s) while steered by the crosshair. */
    speed: 60,
    /** Beam radius (m) on the ground (20 m wide). */
    width: 20,
    /** D01 beam capsule every `tick` s: radius, Δv, damage points. */
    tick: 0.1,
    radius: 12,
    impulse: 9,
    dp: 900,
    /** Vertical capsule down the column (towers): length (m) every `colTick` s. */
    colLen: 260,
    colTick: 0.2,
    /** Trench decals: one every `decalStep` m, `decalLen` m long, live `decalLife` s (glow → black), cap. */
    decalStep: 5,
    decalLen: 9,
    decalLife: 60,
    decalCap: 400,
    /** A drawn / commanded path runs at least this long (s) and at most `pathMaxS`. */
    pathMinS: 6,
    pathMaxS: 14,
  },
  /** Black-hole bomb (Slice B). */
  blackHole: {
    spinUpS: 2,
    suckS: 6,
    radius: 250,
    /** Pull acceleration ramp (m/s²) over the suction, tangential share. */
    k0: 2,
    k1: 40,
    swirl: 0.3,
    /** Swallowed inside this radius (m); bodies queried at most `maxBodies`, every `tick` s. */
    swallowR: 8,
    maxBodies: 150,
    tick: 0.1,
    /** Sky planes within this radius and below this AGL (m) are pulled out of the sky. */
    skyR: 600,
    skyAgl: 400,
    /** Burst: D01 / F01 radius (m), ejection speeds (m/s). */
    burstR: 120,
    ejectMin: 60,
    ejectMax: 90,
    /** Visual sphere radius (m) at full size; accretion disc radius × the sphere. */
    sphereR: 9,
    discK: 3.4,
  },
  /** Gravity bomb (Slice C). */
  gravity: {
    radius: 300,
    seconds: 10,
    scale: -0.08,
    spin: 0.3,
    maxBodies: 200,
    /** The slam: × gravity for `slamS` s after the float. */
    slam: 1.3,
    slamS: 1,
  },
  /** Freeze bomb (Slice C). */
  freeze: {
    radius: 120,
    seconds: 8,
    maxBodies: 60,
    /** A frozen thing hit faster than this (m/s) shatters. */
    shatterDv: 5,
    /** Ice shards (D01 debris) per shattered thing. */
    debris: 6,
    /** Ice disc cracks for this long (s) before its collider goes. */
    crackS: 2,
  },
  /** Tornado launcher fallback (no F07): field radius, upward / swirl accel (m/s²), seconds, wander speed. */
  tornado: {
    radius: 60,
    lift: 18,
    swirl: 25,
    seconds: 20,
    wander: 6,
    height: 420,
  },
  /** Preview ring (ALT held). */
  preview: {
    /** Ring line width as a share of its radius (min m). */
    width: 0.012,
    minWidth: 2,
  },
});
