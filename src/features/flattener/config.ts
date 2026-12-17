import { defineFeatureConfig } from '../../game/features';

/** T6-N10 tunables: CONFIG.features.flattener (live in ?debug, read at use time). */
export const FLAT = defineFeatureConfig('flattener', {
  mega: {
    /** Drum radius / width (m), machine mass (t, flavour), top speed / boost (km/h), turn rate (°/s at speed). */
    drumR: 11,
    drumW: 48,
    kmh: 30,
    boostKmh: 48,
    turnDeg: 6,
    /** Rear jacks behind the drum contact (m): the pitch baseline. */
    rearZ: 44,
    /** Pitch / roll low-pass (s). */
    tiltS: 0.6,
    /** Max climb rate (m/s) of the ride height (a slab pile is ridden over, not snapped onto). */
    climb: 6,
    /** Water deeper than this (m) under the drum stops it. */
    maxWater: 8,
  },
  tamper: {
    drumR: 1.05,
    drumW: 2.1,
    kmh: 12,
    boostKmh: 19,
    turnDeg: 30,
    rearZ: 3.4,
    tiltS: 0.35,
    climb: 3,
    maxWater: 0.8,
  },
  /** Visual articulation at the cab joint (°) at full steer. */
  articulateDeg: 25,
  crush: {
    /** Crush checks per second (the box grows by the distance moved). */
    hz: 30,
    /** Box behind the contact line (m) and the extra ahead of the drum face at car height. */
    back: 1.2,
    /** D01 impact on props / structures under the drum (damage points). */
    propDp: 4000,
    /** Chance a crushed car's fuel flashes into a small fireball under the drum. */
    fuelFlash: 0.15,
    /** Wheels squirt out sideways at this speed range (m/s). */
    wheelV: [8, 14] as [number, number],
    /** Building lots: collapse when the drum front is this deep (m) into the footprint. */
    lotDepth: 2,
    /** Bow wave ahead of the drum (m) and its push (m/s). */
    bow: 6,
    bowV: [6, 9] as [number, number],
  },
  stickers: {
    /** Cap (oldest retire first). */
    capHigh: 1200,
    capLow: 300,
    /** Squashed things get wider (× length / width). */
    spread: 1.18,
    /** Thickness (m). */
    thick: 0.06,
    /** Peel: reach beyond the blast radius (m), sheets per blast, sheets in the air. */
    peelExtra: 30,
    peelPer: 24,
    peelMax: 48,
    /** Flutter: fall speed (m/s), rocking (°), drift (m/s per unit blast). */
    fall: 4,
    rockDeg: 35,
    drift: 9,
    /** "Peel the stickers" god item / command reach (m). */
    gustR: 300,
  },
  strip: {
    /** Ironed ribbon: points kept (desktop / phone), spacing (m) for the mega / tamper. */
    points: 700,
    pointsLow: 220,
    stepMega: 6,
    stepTamper: 1.2,
  },
  vibro: {
    /** Pulse period (s), radius (m) mega / tamper, upward kick (m/s), seconds to a micro-quake. */
    period: 0.5,
    rMega: 60,
    rTamper: 12,
    kick: 2,
    quakeAfter: 6,
  },
  runaway: {
    /** Dynamic drum: mass (t), angular damping, friction, kick off the cab (m/s). */
    massT: 1800,
    angDamp: 0.02,
    friction: 1.1,
    kick: 3,
    /** Director shots above this speed (km/h); slow-mo dips on building hits at most every … s. */
    cineKmh: 120,
    slowEvery: 4,
    /** Re-couple: in place within … m at rest, else the winch cutscene (s). */
    coupleR: 40,
    winchS: 3,
    /** Rest = below … m/s for … s. */
    restV: 0.4,
    restS: 4,
  },
  ai: {
    kmh: 24,
    turnDeg: 20,
    /** Despawn after this many m driven. */
    range: 6000,
    whistleEvery: [8, 16] as [number, number],
    paradeN: 5,
    paradeNLow: 2,
    paradeGap: 52,
    max: 6,
  },
  pancake: {
    /** Visual squash, collider height factor, spring (k, damping), pump taps / window (s). */
    scaleY: 0.16,
    colK: 0.3,
    /** Top speed and suspension rest-length factors while pancaked. */
    speedK: 0.85,
    restK: 0.35,
    springK: 60,
    springD: 6,
    taps: 3,
    tapWindow: 1.2,
  },
  cam: {
    dist: 120,
    distTamper: 13,
    pitch: 0.32,
    fov: 58,
  },
});
