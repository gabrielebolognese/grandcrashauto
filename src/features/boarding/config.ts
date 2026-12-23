import { defineFeatureConfig } from '../../game/features';

/** FR-0004 · speeds in m/s, times in s, distances in m. */
export const BOARD = defineFeatureConfig('boarding', {
  range: 250, // how far `board parked` looks
  reach: 3.5, // F / GET IN: this close to a car's side
  planeReach: 9, // … to a plane's cockpit side / door
  walk: 1.5,
  run: 5,
  ladder: 1.1, // climbing
  stairs: 1.35,
  door: 0.6,
  sit: 0.9,
  canopy: 1.2,
});
