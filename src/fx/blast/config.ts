import { defineFeatureConfig } from '../../game/features';

/** One tier of the F01 table (docs/part4/F01.md). R = fireball radius, T = time stretch (R/6)^0.3. */
export interface BlastTierCfg {
  /** Fireball radius range (m) and the default when neither radius nor fireball is given. */
  rMin: number;
  rMax: number;
  rDefault: number;
  /** Damage reach = R × dmgK (nuke: groundRadius / airRadius). */
  dmgK: number;
  /** Light flash: peak cd = light × (R / lightRef)² (lightRef 0 = flat), decay 1/s. */
  light: number;
  lightRef: number;
  decay: number;
  /** Shader fireballs: core (0/1) + satellites (huge) or mushroom stages (nuke). */
  core: number;
  satellites: number;
  stages: number;
  /** Burning streamers, physical chunks (D01 debris), column seconds, cook-off pops [min, max]. */
  streamers: number;
  chunks: number;
  chunkSize: number;
  column: number;
  cookoffs: [number, number];
  /** Lingering crater fires: count, chance (small: 0–1), seconds, size. */
  fires: number;
  fireChance: number;
  fireLife: number;
  fireSize: number;
  /** Camera: trauma at the centre, reach (m), shake seconds, FOV kick (deg). */
  trauma: number;
  range: number;
  shakeTime: number;
  fov: number;
  /** D01 impulse (Δv m/s at the centre) when the caller gives none. */
  impulse: number;
  /** Ground bounce glow: × R diameter, seconds × T. */
  glow: number;
  glowLife: number;
  /** Heat haze seconds (fx clock; phones cap at haze.mobileMax). */
  haze: number;
}

/** F01 tunables (CONFIG.features.blast, live in ?debug). Read at use time. */
export const BLAST = defineFeatureConfig('blast', {
  tiers: {
    small: {
      rMin: 2.5, rMax: 4, rDefault: 3, dmgK: 3, light: 400, lightRef: 0, decay: 9, core: 0, satellites: 0, stages: 0,
      streamers: 2, chunks: 0, chunkSize: 0.35, column: 4, cookoffs: [0, 0], fires: 1, fireChance: 0.5, fireLife: 8, fireSize: 0.9,
      trauma: 0.35, range: 60, shakeTime: 0.5, fov: 3, impulse: 8, glow: 3, glowLife: 0.4, haze: 1.2,
    },
    medium: {
      rMin: 6, rMax: 14, rDefault: 8, dmgK: 2.5, light: 1500, lightRef: 6, decay: 7, core: 1, satellites: 0, stages: 0,
      streamers: 7, chunks: 4, chunkSize: 0.6, column: 20, cookoffs: [0, 0], fires: 2, fireChance: 1, fireLife: 25, fireSize: 1.8,
      trauma: 0.8, range: 300, shakeTime: 1.2, fov: 9, impulse: 13, glow: 3, glowLife: 0.4, haze: 2.5,
    },
    huge: {
      rMin: 25, rMax: 90, rDefault: 45, dmgK: 2.5, light: 9000, lightRef: 25, decay: 3, core: 1, satellites: 2, stages: 0,
      streamers: 12, chunks: 10, chunkSize: 1.1, column: 90, cookoffs: [2, 5], fires: 5, fireChance: 1, fireLife: 60, fireSize: 4,
      trauma: 1, range: 3000, shakeTime: 2.5, fov: 12, impulse: 30, glow: 3, glowLife: 0.5, haze: 4,
    },
    nuke: {
      rMin: 240, rMax: 240, rDefault: 240, dmgK: 2.9, light: 90000, lightRef: 0, decay: 0.6, core: 1, satellites: 0, stages: 6,
      streamers: 20, chunks: 16, chunkSize: 2.2, column: 300, cookoffs: [0, 0], fires: 12, fireChance: 1, fireLife: 120, fireSize: 9,
      trauma: 1, range: 12000, shakeTime: 4, fov: 16, impulse: 80, glow: 2.2, glowLife: 0.8, haze: 8,
    },
  } as Record<'small' | 'medium' | 'huge' | 'nuke', BlastTierCfg>,
  /** Tier from the damage radius when no tier is given: r < medium → small, < huge → medium, < nuke → huge. */
  tierRadius: { medium: 14, huge: 55, nuke: 600 },
  /** Nuke damage reach on the ground / in the air (m). */
  nukeGroundRadius: 700,
  nukeAirRadius: 1800,
  /** Shader fireballs alive at once per quality (one draw call; extra blasts reuse the oldest slot). */
  maxFireballs: { low: 4, medium: 8, high: 16 } as Record<string, number>,
  /** Past this many live blasts, new small ones skip the shader fireball and the streamers. */
  maxLive: 12,
  /** Particle fireball puffs × this when the shader fireball draws (−35 %). */
  puffCut: 0.65,
  /** Velocity share the fireball keeps (with drag). */
  inherit: 0.9,
  /** Shake / boom arrive at d / speedOfSound s (instant under instantShake m). */
  speedOfSound: 343,
  instantShake: 30,
  /** Shake falloff exponent over its reach. */
  shakeFalloff: 1.4,
  /** No dust ring / scorch / fires / ground glow above groundMax × R. */
  groundMax: 1.6,
  /** Medium+ blasts near the ground flatten trees within radius × trees (terrain.blastTrees). */
  trees: 0.6,
  /** Cook-offs: spread × R, delay window (s). */
  cookoffSpread: 2,
  cookoffDelay: [1, 6] as [number, number],
  /** Huge / nuke at night: sky + cloud undersides glow orange (W07 env.addFlash, skipped when absent). */
  skyFlash: { huge: 0.55, nuke: 1, decay: 1.5 },
  /** Huge blasts this close to the player car pop its glass when the wave arrives (d / 343 s); nukes within nukeGlassRange. */
  glassRange: 250,
  nukeGlassRange: 1500,
  /**
   * Heat haze (one screen distortion pass: High in the bloom chain, Medium a framebuffer copy while it lives, Low
   * never): sources per quality, haze radius × R, strength, rise × the fireball's, phone cap (s). The boom arriving
   * punches a chromatic split (trauma × chroma, chromaTime s).
   */
  haze: {
    enabled: true,
    sources: { low: 0, medium: 4, high: 8 } as Record<string, number>,
    radius: 1.7,
    strength: 1,
    rise: 0.8,
    mobileMax: 1.2,
    chroma: 1,
    chromaTime: 0.3,
  },
  /** White-out: a nuke within nukeRange m burns the frame white (less when you look away); a huge blast within hugeRange pops the exposure. */
  whiteout: {
    nuke: 1, nukeRange: 9000, nukeFull: 2500, nukeRise: 0.05, nukeHold: 0.3, nukeFall: 2.6,
    huge: 0.35, hugeRange: 700, hugeRise: 0.02, hugeHold: 0.05, hugeFall: 0.5,
  },
  /** Huge / nuke ground blasts: base-surge dust rings at these × T seconds (sizes × R). */
  surge: { delays: [0.3, 0.8] as [number, number], size: [5.5, 8] as [number, number], life: 3.2 },
});
