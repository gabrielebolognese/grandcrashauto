import { defineFeatureConfig } from '../../game/features';

/**
 * C08 · reactions & passengers tuning: CONFIG.features.reactions (live in ?debug). Read at use time.
 * NpcSystem reads `threats` / `saves` / `cower` too (the dive-away of every mover lives there).
 */
export const REACT = defineFeatureConfig('reactions', {
  threats: {
    max: 24, // nearest movers tested per frame (besides your own car)
    scanHz: 8, // physics movers re-listed this often (positions are read fresh every frame)
    scanR: 90, // m around the camera
    minSpeed: 6, // m/s: slower bodies are no threat
    minMass: 300, // kg (dynamic bodies)
    bigArea: 3.6, // m² of half-extents (hx·hz): "bigger than a car" (a car ≈ 1 × 2.3)
    heroAgl: 20, // m: the hero below this, faster than heroSpeed, is a threat
    heroSpeed: 60,
  },
  saves: {
    on: true,
    chance: 0.05, // one in twenty bystanders grabs the person next to them
    partnerR: 2.4, // m
    cooldown: 6, // s between two saves
    slowMoR: 60, // m from the camera: 0.6 s slow-mo + toast
  },
  cower: {
    within: 3, // × the blast radius: people not fleeing cower first
    min: 1,
    max: 2,
  },
  bail: {
    delayMin: 1,
    delayMax: 3,
    fleeMin: 30,
    fleeMax: 40,
    maxPer10s: 6,
    camR: 200, // m: bail-outs only near the camera
    maxDrivers: 8, // bailed drivers alive at once (the oldest leave first)
    filmS: 14, // s of filming before they walk off
  },
  eject: {
    rocketS: 0.4,
    rocketV: 45, // m/s along the seat's up axis
    flailS: 1.5,
    chuteV: 14, // m/s descent at the snap, easing to sink
    sink: 5.5,
    max: 3, // ejections at once
    holdS: 0.5, // hold F in a jet
    pilotlessMin: 10, // s the empty jet flies on
    pilotlessMax: 20,
    targetR: 3000, // m: it turns into the nearest building / crowd within this
  },
  passengers: {
    skyR: 260, // m: torn sky cabins within this of the camera spill passengers
    maxPlanes: 2,
    perPlane: 7,
    perBreak: 4, // the player's own airliner: passengers thrown out at each new break near the camera
  },
  scream: {
    descent: 20, // m/s: the bed starts here
    bankDeg: 60,
    spin: 0.8, // rad/s
    voices: 4,
  },
});
