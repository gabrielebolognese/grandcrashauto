import { defineFeatureConfig } from '../../game/features';

/** T8-N10 · Bulwark tunables: CONFIG.features.heroBulwark (live in ?debug; read at use time). */
export const BW = defineFeatureConfig('heroBulwark', {
  // ── size (m) ──
  /** The first bloom (reached after `firstS`), then ease-out to the form's full radius at `growS`. */
  r0: 40,
  firstS: 0.3,
  growS: 2.5,
  rBase: 220,
  rGold: 300,
  rBlue: 420,
  rViolet: 600,
  /** Atlas (the giant) × the form radius. */
  atlasK: 3,
  /** In the air: a full sphere round him, capped. */
  bubbleMax: 120,
  /** He counts as flying (bubble) above this many m over the floor. */
  bubbleAgl: 25,
  /** Wheel / command resize step (× radius) and limits (× the form radius). */
  resizeStep: 0.1,
  resizeMin: 0.15,
  resizeMax: 1.4,
  // ── cage ──
  cageKaiju: 120,
  cageUfo: 220,
  cagePoint: 80,
  cagePlane: 110,
  /** He hovers this far outside the cage rim (m), arms out. */
  cageStandOff: 30,
  // ── integrity (energy units: a small meteor = 1) ──
  capBase: 20,
  capGold: 30,
  capBlue: 42,
  capViolet: 60,
  /** Regenerates (per s) after `regenDelay` s without a hit. */
  regen: 0.04,
  regenDelay: 2,
  /** Under this: the last stand (kneel, held note, white-hot shell). */
  lastStand: 0.15,
  /** Release shatters into glass under this integrity (else the shell fades). */
  shatterBelow: 0.5,
  /** D01 hits: energy = impulse × radius / this. */
  blastE: 1000,
  /** Bodies: ½ m v² / this. */
  bodyE: 3e6,
  /** Sky planes: ½ m v² / this. */
  planeE: 6e8,
  meteorSmall: 1,
  meteorBig: 3,
  meteorGiant: 12,
  meteorExtinction: 60,
  // ── bodies on the shell ──
  restitution: 0.35,
  tangentDamp: 0.3,
  /** Big fast bodies STICK (kinematic, pinned to the shell). */
  stickMass: 2000,
  stickSpeed: 25,
  /** Scan period (s) and the ball-query cap. */
  scanS: 0.1,
  scanMax: 160,
  band: 6,
  /** Meteors are caught this many fixed steps of flight ahead of the shell. */
  meteorLook: 3,
  // ── release ──
  inhaleS: 0.35,
  slow: 0.35,
  slowS: 1.2,
  throwMin: 60,
  throwMax: 140,
  /** F02 rim wave reach beyond the rim (m). */
  rimReach: 250,
  /** Held meteors' / bodies' release speed when dropped softly (m/s, down). */
  dropFall: 6,
  // ── look ──
  rippleSpeed: 120,
  /** Hex cells across a cube face. */
  cells: 14,
  shards: 600,
  shardsPhone: 200,
  shardLife: 10,
  /** The hero walks at most this fast while he holds it (m/s); flying (bubble) this. */
  walk: 3,
  fly: 25,
  // ── camera ──
  camFov: 62,
});
