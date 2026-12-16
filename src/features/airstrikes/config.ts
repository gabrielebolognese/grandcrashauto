import { defineFeatureConfig } from '../../game/features';

/** X05 airstrikes tunables: CONFIG.features.airstrikes (live in ?debug). Read at use time. */
export const ACFG = defineFeatureConfig('airstrikes', {
  artillery: {
    /** Shells of a barrage called on a spot / by command (the spec's 24), clamped to [minCount, maxCount]. */
    count: 24,
    minCount: 8,
    maxCount: 60,
    /** Low quality: at most this many shells per barrage. */
    lowMax: 30,
    /** Length of a barrage called on a spot / by command (m), clamped to [minLength, maxLength]. */
    length: 400,
    minLength: 100,
    maxLength: 3000,
    /** Drawn map lines: one shell every this many metres. */
    spacing: 17,
    /** Seconds between impacts while it walks (24 shells → 12 s). */
    gap: 0.5,
    /** Seconds a shell is visible (spawned on its descending arc) before it lands. */
    flightS: 1.6,
    /** Arrival: angle below the horizon (deg) and speed (m/s) at impact. */
    arrivalDeg: 65,
    arrivalSpeed: 280,
    /** ± m of scatter around each impact point on the line. */
    jitter: 10,
    /** The ranging round: one shell (white smoke) lands first, then FIRE FOR EFFECT. */
    spotter: true,
    /** s from the call to the ranging round's impact, then to the first round of the barrage. */
    spotS: 3.4,
    ffeS: 3.0,
    /** s from the call to the first impact without a ranging round. */
    leadS: 3.0,
    /** A shell landing this close to you (m) flashes DANGER CLOSE. */
    dangerClose: 60,
    /** The first barrage impact within this distance of the camera (m) dips into slow-mo (STRIKE CAM's side shot ≈ 325 m). */
    slowMoNear: 420,
    slowMoScale: 0.45,
    slowMoS: 1.1,
    /** Barrages at once (a new one beyond it is refused). */
    maxActive: 4,
  },
  /** Cruise missiles: in low from the horizon, terrain-following, pop-up, dive. */
  cruise: {
    count: 3,
    minCount: 1,
    maxCount: 6,
    /** Launch distance (m) from the mark; `far` option. */
    launchDist: 6000,
    farDist: 15000,
    /** m/s along the whole flight. */
    speed: 270,
    /** Height above the ground (m) en route; over water. */
    agl: 50,
    aglWater: 15,
    /** Look-ahead times (s) of the terrain-following samples (the highest wins). */
    look1: 0.5,
    look2: 1,
    look3: 2,
    /** Max climb / descent angles (deg) en route. */
    climbDeg: 25,
    descentDeg: 14,
    /** Heading turn rate (rad/s) en route. */
    turnRate: 0.7,
    /** Pop-up: starts this far (m, horizontal) from the mark, climbs to popAlt above it, then the dive. */
    popDist: 2000,
    popAlt: 300,
    popDeg: 32,
    /** Dive starts when the mark is this far below the horizon (deg). */
    diveDeg: 34,
    /** Seconds between launches, scatter (m) of the aim points around the mark. */
    gap: 1.5,
    scatter: 25,
    /** Bearings tried for the lowest approach. */
    bearings: 16,
    /** Warhead: blast radius (m), impulse (N·s scale: Δv = impulse / 700; the spec's 80 000 = 114 m/s Δv), damage points. */
    radius: 20,
    impulse: 45000,
    dp: 900,
    /** Infra-red signature for X01 seekers (a target you can lock and shoot down). */
    heat: 0.8,
    /** Strikes at once. */
    maxActive: 4,
  },
  /** The Sky Lance: an orbital bunker buster (one every `cooldown` s). */
  lance: {
    cooldown: 20,
    /** Seconds of the descent (the glowing line drawn from the sky to the mark). */
    descentS: 4,
    /** Altitude (m) it falls from (the column is clipped to the camera's far plane). */
    altitude: 30000,
    /** Penetration (m): min(depth, the bottom of the building it hits). */
    depth: 30,
    /** Ground heave: dome radius / height (m), rise time (s), the lift Δv (m/s) bodies get at its centre. */
    domeR: 60,
    domeH: 12,
    heaveS: 0.4,
    heaveDv: 15,
    /** The blast: damage reach (m), Δv at its centre (m/s; the spec's impulse 600 000 = 857 m/s Δv), damage points, fireball (m). */
    radius: 60,
    dv: 70,
    dp: 4000,
    fireball: 34,
    /** D04 crater radius (m); on a summit (higher than its surroundings by summitRise m) a bigger one + a landslide. */
    crater: 45,
    summitRise: 25,
    summitCrater: 70,
    /** The sonic crack this long (s) before it touches down. */
    crackS: 0.3,
    /** Column core / glow radius (m). */
    core: 1.6,
    glow: 7,
  },
  /** Carpet bombing (until P06's bomber exists: a flight of three Hammerheads lays the line). */
  carpet: {
    length: 1200,
    minLength: 300,
    maxLength: 2500,
    /** One bomb per this many m of line (≤ maxBombs). */
    spacing: 30,
    maxBombs: 48,
    /** Release altitude above the highest ground along the run (m) and speed (m/s). */
    alt: 450,
    speed: 240,
    /** The flight appears this far before the release point (m). */
    approach: 2600,
    /** Jets in the flight (1–3) and their spacing (m sideways / behind). */
    jets: 3,
    wingOffset: 45,
    wingBack: 70,
    /** Bomb blast (Δv = impulse / 700). */
    radius: 16,
    impulse: 26000,
    dp: 520,
  },
  /** The laser designator (a weapon: weapon wheel → Tools). */
  designator: {
    /** Laser range (m). */
    range: 3000,
    /** The dot's hand tremor (fraction of the distance). */
    tremor: 0.0018,
    /** Laser rays per second (the dot moves smoothly between them). */
    rayHz: 20,
  },
  /** STRIKE CAM: the cinematic camera of each strike (off = your camera stays yours). */
  cam: {
    on: true,
    /** Cruise chase: behind / above the first missile (m). */
    chaseBack: 22,
    chaseUp: 5,
    /** Cut to the target ground shot this long (s) before the first impact. */
    cutS: 1.1,
    /** Hold after the last impact (s). */
    holdS: 2.4,
    /** Artillery side shot: off the line / up (m). */
    sideOff: 300,
    sideUp: 120,
    /** Sky Lance ground shot distance (m). */
    lanceDist: 300,
    /** Slow-mo on the key impact. */
    slowScale: 0.4,
    slowS: 1.5,
  },
  /** A strike called within this distance of you (m) flashes DANGER CLOSE (it still comes). */
  dangerClose: 60,
  /** Whistles + the distant battery (tiny synth on the game's AudioContext). */
  sound: true,
  volume: 1,
});
