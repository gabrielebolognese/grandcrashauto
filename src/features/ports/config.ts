import { defineFeatureConfig } from '../../game/features';

/** T5-N03 · Megaports (CONFIG.features.ports, live in ?debug). Read at use time. */
export const PORTS = defineFeatureConfig('ports', {
  /** Streaming (m from the focus to the port's quay centre): full build, unload, far silhouette, harbour scan reach. */
  nearR: 2500,
  dropR: 3500,
  farR: 8000,
  scanR: 12000,
  /** Containers drawn by the pool: capacity desktop / phone; LOD0 (ribbed) band; instances drawn within. */
  capacity: { desktop: 12000, phone: 4000 },
  lod0: 190,
  boxDraw: 1650,
  /** The far merged yard (blocks per tier) shows beyond this distance from the port centre. */
  farSwap: 1500,
  /** Static colliders (columns, cranes) exist within this distance of the player (m). */
  colliderR: 650,
  /** Live (dynamic) container bodies: desktop / phone; promotion budget per frame; push speed (m/s) that promotes. */
  live: { desktop: 80, phone: 30 },
  promotePerFrame: 8,
  rammingSpeed: 5,
  /** Push of a rammed column: share of the car speed and the cap (m/s). */
  ramShare: 0.45,
  ramMax: 24,
  /** Container mass (t): empty / full (a 40 ft box = 2 × a 20 ft box). Nudge (m/s) when a column promotes. */
  massEmpty: 3.8,
  massFull: 24,
  nudge: 0.4,
  /** A falling box bursts when it slams in at more than this (m/s); settles after `settle` s calm. */
  burstSpeed: 14,
  settle: 1.6,
  /** Settled boxes kept as static rubble (pool + collider) per session; beyond it the oldest lose their collider. */
  rubbleMax: 900,
  /**
   * Gantry cranes: leg / boom hp (D01), fall kick (rad/s), domino kick share, first-fall slow-mo, fold (rad).
   * K = fall stiffness (θ'' = K·(sin θ + lean)): 0.3 ≈ a 4 s fall for an 82 m crane, the booms groaning over.
   * contactDamp = the faller's angular speed kept after it hits its neighbour.
   */
  crane: { legHp: 1600, boomHp: 2600, omega0: 0.18, dominoKick: 0.8, slowScale: 0.45, slowSeconds: 1.6, fold: 0.42, K: 0.3, lean: 0.12, contactDamp: 0.82 },
  /** T5-N03-b: R04 port-truck convoys on the access road (the nearest loaded terminal within radius m), every ~s. */
  convoy: { on: true, radius: 2600, every: 55 },
  /** Cargo spill particles per burst container (by kind) and the pool caps. */
  spill: { ducks: 420, balls: 160, sneakers: 220, planks: 90, tvs: 40 },
  cargoCap: { ducks: 3000, balls: 1000, sneakers: 1000, planks: 1000, tvs: 400 },
  /** Fireworks container cook-off (s). */
  fireworksSeconds: 15,
  /** Playable gantry crane: rail speed (m/s, × boost), trolley (m/s), hoist (m/s), ranges (m). */
  gantry: { rail: 0.9, railBoost: 4, railRange: 300, trolley: 3, trolleyMin: -6, trolleyMax: 90, hoist: 2.5, hoistMax: 60, grabR: 3.5 },
  /** Straddle carriers + yard gantries (per port) and their speed (m/s). */
  life: { carriers: 6, rtgs: 3, speed: 6 },
  /** Procedural sounds on/off and level. */
  sound: true,
  volume: 0.9,
});
