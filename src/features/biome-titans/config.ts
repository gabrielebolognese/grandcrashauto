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
    /** The crown's outer leaves passing this speed (m/s) = a sonic boom (D03's `collapse.boom`: F11's double crack). */
    boomSpeed: 340,
  },
  /**
   * D03 cuts (ctx.collapse): the near trunk is drawn as bands and registered as a D03 structure. The `bands` bands
   * between lo and hi (× H) can be blown out (hp × (r / R0)² each: mid-trunk ≈ 120,000 = one nuke, three bunker
   * busters, a Nova Beam held 2 s): the top drops onto the stump, then topples away from the hit (D03: sweep crush,
   * sonic boom, landing show, F02 ring) and lands leaning on its stump. Above hi the trunk only falls whole (a top
   * shorter than its stump is tall would hang off the hinge). crown = the crown box's radius × the cap blob's radius.
   */
  cut: { on: true, lo: 0.14, hi: 0.5, bands: 6, hp: 600000, crown: 0.6, density: 600 },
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
  /**
   * Tremors (ASK-T3-mxpzxcjx): a big landing nearby (W04 `giantImpact`, another titan's `titans.impact`, a big+ F04
   * `meteorImpact`) shakes every built, standing titan within reach: the ground wave arrives d / waveSpeed s later,
   * the crown sheds leaves, the trunk groans, up to maxShed loose buildings (edge-most first, mostly on the side facing
   * the blow) are kicked off their decks at kick m/s and rain down, and a limb already wounded below weakLimb × limbHp
   * gives way. Reach = clamp(length × reachK, reachMin, reachMax) (giants, titans) or meteor[size] m.
   */
  tremor: {
    on: true,
    waveSpeed: 1600,
    reachK: 1.1,
    reachMin: 600,
    reachMax: 9000,
    meteor: { big: 900, giant: 2600, extinction: 9000 } as Record<string, number>,
    maxShed: 9,
    kick: 7,
    weakLimb: 0.45,
    /** At most this many tremors per titan per second (a domino line lands many trunks in a row). */
    perSecond: 1,
  },
  /**
   * W06 impact scars (`terrain.addModifier`, see scar.ts): where the fallen trunk lies on the ground it ploughs a
   * trench and comes to rest IN it, the crown digs a crater, long limbs that spear in leave pits. Cut `lead` s before
   * the trunk lands (the tiles regenerate meanwhile). Trench half-width = widthK × the trunk radius at 60 % of H, depth
   * = depthK × that radius (depthMin..depthMax m), rim = rimK × depth; it covers the trunk where its underside comes
   * within `plough` × depth of the natural ground. Crown crater radius = crownK × the crown cap's radius, depth =
   * crownDepthK × it (≤ crownDepthMax). Limb pits: limbs longer than limbMinLen m, ≤ limbMax per titan.
   */
  scar: {
    on: true,
    lead: 0.45,
    widthK: 1.6,
    depthK: 0.34,
    depthMin: 4,
    depthMax: 30,
    rimK: 0.45,
    plough: 0.8,
    crownK: 0.85,
    crownDepthK: 0.14,
    crownDepthMax: 40,
    limbMinLen: 350,
    limbMax: 4,
    limbK: 1.8,
    limbDepthK: 0.35,
  },
});
