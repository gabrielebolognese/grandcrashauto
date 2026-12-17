import { defineFeatureConfig } from '../../game/features';

/** T7-N01 · CONFIG.features.dreadnought (live in ?debug; read at use time). */
export const DN = defineFeatureConfig('dreadnought', {
  // ── guns ──
  /** main battery muzzle velocity (m/s) and quadratic drag k (a = −k |v| v): 780 m/s + 2e-5 = 34 km at ~40° */
  mainSpeed: 780,
  drag: 0.00002,
  /** cruiser main (20 cm) and the secondaries: muzzle speed */
  cruiserSpeed: 820,
  secSpeed: 800,
  flakSpeed: 900,
  /** max range (m) the fire control accepts (the table's best range wins when it is shorter) */
  maxRange: 34000,
  /** reload (s): main, cruiser main, secondary, flak (per mount) */
  reloadMain: 18,
  reloadCruiser: 9,
  reloadSec: 5,
  reloadFlak: 0.25,
  /** turret train (deg/s) and barrel elevation (deg/s), elevation limits (deg) */
  trainDegS: 22,
  elevDegS: 8,
  elevMin: -3,
  elevMax: 45,
  /** a gun fires once laid within these errors (deg) */
  layTrain: 1,
  layElev: 0.5,
  /** barrels of one turret leave this far apart (s): the rippling broadside */
  ripple: 0.12,
  /** a fire order waits this long for the turrets to bear (s) */
  orderS: 10,
  /** fall-of-shot ellipse: % of range long × wide (1σ-ish half extents) */
  dispLong: 0.014,
  dispWide: 0.004,
  // ── shells ──
  /** pool size desktop / phone */
  poolDesktop: 256,
  poolPhone: 96,
  /** land blast: damage radius (m), D01 impulse Δv (m/s) and damage points */
  blastRadius: 22,
  blastImpulse: 22,
  blastDp: 1400,
  /** visual fireballs shown per 0.3 s (the rest of a salvo damages without one) */
  fireballsPerBeat: 5,
  /** cruiser / secondary blast radius (m) */
  blastRadiusCruiser: 12,
  blastRadiusSec: 7,
  /** water: near-miss reach (m) for flooding damage, hole area (m²) */
  nearMiss: 30,
  nearMissHole: 2.5,
  /** direct hit: belt armour defeats shells hitting the side at less than this many deg from flat */
  penetrateDeg: 30,
  penetrateEnergy: 4e7,
  penetrateHole: 9,
  /** shells are visible: streak length (m) and min width (m) (+ width × distance) */
  streakLen: 38,
  streakW: 0.5,
  streakWperM: 0.0016,
  // ── magazine ──
  /** chance a penetrating hit within magReach (m) of a magazine detonates it (bunker buster / nuke: 1) */
  magChance: 0.22,
  magReach: 8,
  magDelay: 0.4,
  /** fireball radius (m) of the magazine blast (explosionEx), slow-mo within this distance of the camera */
  magFireball: 140,
  magSlowNear: 6000,
  magSlowScale: 0.25,
  magSlowS: 1.6,
  // ── recoil ──
  /** a full 9-gun broadside's sideways Δv (m/s) */
  recoilDv: 0.4,
  // ── AI ──
  /** AI squadron: line-ahead spacing (m), engagement range (m), first-salvo spread (× dispersion), tightening per salvo */
  lineGap: 600,
  engageMin: 10000,
  engageMax: 14000,
  aiSpread0: 3,
  aiTighten: 0.7,
  /** AI ships turn away past this flooding, scuttle past that one */
  turnAwayFlood: 0.4,
  scuttleFlood: 0.7,
  /** AI ships at most (phones / low: 2) */
  aiMax: 6,
  aiMaxPhone: 2,
  /** bombardment: salvo every (s), for (s) */
  bombardEvery: 20,
  bombardS: 180,
  /** sound volume 0..1 */
  volume: 0.9,
  /** shell cam on (the first salvo of every player broadside) */
  shellCam: true,
});
