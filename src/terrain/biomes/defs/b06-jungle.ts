import { ravineCarve } from '../../gen/jungleSites';
import { temperateHeight } from '../../gen/temperate';
import { defineBiome } from '../define';
import type { GenSample } from '../types';

/**
 * B06 · Jungle · ring 1 (dramatic). W02 metadata stub, filled per docs/part4/B06.md over several tasks:
 *  - B06-rope (2026-12-16): jungle RAVINES (src/terrain/gen/jungleSites.ts: ≤ 1 per 1.5 km cell, 520–840 m long,
 *    70–190 m across, 34–72 m deep, steep upper walls, a flat creek floor) carved into today's hills, with verlet rope
 *    bridges across most of them (live module src/features/biome-jungle).
 *  - B06 (to do): tower karst, plateau terraces + waterfalls, canopy / kapok / palms / mangroves, temples, palette,
 *    sky, weather, ambience. Until then W03's temperate defaults render the rest.
 */

/** Today's temperate land with the jungle ravines cut into it (pure, ~0.1 µs extra outside the ravines). */
export function jungleHeight(g: GenSample): number {
  return ravineCarve(temperateHeight(g), g.ax, g.az, g.seed, g.river, g.c, g.flat);
}

export default defineBiome({
  id: 'B06',
  key: 'jungle',
  name: 'Jungle',
  icon: '🌴',
  ring: 1,
  homeBearingDeg: 195,
  weight: 1,
  relief: { min: 0, max: 900 },
  farColor: 0x3f7a4c,
  height: jungleHeight,
});
