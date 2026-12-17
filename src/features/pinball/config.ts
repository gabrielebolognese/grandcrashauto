import { defineFeatureConfig } from '../../game/features';

/** T6-N06 · Pinball Valley tunables: CONFIG.features.pinball (live in ?debug, read at use time). */
export const PINBALL = defineFeatureConfig('pinball', {
  /** Playfield tilt (deg) and size (m): X across, Z up the slope. */
  tiltDeg: 6.5,
  width: 700,
  length: 1600,
  /** Max tables alive at once (the surveyed one + `pinball here`). */
  maxTables: 2,
  friction: 0.55,
  restitution: 0.25,
  wallRestitution: 0.6,
  flipper: {
    upS: 0.16, // rest → up (s)
    downS: 0.28,
    angleDeg: 50,
    /** Arcade swat: launch speed = clamp(distance from the pivot × ω, min, max) (m/s). */
    minSwat: 36,
    maxSwat: 62,
    hop: 3,
    /** Slow-mo on a big swat (real s, scale), cooldown (s). */
    slowS: 0.9,
    slowK: 0.35,
    slowCooldown: 7,
    /** N06-b shot assist: a swat within this angle (deg) of a ramp / loop / bank / spinner / lane shot snaps onto it. */
    assistDeg: 18,
  },
  /**
   * N06-b glide: after a kick (swat, bumper, sling, plunger, nudge) the car rolls like a ball for `s` seconds: the
   * tyres' sideways scrub (per-step losses below `maxLoss` m/s) is given back, minus `drag` per second. Braking ends it.
   */
  glide: { s: 3.2, maxLoss: 0.45, drag: 0.03 },
  /** N06-b rail rides on the ramps and the loop: entry speed (m/s), floor speed, ride height, steering gains. */
  rail: { rampEntry: 9, rampMin: 17, loopEntry: 12, loopMin: 24, ride: 1.15, posK: 4, rotK: 7, breakDv: 18 },
  lanes: { points: 750, bonus: 5000, maxX: 5 },
  /** N06-b far LOD: beyond `far` m from the camera a table is one merged low mesh + the board glow card. */
  lod: { far: 2000, hyst: 150, farMainKm: 12 },
  bumper: { radius: 18, kick: 30, up: 4, points: 1000, cooldown: 0.3 },
  sling: { kick: 24, points: 100 },
  spinner: { points: 25 },
  target: { points: 500, jackpot: 25000 },
  plunger: { minKmh: 120, maxKmh: 320, fullS: 1.5 },
  ramp: { points: 2500 },
  loop: { points: 5000, stick: 1.2 },
  /** Ball saver: kicker throws back per session minute. */
  saver: 3,
  drain: { pitDepth: 30, kickDelay: 0.9, flightS: 3.2 },
  /** Nudges: warning at `warn` within `windowS`, TILT at `tilt` within `tiltWindowS`. */
  nudge: { dv: 7, warn: 3, windowS: 4, tilt: 5, tiltWindowS: 8 },
  multiball: { count: 12, every: 0.4, max: 16 },
  collapse: {
    sectionMass: 300000, slowS: 2, slowK: 0.35, legHp: 1400, jointBreakS: [0.5, 2.2] as [number, number],
    /** N06-b stability: section damping, angular cap (rad/s), ground guard cell (m) + margin (m). */
    linDamp: 0.08, angDamp: 0.6, maxAng: 0.9, guardCell: 32, guardMargin: 320,
  },
  hp: { bumper: 320, flipper: 700, sling: 300, target: 160, ramp: 520, loop: 600, backbox: 900, spinner: 260 },
  survey: { minR: 3000, maxR: 6000, minDeg: 4, maxDeg: 9, minLeg: 20, maxLeg: 400 },
  /** Auto table cam while on the table (C-free: `pinball cam`, the 🎥 chip). */
  autoCam: false,
  camFov: 58,
  /** Board refresh (Hz). */
  boardHz: 12,
});
