import { defineFeatureConfig } from '../../game/features';

/** B26 · Neon titan forest tunables (CONFIG.features.neonforest, live in ?debug). Read at use time. */
export const NF = defineFeatureConfig('neonforest', {
  /** Impostor reach (m) per quality, × (1 + camera AGL / aglK), capped at farCap. */
  far: { low: 9000, medium: 14000, high: 20000 } as Record<string, number>,
  aglK: 3000,
  farCap: 32000,
  /** LOD distances (m): full model below lod0, the low-poly tree below lod1, impostors beyond. */
  lod0: { low: 700, medium: 800, high: 1200 } as Record<string, number>,
  lod1: { low: 2200, medium: 3000, high: 5000 } as Record<string, number>,
  /** Hysteresis on every LOD border (m). */
  hyst: 120,
  /** Full-model slots (standing near trees + falling / fallen ones kept drawn). */
  slots: { low: 5, medium: 7, high: 9 } as Record<string, number>,
  /** Standing trees with the full model at most (the rest of the slots keep falling / fallen trees). */
  near: { low: 2, medium: 3, high: 6 } as Record<string, number>,
  /** Dithered cross-fade between LODs (s). */
  fade: 0.6,
  /** Fallen logs stay drawn (and keep their D03 structure) within this distance (m). */
  fallenKeep: 9000,
  /** Colliders + D01 + D03 for standing titans within this distance (m) of the player, at most colliderTrees. */
  colliderDist: 1500,
  colliderTrees: { low: 3, medium: 4, high: 6 } as Record<string, number>,
  /** Rescan the lattice after moving this far (m) or every rescanEvery s; LOD pass every lodEvery frames. */
  rescanMove: 600,
  rescanEvery: 2.5,
  lodEvery: 8,
  /** Phones: × vines. */
  phoneVines: 0.7,
  /** Damage thresholds (D01 points): a pod pops, a tier sheds petals, a 100 m trunk band gives way. */
  podHp: 50,
  tierHp: 300,
  bandHp: 900,
  /** Pods within chainR m of a popping one pop chainDelay s later. */
  chainR: 40,
  chainDelay: [0.15, 0.35] as [number, number],
  /** A tier hit hard enough sheds this many petals; under keepShare of its petals the whole tier lets go. */
  shed: [6, 12] as [number, number],
  keepShare: 0.3,
  /** Felling: titans falling at once (others wait), crush hits that fell a neighbour (each = share × threshold). */
  maxFalling: { low: 2, medium: 2, high: 3 } as Record<string, number>,
  crushShare: 0.4,
  crushCooldown: 1.2,
  /** Nukes fell every standing titan within nukeFell m (outward). */
  nukeFell: 2000,
  /** F02 ring on landing (reach m). */
  landReach: 1500,
  /** Petal gliders: pool size, fall time range (s), fade (s). */
  petals: { max: 256, fall: [20, 40] as [number, number], fade: 10 },
  /** Glow multiplier without bloom (phones / medium) and with it. */
  glowNoBloom: 1.6,
  glowBloom: 1.0,
  /** Sap pulse: speed (m/s) and period range (s). */
  sapSpeed: 120,
  /** Pollen storms: every [a, b] s while in the forest, cloud size (m), life (s), particles (× quality). */
  pollen: { every: [120, 240] as [number, number], size: 700, life: 45, count: 320, igniteSpeed: 180 },
  /** Heart Tree: core trigger radius (× core radius), cooldown (s). */
  heart: { trigger: 0.9, cooldown: 8, waveSpeed: 2400 },
});
