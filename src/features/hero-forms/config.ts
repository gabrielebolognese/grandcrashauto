import { defineFeatureConfig } from '../../game/features';

/**
 * H04 · Ascend forms tunables: CONFIG.features.heroForms (live in ?debug; read at use time, never copy out).
 * Per-form arrays are indexed base 0 · gold 1 · blue 2 · violet 3.
 */
export const HF = defineFeatureConfig('heroForms', {
  // ── the table (docs/part4/H04.md): speed / damage / effect size multipliers, aura colour (sRGB hex) ──
  speed: [1, 1.5, 2.2, 3.5],
  damage: [1, 1.6, 2.5, 4],
  effect: [1, 1.3, 1.7, 2.2],
  color: [0xfff1c8, 0xffd35a, 0x5cc8ff, 0xb06bff],
  /** Aura brightness (× the linear colour) per form: the shell, the hair tips, the cracks. */
  glow: [1.4, 1.6, 1.8, 2.1],
  // ── the transformation (REAL seconds) ──
  dur: [0.6, 1.6, 2.0, 2.6],
  powerDown: 0.6,
  /** Any attack / movement input after this (s) skips to the burst. */
  skipAfter: 0.5,
  timeScale: 0.6,
  /** Hover this high (m, feet above the ground) while transforming from the ground; rise time (s). */
  hoverUp: 0.9,
  riseS: 0.45,
  /** After the burst: settle back down over this (s) when he started on the ground. */
  settleS: 0.35,
  /** A form key pressed during a transformation chains into it after this beat (s). */
  chainGap: 0.25,
  // ── camera: low front orbit (m, deg) ──
  camDist: 4,
  camUp: 0.35,
  fov0: 50,
  fov1: 70,
  arcDeg: 120,
  /** After the burst the shot pulls back for this long (s) while the ring races out, unless the player looks. */
  camHold: 0.7,
  camPull: 7,
  // ── ground cracks (m; seconds) ──
  crackAt: 0.2,
  crackR: [4, 6, 9, 12],
  crackGlowS: 6,
  crackFadeS: 4,
  // ── rocks ──
  rockAt: 0.3,
  rocks: 24,
  rocksLow: 10,
  rockRise: [0.5, 6],
  /** Orbit speed of the hanging rocks (rad/s). */
  rockOrbit: 0.35,
  // ── the burst (per form) ──
  /** F02 ring reach (m). */
  waveR: [22, 30, 45, 70],
  /** Legacy `explosion` force (NPCs, props, towers). */
  force: [0.35, 0.5, 0.8, 1.2],
  /** C03 / car push radius (m) and speed (m/s). */
  pushR: [10, 15, 22, 35],
  pushSpeed: 16,
  /** D01 explosion radius (m) and its impulse. */
  dmgR: [7, 10, 18, 25],
  dmgImpulse: 14,
  /** Burst on the ground or below this agl (m); higher = an air burst (no cracks / rocks / dust). */
  groundAgl: 20,
  /** Spray disc on water below him within this (m). */
  waterAgl: 60,
  /** X burst (no form change) cooldown (s). */
  burstCooldown: 0.5,
  /** Slow-mo dip at a cinematic burst (time scale, real s). */
  burstSlow: 0.3,
  burstSlowS: 0.35,
  // ── Violet extras ──
  bolts: 6,
  boltR: 40,
  boltGap: 0.08,
  trees: 60,
  /** Idle crackle: an arc around him every [min, max] s. */
  arcEvery: [1.2, 2.8],
  // ── the world answers ──
  /** Gold: motes and leaves drift up within this (m) while he hovers; per second. */
  goldR: 50,
  goldRate: 26,
  /** Blue: water / puddle rings under him every this (s) within this agl (m). */
  rippleEvery: 0.55,
  rippleAgl: 40,
  /** Violet: the cloud vortex altitude above him (m), radius (m), spin (rad/s), fade (s). */
  vortexAlt: 400,
  vortexR: 260,
  vortexSpin: 0.12,
  vortexFade: 3,
  // ── aura shell ──
  /** Push along the normal (m) min / max, flame scroll speed (m/s). */
  pushMin: 0.06,
  pushMax: 0.22,
  flameSpeed: 1.6,
});
