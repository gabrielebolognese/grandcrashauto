import { defineFeatureConfig } from '../../game/features';

/** T8-N12 · Clash tunables: CONFIG.features.clash (live in ?debug). Read at use time. */
export const CLASH = defineFeatureConfig('clash', {
  /** Soldiers per side: default / phones; caps (the `size` option 1 000 / 4 000 / 8 000 is clamped to them). */
  perSide: 4000,
  perSidePhone: 1000,
  capSide: 8000,
  capSidePhone: 1500,
  capSideLow: 2500,
  /** Distance between the two armies' fronts at deploy (m) and the field (m). */
  gap: 600,
  fieldW: 900,
  fieldD: 500,
  /** Standoff before the auto charge (s; shields bang, the horn at −3 s, a banner falls at −2 s). 0 = wait for `clash charge`. */
  standoff: 11,
  /** Speeds (m/s). */
  march: 1.4,
  charge: 6,
  cavalry: 12,
  flee: 5,
  /** Spring of a soldier toward its slot (1/s) and the catch-up allowance over the block speed (×). */
  slotK: 1.6,
  catchUp: 1.45,
  /** Melee: pair range (m), exchange time range (s), loser falls (chance per exchange) by unit: shield / spear / archer / cavalry. */
  meleeRange: 3,
  fightMin: 0.6,
  fightMax: 1.4,
  fallShield: 0.34,
  fallSpear: 0.42,
  fallArcher: 0.6,
  fallCavalry: 0.38,
  /** New pairs searched per sim step (ring). */
  pairSearch: 2400,
  /** Bodies lie this long (s); desktop / phones keep at most this many. */
  bodyFade: 90,
  bodiesKeep: 2000,
  bodiesKeepPhone: 300,
  /** Morale: per loss (× 1 / block size), blast nearby, player kill (×), rout below. */
  moraleLoss: 1.6,
  moraleBlast: 0.12,
  moralePlayer: 3,
  routBelow: 0.25,
  /** Archers: volley period (s), arrows per volley (both lines of one side) desktop / phones, flight time (s), scatter (m). */
  volleyEvery: 8,
  volleyArrows: 600,
  volleyArrowsPhone: 150,
  arrowCap: 2600,
  arrowFlight: 3.1,
  arrowScatter: 14,
  arrowKill: 0.3,
  arrowRange: 340,
  /** Arrows stuck in your car (hedgehog). */
  stuckMax: 60,
  /** Catapults: shot period range (s), boulder radius (m) and mass (kg), blast reach (m), max live boulders. */
  catapultMin: 6,
  catapultMax: 10,
  boulderR: 0.6,
  boulderMass: 900,
  boulderBlast: 9,
  boulderCap: 12,
  /** The human catapult: soldiers per shot, range (m). */
  humanCount: 3,
  humanRange: 200,
  /** Siege tower: height (m), roll speed (m/s), hp. */
  towerH: 12,
  towerSpeed: 0.6,
  towerHp: 160,
  catapultHp: 70,
  /** Player intrusion: struck within body radius + this (m) when faster than hitSpeed (m/s); ragdolls per frame. */
  hitPad: 2.5,
  hitSpeed: 4,
  ragPerFrame: 8,
  /** C03 bodies per blast. */
  blastRagdolls: 6,
  /** Aggro radius (m): blocks this close to you turn and charge you. */
  aggro: 120,
  /** Truce: player kills / siege engines wrecked to trigger; crescent radius (m); kills after the truce for the champion ending. */
  truceKills: 600,
  truceEngines: 2,
  crescentR: 150,
  championKills: 300,
  /** Rendering: near box soldiers (desktop / phones), near and far distances (m), anchor refresh (s). */
  nearCap: 288,
  nearCapPhone: 72,
  nearDist: 70,
  farDist: 2600,
  refreshS: 0.4,
  /** Spectators on the side hill (C04 plaza area). */
  spectators: 300,
  /** Play the standoff camera when a battle is spawned. */
  autoCam: true,
});
