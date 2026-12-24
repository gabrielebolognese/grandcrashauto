import { defineFeatureConfig } from '../../game/features';

/** One tier of the F02 table (docs/part4/F02.md). */
export interface ShockTierCfg {
  /** Front speed at the centre / far (m/s): the front slows linearly from `speed` to `speedFar` over `decay` m. */
  speed: number;
  speedFar: number;
  decay: number;
  /** Visual reach (m): the ring fades out there; strength falls as (1 − r/reach)^1.5. */
  reach: number;
  /** Dust wall height (m). */
  wall: number;
  /** Push Δv (m/s) at 10 % of the reach (bodies, ragdolls, planes, NPC knocks). */
  dv: number;
  /** Trees felled (terrain.blastTrees every `treeStep` m) inside flatten × reach; bowed (foliage bend) inside knock × reach. */
  flatten: number;
  knock: number;
  /** D01 damage annuli reach inside damage × reach (they also break scatter through terrain's damage.hit listener). */
  damage: number;
  /** Dust puffs for the whole wave (× particleScale). */
  dust: number;
  /** Air shell life (s; alpha shell.alpha → 0). */
  shell: number;
  /** Condensation ring (0/1) and its radius cap (m). */
  cond: number;
  condR: number;
  /** Streetlights blink off within lamps × reach (0 = never). */
  lamps: number;
  /** Ring alpha. */
  alpha: number;
}

/** F02 tunables (CONFIG.features.shockwave, live in ?debug). Read at use time. */
export const SHOCK = defineFeatureConfig('shockwave', {
  tiers: {
    small: { speed: 120, speedFar: 120, decay: 1, reach: 25, wall: 1.5, dv: 4, flatten: 0, knock: 0, damage: 0, dust: 70, shell: 0.5, cond: 0, condR: 0, lamps: 0, alpha: 0.6 },
    medium: { speed: 220, speedFar: 220, decay: 1, reach: 90, wall: 4, dv: 9, flatten: 0, knock: 0.4, damage: 0.35, dust: 380, shell: 1, cond: 0, condR: 22, lamps: 0.6, alpha: 0.85 },
    huge: { speed: 330, speedFar: 330, decay: 1, reach: 600, wall: 15, dv: 18, flatten: 0.5, knock: 1, damage: 0.6, dust: 1200, shell: 1.5, cond: 1, condR: 110, lamps: 0.6, alpha: 1 },
    nuke: { speed: 420, speedFar: 340, decay: 1000, reach: 3500, wall: 60, dv: 35, flatten: 0.6, knock: 1, damage: 0.65, dust: 2400, shell: 2, cond: 1, condR: 380, lamps: 0.6, alpha: 1 },
  } as Record<'small' | 'medium' | 'huge' | 'nuke', ShockTierCfg>,
  /** Live waves per quality (phones: 2). A new one replaces the weakest when full. */
  maxWaves: { low: 2, medium: 4, high: 4 } as Record<string, number>,
  mobileMaxWaves: 2,
  /** Dust puffs per frame per wave (phones / low: lowPuffs). */
  puffsPerFrame: 40,
  lowPuffs: 20,
  /** Ground samples: ms per frame for ALL waves (far terrain heights cost; stale angles keep their old height). */
  sampleMs: 0.25,
  /** Body push: up bias of the impulse direction, roll torque (× m × Δv), pops per fixed step per wave. */
  upBias: 0.35,
  rollK: 0.12,
  popsPerStep: 48,
  /** Shape query radius cap (m) and target cap (insertion-sorted by distance). */
  queryCap: 2000,
  /** Δv (m/s) that knocks a person down (NPC knock reach). */
  knockDv: 3.5,
  /** D01 annuli: × dp of the push Δv × kindScale, annulus length (m), max annuli, skip under this Δv. */
  damageK: 0.6,
  annulusLen: 50,
  maxAnnuli: 16,
  damageMinDv: 1.5,
  /** terrain.blastTrees every treeStep m of radius inside the flatten zone (huge / nuke, or air blasts this low × reach). */
  treeStep: 40,
  treeAirK: 0.25,
  /** Ring look: band width = min(widthK × r + 1.5, widthMax × reach + 2); the bright edge leads by lead m. */
  widthK: 0.12,
  widthMax: 0.06,
  lead: 0.6,
  /** FR-0013: over water the band is only a faint ruffle (× alpha), gone near the camera (fades in over nearFade m past near m). */
  water: { alpha: 0.35, near: 25, nearFade: 90 },
  /** Air shell: start alpha (fades to 0 over the tier's shell s); lens = how hard its edge bends the view (heat pass, 0 = off). */
  shellAlpha: 0.25,
  lens: 1,
  /** Condensation ring (huge / nuke; medium over water, in rain or fog): forms at condAt s, lingers condLife s. */
  condAt: 0.3,
  condLife: 2.5,
  condPuffs: 40,
  /** Camera: when the front passes it: trauma × strength, FOV kick (deg), chromatic split s, lens dust. */
  camTrauma: 0.5,
  camFov: 6,
  camChroma: 0.3,
  lensPuffs: 30,
  /** Foliage bend (GLOBAL_UNIFORMS.uShock): spring-back time (s), strength × the front strength. */
  bendSpring: 0.7,
  bendK: 1,
  /** Streetlights blink off for lampTime s (props' pooled lights and glows). */
  lampTime: 3,
  /** Parked cars hit at ≥ glassDv m/s lose their windows (≤ 12 per wave, within 220 m of the camera; ≥ 1.8 × = shattered). */
  glassDv: 5,
  /** Alarm chorus: parked cars the front touches start their alarm (max voices, within m of the camera, window s). */
  alarms: { max: 8, range: 320, window: 6 },
  /** Planes inside the shell: Δv × planeK and turbulence seconds / strength. */
  planeK: 1,
  /** P04 sky traffic inside the shell is knocked out of the sky (falls, tumbling) at ≥ skyHitDv m/s. */
  skyHitDv: 10,
  turbTime: 2,
  turb: 1.6,
  /** Reflected wave off a cliff / tall wall within echo.range m of a huge or nuke ground blast (desktop only). */
  echo: { enabled: true, range: 200, strength: 0.3, life: 0.6, rays: 12 },
});

export type ShockTierName = 'small' | 'medium' | 'huge' | 'nuke';
export const SHOCK_TIERS: readonly ShockTierName[] = ['small', 'medium', 'huge', 'nuke'];
