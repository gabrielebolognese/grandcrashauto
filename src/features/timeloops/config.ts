import { defineFeatureConfig } from '../../game/features';

/** T2-N03 · Time loops: CONFIG.features.timeloops (live in ?debug; read at use time). */
export const LOOPS = defineFeatureConfig('timeloops', {
  /** Samples per game second while recording. */
  hz: 30,
  /** Longest take (game s, 10–120: the ring is allocated at maxSeconds). */
  maxSeconds: 60,
  /** Default take length limit (game s; `loops length N`, the god slider). */
  length: 60,
  maxTakes: 8,
  maxTakesPhone: 4,
  /** Countdown before GO (real s). */
  countdown: 3,
  /** Rewind effect before the countdown (real s). */
  rewindS: 0.5,
  /** Knocked off by a dynamic body: its momentum relative to the past self's recorded motion (kg·m/s, × mass / 1500). */
  knockMomentum: 4500,
  /** Knocked off by a contact force event (N, × mass / 1500). */
  knockForce: 25000,
  /** Proximity margin of the pre-contact check (m): bodies closing in are caught BEFORE they hit a kinematic wall. */
  knockMargin: 0.45,
  /** A recorded impact ≥ this strength (0..1) = a crash: the past self goes physical `crashLead` s before it. */
  crashStrength: 0.3,
  crashLead: 0.15,
  /** A contact explained by its own recorded impact within ± this (s) does not knock it. */
  crashWindow: 0.25,
  /** Blocked-path probe: 10 Hz ray this far ahead (m, + 0.1 × speed). */
  probeAhead: 4,
  /** D01 hits: a blast reaching within its radius + this (m) of a past self knocks it. */
  hitMargin: 1.5,
  /** Bullet time on the first knock-off within this range of the camera. */
  slowmo: 0.3,
  slowmoS: 1,
  slowmoRange: 60,
  /** DOM tags over the nearest past selves. */
  tags: 4,
  /** Ghost ribbon: points per self, sample period (game s), width (m). */
  ribbonPts: 22,
  ribbonEvery: 0.09,
  ribbonWidth: 0.32,
  /** Director cuts between past selves in `loops watch` every this many real seconds. */
  cutEvery: 4.5,
  /** Kept physical leftovers of earlier loops when "rewind the world" is off (oldest go first). */
  leftovers: 16,
  /** Paradox: another self whose path came within this (m) of a wrecked one after its knock time depends on it. */
  paradoxRange: 10,
  paradoxFreeze: 0.4,
});
