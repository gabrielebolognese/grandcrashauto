import { defineFeatureConfig } from '../../game/features';

/** S07 tunables (CONFIG.features.chain, live in ?debug). Read at use time. */
export const CHAIN = defineFeatureConfig('chain', {
  /** Build radius (m, focus → site centre) per site kind; low quality × lowMul. */
  view: { refinery: 6500, depot: 4500, fireworks: 4500, power: 7000 } as Record<string, number>,
  lowMul: 0.7,
  /** Colliders (fixed cuboids / cylinders) within this distance of the site edge; dropped beyond + hysteresis. */
  physRadius: 500,
  physHysteresis: 150,
  /** Blast queue: big blasts per second (low quality: capLow), the wait when the cap is hit (s). Small pops: capSmall. */
  cap: 3,
  capLow: 2,
  capSmall: 8,
  wait: 0.3,
  /** Pacing factor clamp (fuses × pacing; the site's target length / (BFS depth × mean fuse)). */
  pacingMin: 0.3,
  pacingMax: 3,
  /** Ignition threshold: a single D01 hit ≥ this share of the node's hp lights it. */
  igniteShare: 0.25,
  /** A fast fuse (hit ≥ the node's whole hp): × this of its normal burn. */
  fastFuse: 0.2,
  /** Neighbours within this gap (m) of a burning node catch after fireCatch s (× pacing). */
  fireGap: 8,
  fireCatch: [2, 4] as [number, number],
  /** Attached fires at once (fx emitters + light requests) per quality; the rest only smoke. */
  maxFires: { low: 4, medium: 8, high: 14 } as Record<string, number>,
  /** Smoke puffs: every smokeEvery s per burning node, at most smokePerFrame per frame (low quality ×0.5). */
  smokeEvery: 0.35,
  smokePerFrame: 6,
  /** First big blast of a chain: slow-mo dip (scale, real seconds). */
  slowScale: 0.35,
  slowSeconds: 1.2,
  /** Smoke column over a burning site (fx column emitter): scale, seconds, re-armed every columnEvery s. */
  columnScale: 4.5,
  columnSeconds: 40,
  columnEvery: 14,
  /** A chain is over this long after its last blast with nothing burning (map mark → fire → gone). */
  quietS: 6,
  markFireS: 70,
  /** Physical debris: hot shell plates per big blast (low / medium / high). */
  plates: { low: 2, medium: 4, high: 7 } as Record<string, number>,
  /** F01 chunks on every Nth big blast (the first always). */
  chunksEvery: 3,
  /** Flare stack flame scale; shown within flareDist of the camera. */
  flareScale: 0.9,
  flareDist: 3000,
  /** Fireworks: shells per crate (× quality: low 0.25 of 600 ≈ 150), GPU star pool per quality. */
  shellScale: { low: 0.25, medium: 0.6, high: 1 } as Record<string, number>,
  starPool: { low: 2048, medium: 4096, high: 8192 } as Record<string, number>,
  /** Shell burst height range (m above the launch) and flight time scale. */
  burstMin: 100,
  burstMax: 250,
  /** Burst flash (pooled fx lights): peak, decay, reach. */
  flashPeak: 90000,
  flashDecay: 3.2,
  flashDist: 900,
  /**
   * S07-b far view: every lattice site within `radius` (per quality) that is not built near is drawn as cheap
   * silhouettes (towers, columns, stacks, tanks, spheres, big buildings; one BatchedMesh) + glow points (beacons,
   * the flare flame). Refreshed every refreshS or after `move` m of travel; at most buildsPerPass new sites a frame.
   */
  far: {
    radius: { low: 8000, medium: 12000, high: 15000 } as Record<string, number>,
    refreshS: 1,
    move: 350,
    buildsPerPass: 2,
    /** Red obstacle lights on cooling towers, chimneys, flare stacks and columns taller than this (m). */
    beaconMinH: 58,
  },
  /**
   * S07-b burn memory: a site that burnt stays burnt after it unloads (far silhouettes charred, towers down; the near
   * rebuild comes back burnt) until `chains reset` / Reset destruction. Oldest forgotten beyond `memory` sites.
   */
  memory: 64,
  /** Pool fires re-lit on a burnt site rebuilt within this many s of its last blast (fuel still burning). */
  memoryFireS: 120,
  /**
   * S07-b smoke columns (F10 stand-in until fx.plume exists): hold after the last burning moment (s, per kind),
   * fade in / out (s), climb time (s), max alpha, lean = wind (m/s) × lean × height, columns per quality.
   */
  plume: {
    hold: { refinery: 360, depot: 300, power: 180, fireworks: 150, gas: 120, custom: 120 } as Record<string, number>,
    fadeIn: 6,
    fadeOut: 60,
    climbS: 40,
    alpha: 0.82,
    lean: 0.06,
    cap: { low: 4, medium: 6, high: 8 } as Record<string, number>,
  },
});
