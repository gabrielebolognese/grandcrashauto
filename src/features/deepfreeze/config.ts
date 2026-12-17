import { defineFeatureConfig } from '../../game/features';

/** T4-N09 · Deep Freeze: CONFIG.features.deepfreeze (live in ?debug, read at use time). Metres, seconds. */
export const DF = defineFeatureConfig('deepfreeze', {
  /** Strengths: final radius R (m) and front speed (m/s). */
  strengths: {
    snap: { R: 600, speed: 80 },
    freeze: { R: 3000, speed: 80 },
    iceage: { R: 12000, speed: 250 },
  } as Record<string, { R: number; speed: number }>,
  /** Front wall: height (m), alpha. */
  wallH: 200,
  wallAlpha: 0.55,
  /** Freeze the sea / lakes inside the front (ocean shading + colliders + grip). */
  sea: true,
  /** Sea ice: collider tile size (m) and tiles per side around the player (phones: tilesPhone). */
  tile: 24,
  tiles: 13,
  tilesPhone: 9,
  /** Tyre grip on the sea ice / on the snowy land inside the freeze (multipliers). */
  grip: 0.35,
  snowGrip: 0.6,
  /** Planes inside the freeze below icingCeil m: lift × (1 − icingLift); every 10 s an icingChance of iced avionics. */
  icingLift: 0.15,
  icingCeil: 3000,
  icingChance: 0.1,
  /** Pressure ridges: lattice cell (m), chance per cell, chunk instances (phones). */
  ridgeCell: 260,
  ridgeChance: 0.5,
  ridgeChunks: 1400,
  ridgeChunksPhone: 500,
  /** Freezing bodies: scan radius around the player (m), per tick, tick (s), cap (phones). */
  scanR: 220,
  perTick: 60,
  tick: 0.25,
  maxFrozen: 200,
  maxFrozenPhone: 80,
  /** Slow-down before the body turns solid (s). */
  slowS: 0.6,
  /** People (C03 / NPC ice statues). */
  people: true,
  peopleR: 150,
  /** Shatter: closing speed (m/s) of your vehicle that bursts a frozen body; chain gap (m), chain delay (s). */
  shatterSpeed: 6,
  chainGap: 4,
  chainDelay: [0.06, 0.16] as [number, number],
  /** Ice chunks (physics-free ballistic) live (phones), per burst min..max. */
  chunks: 600,
  chunksPhone: 250,
  chunkLife: [3.5, 6] as [number, number],
  /** D01 hits on buildings inside the freeze: extra damage × this (towers become brittle: total × (1 + k)). */
  brittleK: 2,
  /** Horn while frozen: the ice cracks in a ring this wide (m). */
  hornR: 30,
  /** Thaw (s) / flash thaw stagger (s). */
  thawS: 30,
  flashS: 2,
  /** The frozen wave: height = clamp(A × waveK, waveMin, waveMax); taper at the ends (m); max half length (m). */
  waveK: 1.15,
  waveMin: 10,
  waveMax: 60,
  waveTaper: 140,
  waveHalfLen: 1500,
  /** Station spacing along the crest (m) for the mesh; collider strip length (m). */
  waveStep: 9,
  waveColStep: 27,
  /** D01 damage on the ice wave that releases it. */
  waveBreak: 30000,
  /** Thaw releases the wave with this share of its amplitude. */
  waveResumeK: 0.7,
  /** `deepfreeze wave`: tsunami A0 (m), start distance offshore (m), freeze when the crest is this close (m). */
  waveA0: 45,
  waveOffshore: 2000,
  waveFreezeAt: 260,
  /** Chaos: auto thaw after (s). */
  chaosThaw: 70,
});

export type Strength = 'snap' | 'freeze' | 'iceage';
export const STRENGTHS: readonly Strength[] = ['snap', 'freeze', 'iceage'];
export const STRENGTH_LABEL: Record<Strength, string> = {
  snap: 'Cold snap (600 m)',
  freeze: 'Deep freeze (3 km)',
  iceage: 'Ice age (12 km, the sea to the horizon)',
};
