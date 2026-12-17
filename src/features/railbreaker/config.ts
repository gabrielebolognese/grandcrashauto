import { defineFeatureConfig } from '../../game/features';

/**
 * T6-N04 · Railbreaker: live config (`CONFIG.features.railbreaker`, ?debug sliders). Read at use time.
 */
export const RB = defineFeatureConfig('railbreaker', {
  /** The lay point: metres ahead of the loco's front. */
  layAhead: 14,
  /** One polyline node every this many metres (horizontal). */
  nodeStep: 2,
  /** Tightest radius the gantry can lay (m) at 30 km/h and at 300 km/h (lerped between). */
  rMinSlow: 45,
  rMinFast: 220,
  /** How fast the gantry's bend follows the stick (fraction of full lock per second). Spec says 0.4: 0.9 feels better. */
  steerRate: 0.9,
  /** Grade limit (± rise / run) and how fast the grade may change per node. */
  grade: 0.05,
  gradeRate: 0.004,
  /** Rail top above the ground (ballast) and above a water surface (m). */
  railAbove: 0.6,
  waterClear: 2.5,
  /** Trestle bent where the ground is this far below the rail (m), one every `trestleEvery` m. Deeper water: pontoons. */
  trestleDrop: 1.5,
  trestleEvery: 8,
  pontoonDepth: 40,
  /** Notch (terrain trench) where the ground is this far above the rail (m); one modifier per run, ≥ this many s apart. */
  notchRise: 1.8,
  notchGapS: 2.5,
  /** Speeds (km/h): normal top, OVERDRIVE top; traction (m/s²) and brakes. */
  topKmh: 160,
  overKmh: 300,
  accel: 2.6,
  overAccel: 4.2,
  brake: 3.2,
  coastDrag: 0.06,
  /** Lateral g that derails a wagon (held 0.3 s): empty / tankers & containers / car flats / the loco. */
  derailG: { empty: 0.55, heavy: 0.42, cars: 0.35, loco: 1.25 },
  derailHold: 0.3,
  /** Couplers of derailed wagons: life range (s) and break angle (deg); the yank on the front part (s). */
  couplerLife: [0.7, 2.6] as number[],
  couplerDeg: 75,
  yankLife: [0.25, 0.6] as number[],
  /** Rolling tail behind a derail: braking (m/s²). Kinematic cars stop on the rails beyond the dynamic cap. */
  tailBrake: 1.6,
  /** Derailed wagons alive [desktop, phone]. */
  maxWrecks: [30, 12] as number[],
  /** Consist: default wagons, max (+WAGONS adds 6). */
  wagons: 24,
  maxWagons: 60,
  /** Obstacles at the gantry: query interval (s), D01 damage per (m/s)² and the push impulse per m/s. */
  hitEvery: 0.25,
  hitDamageK: 0.9,
  hitPushK: 14,
  /** A building taller than this (m) stops the train dead below `stopKmh`. */
  stopTowerH: 90,
  stopKmh: 70,
  /** Ghost freight: auto after leaving the train (s), min line length (m), speed (km/h), start this far before the end. */
  ghostAfter: 20,
  ghostMinLen: 600,
  ghostKmh: 110,
  ghostLead: 2400,
  /** Draw distance of the laid line (m) [desktop, phone]; sleepers to here. */
  drawDist: [3200, 1600] as number[],
  sleeperDist: [420, 220] as number[],
  /** Camera. */
  cam: { dist: 34, height: 11, fov: 60, sens: 0.0032 },
});
