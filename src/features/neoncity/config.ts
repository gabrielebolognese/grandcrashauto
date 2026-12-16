import { defineFeatureConfig } from '../../game/features';

/** B27 tunables (CONFIG.features.neoncity, live in ?debug). Read at use time. */
export const NC = defineFeatureConfig('neoncity', {
  /** × the quality draw radius of towers (8 / 5 / 3 km) and their full-model radius. */
  drawMul: 1,
  /** Decks drawn to (m, capped by the tower draw radius). */
  deckDraw: 5000,
  /** Streaks (light-trail cars) at most (quality caps 2048 / 1024 / 512). */
  streaks: 2048,
  /** Neon edge line width (m), window brightness, edge brightness. */
  edgeW: 2.2,
  windows: 1,
  glow: 1,
  /** Instance rebuild: camera moved (m) / turned (deg), min interval (s). */
  rebuildMove: 70,
  rebuildTurnDeg: 7,
  rebuildMinS: 0.15,
  /** Deck / pier colliders within (m) of the focus. */
  deckColR: 650,
  /** Billboards drawn to (m; nearest 400 / 200 / 100 by quality). */
  billboardDraw: 3500,
  /** A blast at least this big (radius m) inside the city cuts the power in a wave. */
  blackoutBlastR: 40,
  /** Automatic drone show every N s while you are in the city (0 = only on demand). */
  droneShowS: 180,
});
