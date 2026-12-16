import { defineFeatureConfig } from '../../game/features';

/** O01 · CONFIG.features.water (live in ?debug). */
export const WATER_CFG = defineFeatureConfig('water', {
  // car timeline (spec: float 1.1 × weight decaying to 0.6 over 4 s, sink 8 s, then reset)
  floatS: 4,
  sinkS: 8,
  floatStart: 1.1,
  floatEnd: 0.6,
  sinkEnd: 0.32,
  noseUp: 0.3, // share of lift moved to the front buoys (floats nose-up)
  wetAbove: 0.25, // m: the car counts as in the water when its centre is below surface + this
  // stone skips
  skips: 2,
  skipSpeed: 20, // m/s horizontal
  skipSlope: 0.45, // max |vy| / vh
  skipKeep: 0.78, // horizontal speed kept per skip
  skipBounce: 0.45, // vertical speed reflected
  skipUpMin: 3.2, // m/s up at least
  // entries (every dynamic body)
  entrySpeed: 15, // m/s
  sprayDepth: 3, // m: shallower → spray wall
  scanEvery: 2, // frames
  scanMax: 40, // fast bodies checked per scan
});

export type WaterCfg = typeof WATER_CFG;
