import { defineFeatureConfig } from '../../game/features';

/** Hard cap of charges per building (config maxPerBuilding is clamped to it). */
export const PER_CAP = 64;

/** D07 tunables (CONFIG.features.demolition, live in ?debug). Read at use time. */
export const DEMO = defineFeatureConfig('demolition', {
  /** Charge limits: per building, in the world, placements per second. */
  maxPerBuilding: 40,
  maxTotal: 120,
  placeRate: 4,
  /** Armed countdown (game s), step between detonation groups (game s), chain stagger between buildings (game s). */
  countdown: 5,
  step: 0.09,
  chainStagger: 0.6,
  /** Hold ALT this long (real s) to arm after the preview shows. */
  armHold: 0.6,
  /** Each charge = one D01 directed hit on its slab (kills the chunk: concrete 60 hp, brick 45, core 220). */
  charge: { radius: 2.5, impulse: 4e4, damage: 400, coreDamage: 600 },
  /** Aim: D01 raycast reach (m); aimed at the middle of a face from closer than coreRange m (or Shift) = the core. */
  aimRange: 300,
  coreRange: 25,
  /** Charge look: box edge (m), blink Hz (armed: × armedBlink). */
  size: 0.7,
  blinkHz: 1.4,
  armedBlink: 4,
  /** Outcome labels: lowest failed slab at ≥ kinkK × the height = KINK; FIZZLE when nothing failed fizzleS after the last step. */
  kinkK: 0.4,
  fizzleS: 2.5,
  /** Slow-mo at the first slab failure (scale, real s). */
  slowmo: { scale: 0.4, s: 1.5 },
  /** IMPLOSION: F02 dust wall through the streets, radius k × height, front speed (m/s), push strength. */
  dustWall: { k: 3, speed: 24, strength: 0.35 },
  /** Per-charge pops (by quality): fireball pops per step, dust puffs per charge. */
  pops: { low: 3, medium: 6, high: 10 } as Record<string, number>,
  puffs: { low: 2, medium: 4, high: 6 } as Record<string, number>,
  /** Overlay grid alpha; preview refresh (Hz) while ALT is held. */
  overlayAlpha: 0.75,
  previewHz: 5,
  /** Spectators (C04 crowd brush, if present): people behind the tape at k × height, cheering; 0 = off. */
  crowd: { n: 40, k: 1.5 },
  /**
   * Structure charges (wall panels, arcology tiers, any D01 'structure' / 'wonder'): each one = ONE directed D01
   * explosion hit of `damage` on its handle / part (the structure falls by its own hp: wall panel MC.hp × baseMul at
   * the base, arcology tier `arcoTierHp` = arcology.ts's fill), blast radius / impulse, charge box size (m), groups
   * (handle + part) `groupStep` game s apart, fireball radius per group.
   */
  structure: { damage: 60000, radius: 6, impulse: 2e5, size: 2.4, groupStep: 0.35, fireball: 7, arcoTierHp: 200000 },
});
