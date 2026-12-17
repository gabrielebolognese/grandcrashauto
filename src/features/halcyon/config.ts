import type * as THREE from 'three';
import { defineFeatureConfig } from '../../game/features';

/**
 * T7-N02 · HALCYON: live tunables (CONFIG.features.halcyon, ?debug panel). Read at use time.
 * Masses are real (62 000 t) for the numbers on screen; the Rapier body carries `massScale` of it (forces scaled to
 * match, like SH04's mega ships) so planes and cars bouncing off it stay stable.
 */
export const HCFG = defineFeatureConfig('halcyon', {
  massT: 62000,
  massScale: 0.01,
  /** Cruise / playable speed range (m/s), turn rate (deg/s), pitch command (deg), climb rate (m/s). */
  cruise: 60,
  minSpeed: 30,
  maxSpeed: 90,
  turnDeg: 3,
  pitchDeg: 6,
  climb: 8,
  /** Boost: fans to 120 %, +30 % speed. */
  boost: 1.2,
  /** Altitude band over the ground (AI patrol keeps `patrolAgl`). */
  minAgl: 400,
  maxAgl: 1600,
  patrolAgl: 900,
  /** Attitude PD (natural frequency rad/s, damping ratio): slow and ponderous. */
  attW: 0.55,
  attZeta: 0.9,
  /** List (deg) by side imbalance of dead pods: 1 → 8°, 2 → 25°, 3 → 40°; pitch per bow/stern imbalance. */
  list: [0, 8, 25, 40],
  pitchPerPod: 4,
  /** Pod HP, spool-down seconds, fan max (× nominal lift per alive pod). */
  podHp: 2400,
  /** Explosions hit the fans × this (a missile into a duct is a disaster: one seeker sets a pod alight). */
  blastMul: 6,
  spoolDownS: 3,
  fanMax: 1.25,
  /** Pods dead (or abandon) at which it falls; abandon: fans fail one by one over this many s. */
  fallPods: 3,
  abandonS: 20,
  /** Vertical drag: a full lift deficit gives this terminal sink (m/s). */
  sinkAtFull: 30,
  /** Deck items slide past this deck tilt (deg). */
  slideDeg: 6,
  /** AI patrol: racetrack 6–20 km from the player, visible as an impostor from 25 km, real within 4 km. */
  patrol: true,
  patrolMin: 6000,
  patrolMax: 20000,
  impostorR: 25000,
  realR: 4000,
  /** Hostile: scramble 2 jets every 30 s, flak within 2.5 km. */
  scrambleS: 30,
  scramblePer: 2,
  flakR: 2500,
  flakEvery: 0.35,
  flakDp: 26,
  flakRadius: 16,
  /** The plough: friction (× g), damage radius / points per 0.1 s, the five fuel bunker blasts. */
  ploughMu: 0.2,
  ploughR: 30,
  ploughDp: 900,
  /** Deck trap: max sink (m/s) relative to the deck, max relative closing speed. */
  trapSink: 9,
  trapRel: 110,
  /** Catapult: stroke acceleration (m/s²), end speed over the deck (m/s). */
  catA: 30,
  catV: 75,
  /** Crew figures (phones: half). */
  crew: 12,
});

export type HalcyonCfg = typeof HCFG;

declare module '../../game/contracts' {
  interface PlayerModes {
    halcyon: true;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A Halcyon pod was hit / lost / every fan stopped; `pod` 0..5. */
    'halcyon.pod': { id: number; pod: number; what: 'hit' | 'fire' | 'lost'; position: THREE.Vector3 };
    /** The Halcyon starts falling (`why`: pods / abandon / doom). */
    'halcyon.fall': { id: number; why: string; position: THREE.Vector3 };
    /** It hit the ground (or water) and split in five. */
    'halcyon.impact': { id: number; position: THREE.Vector3; water: boolean; speed: number };
    /** Hostile now (it scrambles fighters, flak opens). */
    'halcyon.hostile': { id: number };
  }
}
