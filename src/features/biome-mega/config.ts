import { defineFeatureConfig } from '../../game/features';

/** B19 · Megastructure wastes tunables (CONFIG.features.mega, live in ?debug). Read at use time. */
export const MC = defineFeatureConfig('mega', {
  /** Walls are drawn within the W04 horizon, at least `minView` m (low quality: `lowView`, the spec's 18 km). */
  minView: 30000,
  maxView: 90000,
  lowView: 18000,
  /** Rescan the panel set when the focus moved this far (m) or every `rescan` s. */
  rescanMove: 600,
  rescan: 2,
  /** LOD: panels drawn one by one within `lod1` m, in 2 km groups within `lod2`, 4 km groups beyond. */
  lod1: 12000,
  lod2: 30000,
  /** Crenellations / antenna forests / gate frames within this distance (m). */
  detail: 3200,
  /** Box colliders + D01 handles for panels within this distance (m) (spec: ≤ 1.5 km, ≤ 60 boxes). */
  colliderDist: 1500,
  maxColliders: 60,
  /** Panel HP (D01 hits on the lower 15 % count × baseMul) and the neighbours' share of every hit. */
  hp: 300000,
  baseMul: 1.6,
  neighbourShare: 0.3,
  /** Fall: seconds to the ground; at most this many falling at once. */
  fallTime: 25,
  maxFalling: 2,
  /** Neighbours of a fallen panel lean this many degrees (cracked). */
  leanDeg: 3.5,
  /** Beacon spacing on the wall tops (m): near / mid / far; low quality uses `lowBeacon` everywhere. */
  beaconNear: 50,
  beaconMid: 100,
  beaconFar: 200,
  lowBeacon: 200,
  /** Siren chase speed along the wall tops (m/s) and its reach (m). */
  sirenSpeed: 2000,
  sirenReach: 14000,
  /** Searchlights (≤ 8; low quality 2). */
  searchlights: 8,
  lowSearchlights: 2,
  /** Sound volume (× sfx volume). */
  soundVolume: 1,
  /** Road gates: sample the highways along near panels every n m. */
  roadGateStep: 8,
});
