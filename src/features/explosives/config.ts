import { defineFeatureConfig } from '../../game/features';

/**
 * X04 · Bombs & explosives tunables: CONFIG.features.explosives (live in ?debug). Read at use time.
 * Impulses follow the X01 scale (Δv = impulse / CONFIG.features.weapons.impulsePerDv); the X04 table's numbers are
 * halved (a sticky bomb at 25 000 = Δv 36 m/s would throw a bus 60 m up).
 */
export const XCFG = defineFeatureConfig('explosives', {
  /** Live charges per kind (the oldest of a kind fizzles beyond it). */
  maxLive: { stickyBomb: 8, c4: 10, timedBomb: 6, mine: 20 } as Record<string, number>,
  /** Placing: a surface under the crosshair within this many m of you (else C4 / timed bombs are thrown). */
  placeReach: 4,
  /** Throwing: pitch-up of the camera aim (deg); in a car out of the side window: + sideways / up m/s. */
  throwPitchDeg: 12,
  windowSide: 12,
  windowUp: 4,
  /** Camera within this many deg of the car's nose / tail = the throw goes over the roof toward the crosshair. */
  windowConeDeg: 35,
  /** Detonation ripple (s, game time: slow-mo slows it) between charges, in placement order. */
  ripple: { stickyBomb: 0.05, c4: 0.08, timedBomb: 0.08, mine: 0.08 } as Record<string, number>,
  /** Timed bomb: fuse (s) and the beep rate it accelerates through (Hz). */
  fuse: 5,
  beepFrom: 1,
  beepTo: 8,
  /** Mines: arming delay, trigger radius (m), the bouncing pop before the blast, check rate (Hz). */
  mineArmS: 1.5,
  mineRadius: 3,
  minePopS: 0.16,
  mineHz: 10,
  /** A body must move faster than this (m/s) to set a mine off (parked cars next to it don't). */
  mineMinSpeed: 0.8,
  /** A charge whose body is gone re-attaches to the nearest surviving body within this many m (else it falls). */
  reattach: 5,
  /** Visual scale of the charge models (readable from a chase camera). */
  modelScale: 1.35,
  /** LED: min size (m) and size per m of camera distance (keeps far charges a readable blinking dot). */
  ledMin: 0.035,
  ledPerM: 0.0032,
  /** Detonating this many charges at once rolls the CHAIN CAM (0.3× slow-mo, cuts from charge to charge). */
  chainCam: true,
  chainCamMin: 5,
  chainCamScale: 0.3,
  /** Ghost marker + throw arc preview. */
  ghost: true,
  arc: true,
  /** Barrels (spawnables): pool per quality, the nearest that cast shadows, physics, triggers. */
  barrels: {
    cap: { low: 32, medium: 64, high: 64 } as Record<string, number>,
    shadows: 16,
    radius: 0.3,
    halfHeight: 0.45,
    mass: 80,
    hp: 30,
    /** Bullet hits that set it off (the first one starts a leak). */
    bulletHits: 3,
    /** Velocity change in one step (m/s) that counts as a hard impact (car hit, fall): it goes off. */
    impactDv: 12,
    /** Fire: s of fire damage / standing in a barrel fire before it cooks off. */
    fireS: 2,
    /** Leak: a flame jet from the bullet hole pushes it (N) for leakS, then it blows. */
    leakForce: 1500,
    leakS: 2,
    /** Rocket barrels: share of bullet / fire triggered barrels that blow their lid and fly instead. */
    rocketChance: 0.2,
    rocketForce: 1700,
    rocketS: 2.5,
    rocketSpin: 14,
    /** Blast (X01 scale) and its D01 damage points; secondary delay range (s, game time). */
    blastRadius: 9,
    blastImpulse: 17500,
    blastDp: 155,
    /**
     * × D01 explosion damage a barrel takes (registered at spawn; D01 measures to its 0.55 m bounds sphere): a grenade
     * (dp 160) kills what it touches (bounds ≤ 0.75 m), a barrel blast (dp 155) its direct neighbours (bounds ≤ 0.5 m:
     * side, diagonal, above) and FLINGS the rest: they go off where they land hard (> impactDv) or cook in the burning
     * puddles (fireS, then a leak / a rocket). The chain walks through a pyramid in 3–4 s instead of one 0.3 s wave.
     * C4 / timed / homing / bombs still take whole stacks at once.
     */
    blastResist: 0.21,
    /** Fixed steps after a blast shoved it during which its velocity jump is not a hard impact (the landing is). */
    graceSteps: 3,
    delay: [0.05, 0.3] as [number, number],
    /** A blast leaves a burning fuel puddle this big (m) for this long (s); barrels in it cook off after fireS. */
    puddle: 1.6,
    puddleS: 7,
  },
  /** Built-in synth (beeps, clicks, hiss). */
  sound: true,
  volume: 0.8,
});
