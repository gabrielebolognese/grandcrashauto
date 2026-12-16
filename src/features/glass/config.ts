import { defineFeatureConfig } from '../../game/features';

/** CONFIG.features.glass (live in ?debug). Read at use time. */
export const GLASS = defineFeatureConfig('glass', {
  /** Speed of sound (m/s): the shock front that pops the windows. */
  sound: 340,
  /** Explosions break windows out to blastK × r (probability 1 − (d / R)²). */
  blastK: 2.5,
  /** Impacts / bullets / fists: windows within this radius of the hit. */
  impactR: 1.5,
  /** Beam: windows within this radius along its length (+ the beam radius). */
  beamR: 1.5,
  /** Quakes: share of windows of buildings taller than quakeMinH broken per shake hit. */
  quakeChance: 0.1,
  quakeMinH: 30,
  /** Overlay holes per quality [low, medium, high] (oldest far ones are recycled). */
  caps: [600, 1500, 4096],
  /** Glass waterfalls at once [low, medium, high]. */
  waterfalls: [1, 2, 4],
  /** fx shards per broken window / storefront / curtain pane. */
  shards: 14,
  shardsShop: 40,
  shardsPane: 30,
  /** Shard bursts per frame (beyond: holes only, the shards are scaled down). */
  burstsPerFrame: 60,
  /** One D01 physics shard every N windows (within physicsShardDist m of the camera). */
  physicsEvery: 8,
  physicsShardDist: 220,
  /** glassBreak events (audio) per second, nearest first. */
  soundsPerS: 12,
  /** Faces enumerated per frame / windows broken per frame (the wave keeps going over the next frames). */
  facesPerFrame: 48,
  popsPerFrame: 140,
  /** Pending windows / faces (beyond: the far ones of a huge wave are thinned). */
  maxPendingWindows: 12000,
  maxPendingFaces: 6000,
  /** Curtain wall: ≥ N panes of one face within waterfallWindowS → a 2 s waterfall down the face. */
  waterfallPanes: 4,
  waterfallWindowS: 1,
  waterfallS: 2,
  waterfallParticles: 600,
  /** Overlay offset from the facade (m). */
  lift: 0.03,
  /** Night glow inside lit offices' holes (× uNight). */
  glow: 0.55,
  /** Registered panes (greenhouses, shelters…): a hit within paneR (+ blast rules) breaks them. */
  paneR: 1.2,
});
