import { defineFeatureConfig } from '../../game/features';

/** H07 · Sky Orb tunables: CONFIG.features.heroOrb (live in ?debug; read at use time, never copy out). */
export const ORB = defineFeatureConfig('heroOrb', {
  gather: {
    /** Seconds held: below minHold the orb fizzles; radius r0 at minHold → r1 at fullHold (× the form's effect size). */
    minHold: 1,
    fullHold: 4,
    /** The car-sized spark it starts as (m) and the radius at minHold / fullHold (m, base form). */
    spark: 1.4,
    r0: 20,
    r1: 100,
    /** Orb centre this many radii above the hands. */
    above: 1.2,
    /** Movement while gathering: speed cap (m/s × the form's speed) and the hover lift from the ground (m). */
    moveSpeed: 9,
    lift: 3.5,
    /** Hero camera trauma held at 0 → full (the hum shakes the lens). */
    shake0: 0.05,
    shake1: 0.38,
    /** The camera dollies back along the look to keep the orb in frame: distance (m) per metre of radius, cap. */
    camBack: 2.5,
    camBackMax: 600,
  },
  throw: {
    /** Launch speed → top speed (m/s), acceleration (m/s²), max travel (m), drop speed (m/s). */
    speed0: 60,
    speed1: 90,
    accel: 30,
    range: 6000,
    drop: 40,
  },
  dim: {
    /** World light while gathering (W07 preset weight 1 = this much darker), fade in / out (s). */
    weight: 1,
    fadeIn: 1.5,
    fadeOut: 2.4,
    /** Fallback dark quad strength (no W07 sky overrides). */
    quad: 0.45,
    /** Streetlights flicker within this (m) while the orb drinks the light. */
    surgeR: 400,
  },
  threads: {
    /** Light streamers per second (phones / low: mobileRate), life (s), start distance (m, × size), width (m per m of radius). */
    rate: 60,
    mobileRate: 25,
    life0: 1.1,
    life1: 1.9,
    dist0: 150,
    dist1: 400,
    width: 0.022,
    minWidth: 0.6,
    /** Visible tail as a share of the path. */
    tail: 0.42,
    glow: 1,
  },
  well: {
    /** Pull reach in orb radii; Δv toward the orb per query (m/s); queries per second; bodies per query. */
    reach: 3,
    dv: 6,
    rate: 15,
    max: 24,
    /** Orbit swirl speed (m/s) around the orb and the shell they settle on (radii). */
    swirl: 22,
    shell: 1.35,
    /** Kinematic traffic woken per query (they turn into physics cars first). */
    wakes: 3,
    /** People launched toward the orb per query (m/s up / in). */
    personUp: 16,
    personIn: 10,
    /** Sky planes within this (m) are dragged off course (m/s² toward the orb). */
    planeR: 600,
    planePull: 14,
  },
  blast: {
    /** Dome radius = k × orb radius (phones cap it), rise / hold / fade (s). */
    domeK: 1.8,
    mobileDomeMax: 120,
    rise: 1.2,
    hold: 0.8,
    fade: 1.5,
    /** Shock ring reach in orb radii (F02), D04 crater r = craterK × dome radius. */
    ringK: 4,
    craterK: 0.6,
    /** D01 Δv at the centre (m/s): nuke-class. */
    impulse: 70,
    /** People thrown inside the ring (C03 speed m/s at the centre, up bias). */
    ragSpeed: 40,
    ragUp: 0.7,
    /** Sky planes within this (m) are torn apart. */
    planeR: 600,
    /** Slow-mo: time scale, real seconds. */
    slow: 0.35,
    slowS: 1.5,
    /** Blast camera: distance in dome radii on the hero's side, height in dome radii, seconds (real). */
    camDist: 2.5,
    camUp: 0.55,
    camHold: 3.6,
    /** Dome brightness (HDR multiplier). */
    glow: 1,
  },
  after: {
    /** Embers rising from the bowl (s, per second) and the cloud hole closing (s). */
    embers: 20,
    emberRate: 40,
    cloudHole: 60,
    /** Cloud hole radius in dome radii (env.cloudHole, when the clouds support it). */
    cloudHoleK: 2.2,
    /** Smoke columns rising from the bowl rim (fx smoke puffs per second while the embers last). */
    smokeRate: 6,
  },
  sea: {
    /** Ring crest speed on the water (m/s, game time), crests after the first curtain, seconds between them. */
    speed: 70,
    crests: 5,
    every: 0.55,
    /** Ship shove: outward Δv (m/s) and heel rate (rad/s) at the dome edge; mass softening (√tonnes). */
    push: 9,
    roll: 1.4,
    heavyK: 60,
  },
  volcano: {
    /** A burst within this × the crater radius (and ≤ rimUp m over the rim) blows the mountain (E01 paroxysm). */
    craterK: 1.6,
    rimUp: 400,
  },
  /** Orb brightness (HDR multiplier). */
  glow: 1,
});
