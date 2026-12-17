import { defineFeatureConfig } from '../../game/features';

/**
 * C04 · Crowds 2.0 tunables: CONFIG.features.crowds2 (live sliders in ?debug; read at use time). src/npc/crowds.ts and
 * NpcSystem read this block too (T8 owns both), so the static-crowd budgets / LOD distances / panic numbers live here.
 */
export const C2 = defineFeatureConfig('crowds2', {
  /** Static (instanced, zero-CPU) crowd members at once, per quality; phones × CONFIG.quality.mobileScale.crowd (Z07), at most `mobileBudget`. The concert
   * keeps its own budget (CONFIG.npc.crowds.concert.budget). */
  budget: { low: 1200, medium: 2600, high: 4000 },
  mobileBudget: 1200,
  /** People density multiplier (god menu World → People, `people density`): spawn targets × this, caps unchanged. */
  densityMin: 0.5,
  densityMax: 3,
  /** m: static crowds materialize within this radius of the focus (nearest first; LOD3 sticks are cheap). */
  materializeR: { low: 300, medium: 380, high: 440 },
  /** Mini crowd sites materialized per frame (more while the crowd is far below budget). */
  perFrame: 3,
  perFrameFill: 10,
  /** m (from the crowd's edge): mid mesh closer than midDist (CONFIG.npc.crowds.midDist), far boxes closer than
   * stickDist, LOD3 sticks beyond. Hysteresis keeps a site from flickering between meshes. */
  stickDist: { low: 80, medium: 105, high: 120 },
  hysteresis: 5,
  /** Members per mesh at most (nearest sites win): keeps 4000 people under ~250k triangles. */
  midMax: { low: 16, medium: 32, high: 48 },
  farMax: { low: 64, medium: 128, high: 176 },
  /** Extra street / plaza crowd sites (density-gated: a site appears once the density reaches its threshold). */
  streetSpacing: 26,
  streetChance: 0.75,
  plazaPer: 650,
  /** The panic wave: an event of radius r starts a ring at `speed` m/s; people within reach·r flee when it reaches them;
   * contagion within `contagionR` m after 0.3–0.8 s; the wave dies `beyond` m past the reach. */
  panic: {
    /** T8-N05-b: festive areas (festival) cheer blasts up to this radius (m) as part of the show; bigger ones panic them. */
    festiveCalmR: 24,
    speed: 6,
    reach: 2.2,
    beyond: 250,
    contagionR: 8,
    contagionMin: 0.3,
    contagionMax: 0.8,
    /** Dynamic flee duration (s) and the GPU run of static members (m/s, m). */
    fleeMin: 7,
    fleeMax: 13,
    runSpeed: 4.8,
    runMin: 14,
    runMax: 32,
    /** m from the camera: static members this close become dynamic NPCs (real flee, ragdolls); beyond = GPU run. */
    dynNear: 70,
    dynMax: 90,
    /** s after the last panic: fled people walk back (GPU, walk speed m/s). */
    calmAfter: 20,
    walkSpeed: 1.35,
    returnSpread: 9,
    /** Low quality: no contagion this far from the camera. */
    lowContagionR: 120,
    /** A panic this many people caught = a stampede: light props along the runs get shoved. */
    stampedeMin: 60,
  },
  /** Filming: big events (radius ≥ minRadius, plane crashes, the hero's transformations, the Sky Orb) make `share` of the
   * calm people near..far m away turn, phones up, for durMin–durMax s (screens glow at night). */
  film: { minRadius: 12, near: 60, far: 400, share: 0.3, durMin: 6, durMax: 15, every: 1.2 },
  /** Concert crowds farther than `minDist` m from a blast cheer / clap for `seconds`. */
  cheer: { minDist: 150, seconds: 4, clapShare: 0.4 },
  /** Onlookers: `delay` s after a crash, 10–40 walkers gather in a ring rMin–rMax m round the wreck for `stay` s. */
  gather: { delay: 12, stay: 60, rMin: 15, rMax: 30, min: 10, max: 40, perRadius: 1.4, pick: 140, minRadius: 6, breakR: 100 },
});

export type Crowds2Config = typeof C2;
