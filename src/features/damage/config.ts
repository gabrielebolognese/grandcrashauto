import { defineFeatureConfig } from '../../game/features';

/** D01 tunables (CONFIG.features.damage, live in ?debug). Read at use time. */
export const DAMAGE = defineFeatureConfig('damage', {
  /** dp per unit of impulse (Δv m/s at the centre) when no explicit `damage` is given. */
  kindScale: { explosion: 12, impact: 4, bullet: 1, beam: 6, fire: 1, electric: 3, crush: 8, lava: 10, flood: 2, shake: 3 },
  /** × dp per material and kind (missing = 1). */
  resist: {
    glass: { explosion: 2.5, impact: 2, bullet: 4, shake: 3 },
    concrete: { bullet: 0.15, fire: 0.3 },
    brick: { shake: 1.5 },
    stone: { bullet: 0.1 },
    wood: { fire: 3 },
    metal: { bullet: 0.5, lava: 2, electric: 1.5 },
    foliage: { fire: 4 },
    crystal: { impact: 1.6, electric: 2 },
    ice: { fire: 3, lava: 5 },
    neon: { electric: 3 },
    bone: { fire: 0.2 },
    candy: { explosion: 1.3 },
  } as Record<string, Record<string, number>>,
  /** Shake × (1 + height / shakeHeightRef) for buildings, structures and wonders (tall things crack first). */
  shakeHeightRef: 50,
  /** Hits under this many dp are ignored (per destructible: spec.minAmount). */
  minAmount: 1,
  /** G09 slider: × damage points and push of every apply(). */
  powerScale: 1,
  /** Secondary blast delay range (s, game time) of dying destructibles that explode. */
  explodeDelay: [0.15, 0.6] as [number, number],
  /** FR-0033 · the pile-up finale (PileFinale.ts). */
  finale: {
    /** auto: a pile of `cars` wrecked cars with `minDead` burnt ones goes up once nothing new happened for `quiet` s
     *  (at the latest `maxWait` s after it got that big). */
    on: true,
    cars: 20,
    minDead: 2,
    quiet: 5,
    maxWait: 30,
    /** a pile: cars within `radius` m of its densest car, members within `reach` m of their centre. */
    radius: 32,
    reach: 48,
    /** a member is dead or under this share of its hp, slower than `slow` m/s, dead for less than `fresh` s. */
    hurt: 0.92,
    slow: 5,
    fresh: 120,
    /** s from the first chain blast to the fuel blast. */
    chain: 1.8,
    /** fireball (m) = (base + perCar × √cars) × size × ∛explosion power, at least `beat` × the biggest fireball of
     *  the last `memory` s + 1, at most `max`; `metres` > 0 = exactly that (still ≥ 1.25 × the biggest). */
    base: 10,
    perCar: 1.6,
    size: 1,
    metres: 0,
    beat: 1.5,
    memory: 300,
    max: 60,
    /** from this fireball on it is a 'huge' blast (satellites, tall column, far shake). */
    hugeFrom: 17,
    /** damage reach = fireball × reachK (at least the pile, ≤ 60 m), Δv at the centre; the chain blasts' Δv. */
    reachK: 2.2,
    impulse: 15,
    chainImpulse: 9,
    /** afterwards: vehicles within the pile + `pad` m die without their own blast for `hush` s (everything else for
     *  3 s); only blasts up to `hushMax` m reach are swallowed (a tanker still ruptures). */
    hush: 60,
    pad: 25,
    hushMax: 20,
    /** s the burning fuel pool lasts (0 = none). */
    fire: 30,
  },
  /** Push of free bodies (DEBRIS group + registered pushBody): Δv = impulse × falloff, capped; up-bias. */
  pushCap: 60,
  pushUpBias: 0.4,
  /** Legacy-event dedupe: skip a legacy event within `dedupeWindow` s and max(dedupeDist, dedupeRadiusK × r) of an apply. */
  dedupeWindow: 0.35,
  dedupeDist: 3,
  dedupeRadiusK: 0.3,
  /** Legacy bridge numbers. */
  bridge: {
    carImpulsePerForce: 13,
    nukeRadius: 700,
    nukeImpulse: 80,
    planeRadiusK: 1.5,
    planeImpulseBase: 8,
    planeImpulsePerR: 0.4,
    impactRadiusMin: 4,
    impactRadiusMax: 30,
    impactRadiusPerSpeed: 0.35,
    buildingImpactRadius: 2.5,
    buildingImpactMinSpeed: 4,
    carMassKg: 1300,
  },
  /** Visual fireball radius of D01's own blasts (secondaries, chains, agent) = clamp(radius × k, min, max). */
  fireballK: 0.45,
  fireballMin: 2.5,
  fireballMax: 70,
  /** Destruction persists through the car reset (R) unless this is on. */
  restoreOnReset: false,
  /** Silent auto-restore: dead handles farther than this from the focus and unseen for autoRestoreUnseen s. */
  autoRestoreDist: 1500,
  autoRestoreUnseen: 90,
  /**
   * Floating-origin shift: spec.center (each handle's LOCAL copy) is refreshed eagerly only for handles within this
   * many m of the focus (O(near)); the rest go stale and refresh the moment D01 hands them out (query / raycast /
   * byCollider / callbacks). 0 = fully lazy.
   */
  shiftSyncRadius: 768,
  debris: {
    /** Fallback only: the body cap is `ctx.physicsBudget.debrisBodies` (Z05: quality × capScale). */
    bodies: { low: 24, medium: 48, high: 140 } as Record<string, number>,
    instances: { low: 600, medium: 1500, high: 4000 } as Record<string, number>,
    /** G09 slider (2–60 s): max flight time before a piece freezes into rubble. */
    life: 8,
    settleSpeed: 0.3,
    settleTime: 1,
    shrinkTime: 1,
    /** Hot debris: emissive ramp cools over hotTime s, smoke trail for hotSmoke s, steam in rain. */
    hotTime: 6,
    hotSmoke: 3,
    hotSmokeEvery: 0.12,
    hotSmokeMax: 10,
    steamRain: 0.3,
    /** Big settled pieces lend a fixed collider (cars bump over the rubble): count by quality, min size (m), min volume (m³). */
    statics: { low: 32, medium: 64, high: 160 } as Record<string, number>,
    staticMinSize: 0.7,
    staticMinVolume: 0.06,
    /** Heavy landing (speed drop > landDv m/s in one step): dust puff (+ sparks for metal), at most every landDustEvery s. */
    landDv: 6,
    landDustEvery: 0.06,
    density: 900, // kg/m³ effective (chunky but not lead)
    friction: 0.85,
    restitution: 0.12,
    linearDamping: 0.08,
    angularDamping: 0.35,
    /**
     * Z06 GPU fragments (visual only, ~0 CPU): `fringe` small fragments per physical piece of every burst (size ×
     * fringeSize, speed × fringeSpeed); past the body cap a piece becomes up to `split` GPU fragments instead of a
     * body. `frameBudget` = max GPU fragments D01 writes per frame (× particleScale).
     */
    gpu: { fringe: 3, fringeSize: 0.38, fringeSpeed: 1.3, split: 6, frameBudget: 1400 },
  },
  rubble: {
    max: { low: 12, medium: 24, high: 48 } as Record<string, number>,
    smokeEvery: 0.5,
  },
  /** The reference chain-reaction object (spawnable damage.gastank). */
  gasTank: { radius: 2, hp: 30, blastRadius: 30, impulse: 22, spacing: 7 },
});
