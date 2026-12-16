import { defineFeatureConfig } from '../../game/features';

/** Y12 · Clone army: CONFIG.features.clones (live in ?debug; read at use time). */
export const CLONES = defineFeatureConfig('clones', {
  /** Count range; phones / low quality cap at maxPhone. */
  min: 10,
  max: 100,
  maxPhone: 40,
  /** Spawn ring radius (m) around the player and the blink-in interval (s). */
  ringMin: 6,
  ringMax: 20,
  blinkEvery: 0.03,
  /** Hero clones: cruise / dive speed (m/s), steering rate (Hz), separation (m), cruise height over the target (m). */
  cruise: 80,
  dive: 95,
  steerHz: 20,
  separation: 6,
  cruiseAgl: 140,
  /** Within this (m) of the target the swarm breaks up and attacks; further = V formation (slot spacing back / side). */
  arriveR: 300,
  vBack: 7,
  vSide: 5.5,
  /** Targets: scan radius around the army target (m), sky planes within (m), a new target every pickMin..pickMax s. */
  scanR: 260,
  planeR: 1000,
  pickMin: 2,
  pickMax: 4,
  /** Ki blasts: global cap per second (desktop / phone + low), volley size. */
  blastsPerS: 24,
  blastsPerSLow: 12,
  volleyMin: 3,
  volleyMax: 6,
  /** Dive punch: D01 impact radius (m) and impulse; car uppercut Δv up (m/s). */
  punchR: 3,
  punchImpulse: 30,
  uppercut: 24,
  /** Nova Beams at once (desktop / low), charge and fire seconds, radius (m), D01 damage per 0.1 s tick. */
  beams: 2,
  beamsLow: 1,
  beamCharge: 1.5,
  beamFire: 2.2,
  beamR: 2.2,
  beamDamage: 260,
  /** Character clones: run speed (m/s), dive / bounce speeds, ragdoll knocks before they stay down. */
  run: 8,
  knockSpeed: 6,
  maxKnocks: 3,
  /** Leave this many C03 ragdoll slots free (clones are the lowest priority). */
  ragSpare: 4,
  /** Guard me: orbit radius range (m) and threat reach (m). */
  guardMin: 30,
  guardMax: 60,
  guardReach: 200,
  /** Finale: hero clones gather this high over the target (m), spiral seconds, orb radius = k × (count + 50) capped. */
  finaleUp: 300,
  finaleSpiral: 4,
  orbK: 1.2,
  orbMax: 250,
  /** Dismiss cascade (s), mirror window after the last clone blinked in (s). */
  dismissS: 2,
  mirrorS: 3,
  /** Trails: points per clone and sample interval (s). */
  trailPts: 10,
  trailEvery: 0.045,
  trailWidth: 0.9,
});
