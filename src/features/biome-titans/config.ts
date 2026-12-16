import { defineFeatureConfig } from '../../game/features';

/** B16 · Titan trees tunables (CONFIG.features.titans, live in ?debug). Read at use time. */
export const TITANS = defineFeatureConfig('titans', {
  /** Far band reach (m) per quality, × (1 + camera AGL / aglK), capped at farCap. */
  far: { low: 20000, medium: 32000, high: 50000 } as Record<string, number>,
  aglK: 4000,
  farCap: 70000,
  /** Far titans drawn at most (nearest first) per quality. */
  farMax: { low: 60, medium: 150, high: 300 } as Record<string, number>,
  /** Mid band (instanced, every limb / cluster / root) below this distance (m); low quality skips it. */
  mid: 8000,
  /** Full model (BatchedMesh, colliders, D01, city) below this distance (m); kept until nearKeep. */
  near: 2700,
  nearKeep: 3600,
  maxNear: 2,
  /** Building colliders within this distance of the focus (m), at most buildingColliders. */
  buildingColliderDist: 500,
  buildingColliders: 36,
  /** B16-b: spiral-road paths are computed (sliced) for city titans within this distance (m): the R01 spurs to their
   * feet appear on the main thread from that memo (Highways asks for spur gates within ~6 km of the focus). */
  roadReach: 10000,
  /** B16-b landmarks (fallen titan bridge, hollow stump arena, Root Gate): built within this distance (m) per
   * quality, disposed beyond 1.3 ×. */
  lmNear: { low: 4000, medium: 5500, high: 7500 } as Record<string, number>,
  /** Landmark hit points (D01; impacts × impactResist): the bridge's span, each stump wall section, the Root Gate. */
  lm: { bridgeHp: 70000, sectionHp: 30000, gateHp: 60000 },
  /** Rescan the lattice after the camera moved this far (m) or every rescanEvery s. */
  rescanMove: 700,
  rescanEvery: 2,
  /** Damage (D01 points): the trunk base (≈ 2 nukes, 8 bunker busters, a Nova Beam held 6 s), each limb. */
  trunkHp: 400000,
  limbHp: 60000,
  /** × impact damage (a jumbo into a limb snaps it). */
  impactResist: 4,
  fall: {
    /** Groaning crack before the topple (s). */
    crack: 2.4,
    /** Fall time = clamp(t0 + tPerKm × H/1000, tMin, tMax) after the crack (s). */
    t0: 21,
    tPerKm: 2.3,
    tMin: 24,
    tMax: 31,
    /** City buildings let go past this tilt (rad, 15°). */
    detachTilt: 0.26,
    /** Rebound share at the first contact. */
    bounce: 0.08,
    maxFalling: 2,
    /** Building free fall: drag (1/s) and tumble (rad/s). */
    drag: 0.1,
    tumble: 0.6,
  },
  limb: {
    /** Hinge phase before a snapped limb falls free (s) and the droop it reaches (rad). */
    hinge: 0.9,
    /** Chance that a falling limb tears a limb below it off. */
    tear: 0.65,
  },
  land: {
    /** Dust puffs per trunk landing (× quality particleScale). */
    puffs: 90,
    shakeReach: 14000,
  },
});
