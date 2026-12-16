import { defineFeatureConfig } from '../../game/features';

/** B23 · Neon realm live config: CONFIG.features.neon (live in ?debug; read at use time). */
export const NEON_CFG = defineFeatureConfig('neon', {
  /** Sky adapter (TODO(W07): its `neon` preset replaces it): 'auto' (the neon biomes) | 'on' (everywhere) | 'off'. */
  sky: 'auto' as string,
  /** Seconds of the night crossfade (τ of the realm weight; ≈ 3.5 τ to 95 %). */
  skyTau: 0.5,
  /** Retro sun: bearing (deg, 180 = south), centre elevation (deg), angular radius (deg). */
  sunBearing: 180,
  sunElevation: 4,
  sunRadius: 7,
  /** Realm beat (beats per minute) when F14's music isn't there. */
  bpm: 100,
  /** The built-in pulse sound on the beat (a soft kick + an offbeat tick) and its volume. */
  pulse: true,
  pulseGain: 0.6,
  /** Explosions at least this big (damage radius, m) drop the bass. */
  dropRadius: 30,
  /** Seconds between two drops. */
  dropCooldown: 0.6,
  /** The ripple front speed (m/s) and how long it runs (s). */
  waveSpeed: 300,
  waveLife: 6,
  /** Grid burns: crater radius × blast radius, and how many craters are remembered. */
  burnScale: 0.7,
  burnMax: 96,
  /** Glitch (chromatic split + scanlines) seconds; the white-magenta flash seconds. */
  glitchS: 0.4,
  flashS: 0.2,
  /** Pyramids, arches, rings: view distance (m) per quality tier [low, medium, high]. */
  viewDist: [6000, 9000, 12000] as number[],
  /** Max shatter sticks per quality tier [low, medium, high] (one instanced pool, 6 s life). */
  sticks: [400, 1000, 1500] as number[],
  stickLife: 6,
  /** Light trails per quality tier [low, medium, high] (you + the nearest cars), 10 s long. */
  trails: [4, 8, 13] as number[],
  trailLife: 10,
  /** Halo shells only within this distance on low (m). */
  lowHaloDist: 300,
});
