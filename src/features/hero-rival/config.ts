import { defineFeatureConfig } from '../../game/features';

/** H09 · Rival fighter (VANTOR): CONFIG.features.rival (live in ?debug; read at use time). */
export const RIVAL = defineFeatureConfig('rival', {
  hp: 1000,
  /** 'easy' | 'normal' | 'brutal' (the `rival difficulty` command writes it). */
  difficulty: 'normal',
  /** Damage he takes per hit (× the hero's form damage scale). beam = per second × (0.4 + charge) (the tick passes it). */
  dmg: {
    punch: 12, hook: 18, uppercut: 60, hammer: 60, rush: 6, rushFinal: 60, barrage: 14,
    blast: 8, beam: 25, orb: 400, thrownMin: 80, thrownMax: 200, explosion: 30, smash: 10,
  },
  /** The hero's stagger meter (0–100): what each of the rival's hits adds; decay per second when not hit for 2 s. */
  stagger: { punch: 8, finisher: 22, blast: 5, beam: 15, thrown: 40, max: 100, decay: 9, knockedS: 1.5 },
  ai: {
    /** Seconds between decisions; weights get a little seeded noise. */
    decide: 0.4,
    rushRange: 4,
    zoneMin: 80,
    zoneMax: 200,
    beamMin: 150,
    beamMax: 400,
    /** Ki blasts per second in `zone`, aim error (deg: the misses go into the city). */
    blastRate: 5,
    aimErr: 4,
    throwCar: 60,
    throwPlane: 600,
    /** Chance to sidestep a hero attack (H08 style) per difficulty. */
    dodge: { easy: 0.2, normal: 0.35, brutal: 0.6 } as Record<string, number>,
    /** Damage dealt multiplier per difficulty (stagger). */
    hurt: { easy: 0.6, normal: 1, brutal: 1.5 } as Record<string, number>,
    retreatHp: 0.3,
    retreatUp: 300,
    /** Fly speeds (m/s) before forms. */
    approach: 170,
    cruise: 90,
    /** Look behind the hero for spectacle: planes / towers within this cone (deg) score a firing line. */
    lineCone: 25,
  },
  melee: {
    /** Seconds between his strikes, hits in a chain before the finisher, finisher knock-back speed (m/s). */
    gap: 0.42,
    chain: 4,
    finisher: 95,
    reach: 4.6,
  },
  beam: {
    chargeMin: 1.5,
    chargeMax: 2.5,
    dur: 2.4,
    r0: 2,
    r1: 5,
    length: 2600,
    /** D01 points per 0.1 s tick, ragdoll speed, plane cut charge. */
    dp: 380,
    personSpeed: 40,
    /** Sweep toward the aim (deg/s). */
    sweep: 30,
    /** A beam clash: the hero's beam within this angle (deg) of the opposite direction. */
    clashDeg: 28,
  },
  forms: { ascendAt: 0.6, eclipseAt: 0.25, eclipseSpeed: 1.5, crimsonSpeed: 1.2 },
  /** Knock-through: launches above this (m/s) sweep through buildings (D01 r 5 each, ≤ 3); above topple the top falls. */
  knockThrough: 60,
  topple: 150,
  /** He blinks back to the start when the fight drifts this far (m). */
  arena: 3000,
  /** Rival blasts on top of the hero's pool (desktop / phones). */
  blastExtra: 24,
  blastExtraPhone: 12,
  /** Blast speed (m/s) of his ki blasts. */
  blastSpeed: 240,
  /** Fight-drum level while he is on (0 = off; Audio plays them). */
  drums: 0.32,
  /** H10 beam struggle: his mash rate (taps / s, ± 1 noise) per difficulty. */
  clashMash: { easy: 6, normal: 8, brutal: 10.5 } as Record<string, number>,
  /** H10: HP lost when your beam wins a struggle, knock speed (m/s, ~300 m with drag). */
  clashDamage: 250,
  clashKnock: 170,
  /** H10: a FINISH is offered below this HP fraction. */
  finishBelow: 0.15,
});

export type RivalDifficulty = 'easy' | 'normal' | 'brutal';
