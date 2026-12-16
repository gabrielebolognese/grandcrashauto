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
    /** The hero's G: the plane nearest the crosshair inside this cone (deg) and range (m) is picked; then the
     * crosshair (up to targetRange m, analytic beyond the streamed colliders) picks what it crashes into. */
    pickCone: 6,
    pickRange: 10000,
    targetRange: 10000,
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
  grab: {
    /** E grabs a plane whose surface is within this (m); else the one under the crosshair within dashRange (he dashes). */
    reach: 30,
    dashRange: 800,
    /** Dash speed toward a far plane (m/s, × √form) and how long the chase may take (s). */
    dashSpeed: 320,
    dashS: 7,
    /** Carry speed caps (m/s, × form speed) and turn caps (deg/s) by type; jets = viper / hammerhead / wraith. */
    speed: { prop: 300, bizjet: 200, airliner: 140, jumbo: 110, jet: 240 },
    turn: { prop: 90, bizjet: 55, airliner: 28, jumbo: 20, jet: 60 },
    /** Throw speeds (m/s, × form speed) by type, the tumble (rad/s). */
    throw: { prop: 160, bizjet: 130, airliner: 110, jumbo: 95, jet: 150 },
    tumble: 0.5,
    /** How fast the plane swings around the grip toward its trail (1/s): heavy (jumbo) … light (prop). */
    swingHeavy: 1.5,
    swingLight: 4.5,
    /** The trail: anchor → centre of mass points against the velocity with this much gravity sag (hovering = hanging). */
    sag: 0.15,
    /** The grip sits this far from the hand along the trail (m): a short ki tether. */
    gap: 1.8,
    /** Aim assist: a target under the crosshair within this (m) bends the throw onto it; the throw may speed up to boostMax ×. */
    assist: 3000,
    boostMax: 1.8,
    /** Drag into the ground (DOWN held): let go this high above contact (m). */
    letGo: 4,
    /** ALT held this long (s) while holding = snap it in half. */
    snapHold: 1,
  },
  ride: {
    /** Land on a top surface below this speed relative to the plane (m/s); E rides one within eRange above it (m). */
    touchSpeed: 40,
    eRange: 5,
    /** Walking on the plane (m/s): walk, run (BOOST held). */
    walk: 4.5,
    run: 9,
    /** Punch an engine within this (m, + its nacelle radius); joints within throughR (m) of a punch-through break. */
    engineReach: 6,
    throughR: 5,
    /** Passengers sucked out of a punched-through fuselage (ragdolls, 0 = off). */
    passengers: 4,
    /** Ride camera: metres behind / above (in the plane's frame), lens (deg). */
    camBack: 6.5,
    camUp: 1.9,
    camFov: 72,
    /** Speed lines / wind streaks per second at 250 m/s (0 = off). */
    streaks: 90,
  },
  ships: {
    /** Slice D (T7's ships): what the hero's ki lifts by form (t): base · Gold; Blue / Violet lift any ship. */
    capBase: 600,
    capGold: 20000,
    /** E grabs a ship whose hull is within this (m); else the one under the crosshair within dashRange (he dashes). */
    reach: 40,
    dashRange: 1500,
    /** Per type: lift speed out of the sea (m/s up, × √form), carry speed cap (m/s, × form), turn cap (deg/s), throw
     * speed (m/s, × √form). Unknown types (mega ships) blend by mass between speedboat and tanker. */
    types: {
      jetski: { lift: 35, carry: 250, turn: 120, throw: 150 },
      speedboat: { lift: 30, carry: 220, turn: 90, throw: 130 },
      trawler: { lift: 12, carry: 140, turn: 45, throw: 100 },
      yacht: { lift: 9, carry: 90, turn: 25, throw: 85 },
      ferry: { lift: 6.5, carry: 60, turn: 16, throw: 70 },
      liner: { lift: 5, carry: 50, turn: 13, throw: 65 },
      container: { lift: 4.5, carry: 45, turn: 12, throw: 62 },
      tanker: { lift: 4, carry: 40, turn: 10, throw: 60 },
      carrier: { lift: 4.5, carry: 45, turn: 12, throw: 62 },
    },
    /** The lift ends when the keel is this far above the water (m) + clearK × length. */
    clear: 8,
    clearK: 0.03,
    /** His hands are this far above his pelvis (m): the keel rests there. */
    hands: 1.9,
    /** Water pours off the hull for drainS + length × drainK seconds after it leaves the sea; particles/s at 100 m. */
    drainS: 3,
    drainK: 0.018,
    drainRate: 150,
    /** Tray sway: tilt per m/s² of his acceleration (rad), max tilt (rad); the balancing wobble (deg). */
    sway: 0.018,
    swayMax: 0.16,
    wobble: 1.2,
    /** Tumble of a thrown ship (rad/s at 100 m length; shorter hulls spin faster). */
    tumble: 0.22,
    /** Throw aim assist: a target under the crosshair within this (m) bends the arc onto it; the flight lasts 1.2–9 s. */
    assist: 3000,
    /** Analytic impact of a thrown ship: D01 'impact' radius = clamp(rBase + length × rK, rBase, rMax) (m). */
    rBase: 8,
    rK: 0.1,
    rMax: 40,
    /** A land impact faster than this (m/s) breaks a hull longer than splitMinL (m) in two (SH03 split when it exists). */
    splitSpeed: 30,
    splitMinL: 50,
    /** DOWN while holding: he drives it down (drift ramps at diveAccel m/s² up to diveMax × √form m/s) and lets go
     * this high above contact (m): it slams in. */
    letGo: 6,
    diveAccel: 45,
    diveMax: 70,
    /** ALT held this long (s) = snap it in half. */
    snapHold: 1,
    /** A thrown ship is released (falls on its own) after this (s) without an impact. */
    maxFlight: 25,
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
