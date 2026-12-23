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
  coldHoldS: 5, // s: after a far arrival the car's water step waits at most this long for the exact ground under it
  scanEvery: 2, // frames
  scanMax: 40, // fast bodies checked per scan
  scanRange: 1500, // m from the camera: farther entries are skipped (unseen; cold far-region water queries)
  fxRange: 5000, // m from the camera: blasts farther away ring no light / burst no dam (ASK-T1-mxrh7snv)
  // dam-burst river (explosion radius ≥ surgeRadius on a river)
  surgeRadius: 40,
  surgeAmp: 1.5, // m
  surgeS: 10,
  surgePush: 11, // m/s downstream the surge drags bodies toward
  columnHeight: 60, // m
  rainS: 7,
});

export type WaterCfg = typeof WATER_CFG;
