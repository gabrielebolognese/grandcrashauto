import { defineFeatureConfig } from '../../game/features';

/** T6-N07 · Sever: live-tunable numbers (CONFIG.features.sever, ?debug sliders). Read at use time. */
export const SEVER = defineFeatureConfig('sever', {
  /** Weapon range m, horizon-cut wire length m. */
  range: 1200,
  horizonLength: 4000,
  /** Quick cut (FIRE): the plane tilts this many degrees, falling away from you; half-length of the cut line m. */
  quickTilt: 18,
  quickHalf: 22,
  /** Drawn cut (ALT): the wheel tilts ±maxTilt deg in steps; extra reach beyond both ends of the drawn line m. */
  maxTilt: 60,
  tiltStep: 6,
  drawMargin: 12,
  /** The beat: the top holds this long (s) before it moves: holdMin + holdPerM × height of the piece, ≤ holdMax. */
  holdMin: 0.8,
  holdPerM: 0.004,
  holdMax: 1.4,
  /** Friction on the cut faces (tan 12° ≈ 0.21: flatter cuts stay), elsewhere. */
  cutFriction: 0.21,
  friction: 0.6,
  /** Density of a building piece kg/m³ (mostly air). */
  density: 260,
  /** Cut faces cool white → orange → grey over coolS (s); the facade glow along the line too. */
  coolS: 8,
  /** Shavings: 0.6–1.8 s after the slide starts, 2–6 thin slabs peel off the cut face. */
  shavingsMin: 2,
  shavingsMax: 6,
  /** Glass along the line: a D06 shatter sphere every glassStep m, radius glassR. */
  glassStep: 4,
  glassR: 3.5,
  /** Budgets: live severed pieces desktop / phone, colliders per piece, sections per piece. */
  maxPieces: 12,
  maxPiecesPhone: 4,
  maxColliders: 48,
  /** Pieces skip when less than this many m of the building sits above the cut. */
  minAbove: 1.2,
  /** Falling: a crush sweep every sweepS s above sweepSpeed m/s; impact = a Δv spike ≥ landDv m/s. */
  sweepS: 0.1,
  sweepSpeed: 3,
  sweepK: 0.6,
  landDv: 4,
  /** A falling height (m) above which the landing gets slow-mo + the director. */
  bigFall: 120,
  slowmo: 0.35,
  slowmoS: 1.4,
  /** Settled this long (s) → the piece becomes static; settled pieces over the budget → rubble. */
  settleS: 4,
  /** Rockets on a resting top: Δv = impulse × pushK (m/s, ≤ pushMax) + a creep force for creepS s. */
  pushK: 0.00025,
  pushMax: 3,
  creepS: 3,
  creepG: 0.22,
  /** Wind gusts / quakes make flat tops creep: chance per s. */
  creepChance: 0.04,
  /** Skyline sweep: seconds to cross, cuts per frame, per-tower tilt range deg. */
  sweepSeconds: 3,
  sweepCutsPerFrame: 2,
  skylineTiltMin: 14,
  skylineTiltMax: 30,
  sweepSlowmo: 0.4,
  /** Wire Saw: mast height m, wire travel, max speed km/h, wire speed m/s, saw rate m/s (overdrive ×2), far mast reach m. */
  sawMast: 40,
  sawWireMin: 2,
  sawWireMax: 38,
  sawKmh: 18,
  sawWireSpeed: 2,
  sawRate: 6,
  sawReach: 160,
  /** A saw cut tilts at least this many degrees toward where the saw drove (the top slides off that way). */
  sawMinTilt: 14,
});
