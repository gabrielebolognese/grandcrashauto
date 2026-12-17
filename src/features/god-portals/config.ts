import { defineFeatureConfig } from '../../game/features';

/** T2-N07 · Wormhole gates: CONFIG.features.portals (live in ?debug; read at use time). Metres, seconds, m/s. */
export const PT = defineFeatureConfig('portals', {
  /** Live pairs (a new pair over the cap evicts the oldest); phones. */
  maxPairs: 3,
  maxPairsPhone: 2,
  /** Ring radius (m): default, limits, wheel step while 7 is held. */
  size: 24,
  minSize: 8,
  maxSize: 200,
  wheelStep: 1.15,
  /** Place with nothing under the crosshair: this far ahead. Aim ray reach. */
  aimDefault: 120,
  aimRange: 1500,
  /** An upright ring placed on the ground stands this × its radius above it (its bottom just touches). */
  standLift: 1.02,
  /** A flat ring this close to the ground (m) is a HOLE: anything driving / walking onto it falls in. */
  holeAgl: 4,
  /** "Ring in the sky above me" height (m). */
  skyAlt: 600,
  /** Candidate polls per second per ring; query depth (m, each side of the disc) and extra radius (m). */
  pollHz: 20,
  queryDepth: 30,
  queryPad: 4,
  /** Per-body cooldown after a crossing (s): stops ping-pong. */
  cooldown: 0.25,
  /** Minimum exit speed out of the disc (m/s) so nothing hovers on it. */
  minExit: 4,
  /** A hole swallows: minimum speed into it (m/s). */
  holeSpeed: 8,
  /** Ring B farther than this from you: you cross through a warp (unless it is high in the sky), other bodies wait. */
  farDist: 600,
  /** A far exit at least this high above the ground is crossed directly (the fall streams the world in). */
  farSkyAgl: 150,
  /** In-transit queue: size, and the distance to ring B (m) at which they come out. */
  transitCap: 16,
  transitNear: 400,
  /** Director pickup: a crossing faster than this (m/s) or heavier than this (kg). */
  bigSpeed: 40,
  bigMass: 5000,
  /** Slow-mo on YOUR exit when faster than this (m/s): scale and real seconds. 0 = off. */
  exitSlowSpeed: 45,
  exitSlowScale: 0.4,
  exitSlowSeconds: 0.9,
  /** Hold 7 / POWER this long = shut (or reopen) the nearest ring. */
  shutHold: 0.6,
  /** Shut / open animation (s). */
  shutTime: 0.18,
  /** Guillotine: the cut band around the disc (m) for plane joints, car / ragdoll straddle depth (m). */
  cutBand: 4,
  carBand: 2.2,
  /** Infinite drop: speed × per pass, cap (m/s), FOV per pass / cap (deg), max ring gap (m), eject tilt time (s). */
  loopGain: 1.08,
  loopCap: 250,
  loopFov: 2,
  loopFovCap: 18,
  loopMaxGap: 2000,
  tiltTime: 0.3,
  /** `portal drop`: the upper ring this high above the lower one (m). */
  dropGap: 220,
  /** Rim crackle arcs per ring (phones). */
  crackle: 24,
  cracklePhone: 12,
  /** Live view through the twin (postFx high only): render target size, updates per second, far plane (m). */
  viewSize: 256,
  viewHz: 20,
  viewFar: 2000,
  liveView: true,
  /** T2-N07-b: a body straddling a disc is drawn cut in two: its front out of the twin (clipped clones). */
  halfThrough: true,
  /** Clipped clones are warmed while you are this close to a ring (m beyond its radius + your size). */
  halfWarmDist: 250,
  /** Bodies drawn half-through at once (phones). */
  halfMax: 6,
  halfMaxPhone: 2,
  /** T2-N07-b: C03 verlet ragdolls and C05 animals cross too; people standing on a hole fall in (checks / s). */
  softBodies: true,
  /** T2-N10-b (size ray): a body whose radius × jamK is wider than the ring JAMS half-through (bounces back off the
   *  rim: sparks, a crunch, a D01 knock) instead of crossing; jamBounce = share of its speed into the disc sent back. */
  jamK: 0.8,
  jamBounce: 0.3,
  /** T2-N10-b: rings of different sizes re-size what goes through by exit / entry radius (small → big ring = it comes
   *  out bigger, through the size ray's spring), when the ratio is past sizeThroughMin either way. */
  sizeThrough: true,
  sizeThroughMin: 1.25,
  holePeopleHz: 4,
});
