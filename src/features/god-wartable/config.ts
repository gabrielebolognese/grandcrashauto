import { defineFeatureConfig } from '../../game/features';

/** T2-N18 · War table: CONFIG.features.wartable (live in ?debug; read at use time). Metres, seconds, m/s. */
export const WT = defineFeatureConfig('wartable', {
  /** Table camera: height range / start, pitch (deg) zoomed in → out, lens, idle drift (rad/s). */
  hMin: 200,
  hMax: 6000,
  hStart: 700,
  pitchNear: 50,
  pitchFar: 75,
  fov: 35,
  drift: 0.018,
  /** Pan speed (× height per second) for keys / sticks; edge pan band (px). */
  panK: 0.9,
  edgePx: 14,
  /** Streaming focus: the look point, leashed to this far from the player (terrain colliders stay under you). */
  focusLeash: 220,
  /** Units: gathered at this rate within viewK × height of the look point (≥ viewMin); rings drawn ≤ maxRings. */
  gatherHz: 4,
  viewK: 2.2,
  viewMin: 600,
  maxRings: 400,
  /** Selection cap (phones). */
  selCap: 200,
  selCapPhone: 60,
  /** Ordered traffic cars become fleet vehicles (≤ this many per order). */
  takeCap: 90,
  /** God-driven cars steered per fixed step (round-robin beyond; phones). */
  driveCap: 64,
  driveCapPhone: 32,
  /** Cruise speeds (m/s) per class; kamikaze multiplies; a synchronised unit never goes below minSync × cruise. */
  carCruise: 24,
  heavyCruise: 17,
  planeCruise: 130,
  kamikazeK: 1.5,
  minSync: 0.3,
  /** Road route when the target is farther than this and a road is within roadSnap of both ends. */
  routeMin: 150,
  roadSnap: 60,
  /** A route point is reached within this radius (cars); the last leg goes straight at the target. */
  reachR: 9,
  /** Stuck: below 1 m/s for stuckS → reverse for reverseS. */
  stuckS: 2,
  reverseS: 1.5,
  /** Planes: attack height over the target, dive angle (deg) for kamikaze, loiter circle radius. */
  planeAttackAgl: 60,
  diveDeg: 30,
  loiterR: 700,
  /** Arrival radius (m): a unit inside it has arrived (cars keep ramming at full throttle). */
  arriveR: 6,
  /** Synchronised arrival: the ground anticipation shot starts this many seconds before impact (0 = never). */
  goCamAt: 2,
  /** Slow-mo on first contact of a synchronised arrival (time scale, real seconds). */
  impactSlow: 0.3,
  impactSlowS: 2.2,
  /** Units in one order for the director's big moment / the anticipation shot. */
  bigOrder: 10,
  /** Tilt-shift + toy-town grade on the table (medium / high, never phones). */
  tiltShift: true,
  /** Double-click / double-tap window (ms). */
  dblMs: 320,
});
